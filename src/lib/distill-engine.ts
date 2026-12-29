/**
 * Deterministic, zero-LLM `DSH Session → DSH Session` distillation engine.
 *
 * Replays `surfaceOp` replacements and `image/offload` markers over a source
 * session's event log, preserves native `user/message` `source` attribution
 * under Plan A semantic tiering, keeps chronological multi-step causality and
 * multi-modal blocks (with at most one `assistant/message` per emitted step),
 * carries forward durable session state up to the cutpoint, and builds strictly
 * V4-valid event tuples ready to seed a brand-new native `Session`.
 *
 * @module @miorin/dsh-session-distill/distill-engine
 */

import { randomUUID } from 'node:crypto'
import type {
  DistillHistoryMode,
  DistillItemDisposition,
  DistillItemMeta,
  DistillLevel,
  DistillOverrideDisposition,
  DistillPreviewResponse,
  DistillSelection,
  DistillTierPreview,
  DistillTurnPreview,
} from './distill-protocol.js'

export const REASONING_MAX_CHARS = 1_200
export const ROUTINE_TOOL_MAX_CHARS = 2_400
export const PROBLEM_TOOL_MAX_CHARS_SUMMARY = 2_400
export const PROBLEM_TOOL_MAX_CHARS_DETAILED = 6_000
export const READ_META_MAX_LINES = 40
const EXIT_CODE_RE = /\n?\[exit code: (-?\d+)\]\s*$/

const EPHEMERAL_SNAPSHOT_KINDS = new Set([
  'runtime-context',
  'time-context',
  'tmux-context',
  'todo-reminder',
  'latest-reminder',
  'tool-registry',
])
const NOTICE_KINDS = new Set([
  'model-selection',
  'plan-mode',
  'timeline-priority',
  'cua-activity',
  'cua-held-inputs',
  'cua-inputs-released',
  'ptc-mode',
  'working-directory',
  'action-cards',
  'tool-goal',
  'tool-jobs',
  'acp-permission',
])
const CORE_KINDS = new Set([
  'user',
  'goal',
  'session-reference',
  'agent-message',
  'user-question-reply',
  'user-approval',
  'compact-checkpoint',
])
const INTERACTIVE_TOOLS = new Set([
  'ask_user_question',
  'request_user_input',
  'exit_plan_mode',
])
const STATE_EVENT_ORDER = [
  'agent-preset/selected',
  'model/selection',
  'workspace-root/change',
  'plan/mode',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
] as const

type InputClass = 'ephemeral-env' | 'core' | 'instructions' | 'other' | 'notice'

export interface RawSessionEvent {
  readonly type: string
  readonly seq: number
  readonly time?: number
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
  readonly sourceEventSeqs?: readonly number[]
  readonly data?: Record<string, unknown>
}

export type DistilledEventTuple =
  | readonly [string, Record<string, unknown>]
  | readonly [string, Record<string, unknown>, { readonly surfaceOp: 'append' }]

interface TodoEntry {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

interface SessionStateSnapshot {
  readonly events: ReadonlyMap<string, Record<string, unknown>>
  readonly todos?: readonly TodoEntry[]
}

interface ExtractedInputMessage {
  readonly source: Record<string, unknown>
  readonly inputClass: InputClass
  readonly content: readonly Record<string, unknown>[]
  readonly text: string
  itemId?: string
  defaults?: Readonly<Record<DistillLevel, DistillItemDisposition>>
}

interface PtcDispatch {
  readonly rootCallId: string
  readonly parentCallId: string
  readonly subCallId: string
  readonly name: string
  readonly arguments: unknown
  readonly isError: boolean
  readonly problem: boolean
  readonly interactive: boolean
  readonly content: readonly Record<string, unknown>[]
  readonly meta?: unknown
  readonly error?: Record<string, unknown>
}

interface ExtractedTool {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly rawMeta?: Record<string, unknown>
  readonly rawError?: Record<string, unknown>
  readonly isError: boolean
  readonly problem: boolean
  readonly interactive: boolean
  readonly resultText: string
  readonly resultBlocks: readonly Record<string, unknown>[]
  readonly presentedFiles?: readonly Record<string, unknown>[]
  readonly ptcDispatches?: readonly PtcDispatch[]
  readonly label: string
  itemId?: string
  defaults?: Readonly<Record<DistillLevel, DistillItemDisposition>>
}

interface ExtractedAssistant {
  readonly id?: string
  readonly source?: Record<string, unknown>
  readonly content: readonly Record<string, unknown>[]
  readonly texts: readonly string[]
  readonly mediaBlocks: readonly Record<string, unknown>[]
  readonly hadToolCalls: boolean
  readonly hadDroppedToolCalls: boolean
  readonly tools: readonly ExtractedTool[]
  itemId?: string
  defaults?: Readonly<Record<DistillLevel, DistillItemDisposition>>
}

type TurnEntry =
  | { readonly kind: 'goal-change'; readonly data: Record<string, unknown> }
  | { readonly kind: 'input'; readonly input: ExtractedInputMessage }
  | { readonly kind: 'assistant'; readonly assistant: ExtractedAssistant }

interface SettledTurn {
  readonly turn: number
  readonly endedReason: Record<string, unknown>
  readonly endedReasonLabel: string
  readonly entries: readonly TurnEntry[]
  readonly trailingGoalChanges: Record<string, unknown>[]
  readonly actionCardDecisions: Record<string, unknown>[]
  readonly promptExcerpt: string
  readonly hasFinalReply: boolean
  readonly toolCount: number
  readonly problemToolCount: number
  readonly hasPlan: boolean
  readonly turnMessageIds: readonly string[]
  readonly stateSnapshot: SessionStateSnapshot
  readonly sourceTokens: number
  readonly thinkItemId?: string
  readonly items: readonly DistillItemMeta[]
}

interface PlannedTool {
  readonly itemId?: string
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly meta?: Record<string, unknown>
  readonly error?: Record<string, unknown>
  readonly isError: boolean
  readonly blocks: readonly Record<string, unknown>[]
  readonly presentedFiles?: readonly Record<string, unknown>[]
  readonly ptcDispatches?: readonly PtcDispatch[]
}

type LeadingItem =
  | { readonly kind: 'goal-change'; readonly data: Record<string, unknown> }
  | { readonly kind: 'input'; readonly input: ExtractedInputMessage }

interface PlannedStep {
  readonly leading: readonly LeadingItem[]
  readonly assistant?: {
    readonly itemId?: string
    readonly blocks: readonly Record<string, unknown>[]
    readonly source: Record<string, unknown>
    readonly sourceMessageIds: readonly string[]
  }
  readonly tools: readonly PlannedTool[]
  readonly goalChangesAfter: readonly Record<string, unknown>[]
}

interface PlannedTurn {
  readonly isEmpty?: boolean
  readonly steps: readonly PlannedStep[]
  readonly trailingGoalChanges: readonly Record<string, unknown>[]
  readonly tokens: number
  readonly keptTools: number
  readonly foldedTools: number
  readonly droppedTools: number
  readonly keptProblems: number
}

export interface AnalyzeOptions {
  readonly sessionId: string
  readonly cwd: string
  readonly workspaceId?: string
  readonly agentPreset?: string
  readonly fallbackTitle?: string
  readonly anchorMessageId?: string
  readonly locale?: string
  readonly historyMode?: DistillHistoryMode
}

export interface BuildDistilledOptions {
  readonly level: DistillLevel
  readonly throughTurn: number
  readonly title: string
  readonly locale?: string
  readonly historyMode?: DistillHistoryMode
  readonly selection?: DistillSelection
}

export interface BuildDistilledResult {
  readonly tuples: readonly DistilledEventTuple[]
  readonly sourceTokens: number
  readonly distilledTokens: number
  readonly keptTools: number
  readonly foldedTools: number
  readonly droppedTools: number
  readonly keptProblems: number
}

export interface PreviewAndBuildOptions extends AnalyzeOptions {
  readonly level?: DistillLevel
  readonly throughTurn?: number
}

export interface PreviewAndBuildResult {
  readonly preview: DistillPreviewResponse
  readonly built?: BuildDistilledResult
  readonly previewLevel?: DistillLevel
  readonly previewThroughTurn?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== ''

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const isZh = (locale: string | undefined): boolean =>
  typeof locale === 'string' && locale.toLowerCase().startsWith('zh')

function normalizeTodoStatus(raw: unknown): TodoEntry['status'] {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === 'completed' || value === 'done' || value === 'finished') return 'completed'
  if (value === 'in_progress' || value === 'in-progress' || value === 'running' || value === 'active') {
    return 'in_progress'
  }
  return 'pending'
}

/** Deterministic heuristic token estimator distinguishing CJK and non-CJK code points. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x4E00 && code <= 0x9FFF)
      || (code >= 0x3040 && code <= 0x30FF)
      || (code >= 0xAC00 && code <= 0xD7AF)
      || (code >= 0x3400 && code <= 0x4DBF)
    ) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk * 1.15 + other / 3.8)
}

function estimateBlocksTokens(blocks: readonly Record<string, unknown>[]): number {
  let total = 4
  for (const block of blocks) {
    if (block.type === 'text' || block.type === 'reasoning') {
      total += estimateTextTokens(typeof block.text === 'string' ? block.text : '')
    } else if (block.type === 'tool-call') {
      total += 8 + estimateTextTokens(String(block.name ?? '')) + estimateTextTokens(String(block.arguments ?? ''))
    } else if (block.type === 'image') {
      total += block.offloaded === true ? 8 : 256
    } else if (block.type === 'file') {
      total += 24
    } else {
      total += estimateTextTokens(JSON.stringify(block))
    }
  }
  return total
}

function parseExitCode(text: string): number | undefined {
  const match = text.match(EXIT_CODE_RE)
  if (!match) return undefined
  const code = Number(match[1])
  return Number.isSafeInteger(code) ? code : undefined
}

function isProblemToolResult(
  isError: boolean,
  rawError: Record<string, unknown> | undefined,
  resultText: string,
): boolean {
  const exitCode = parseExitCode(resultText)
  return isError || rawError !== undefined || (exitCode !== undefined && exitCode !== 0)
}

function estimatePtcInteractiveTokens(dispatches: readonly PtcDispatch[] | undefined): number {
  if (dispatches === undefined) return 0
  let total = 0
  for (const sub of dispatches) {
    if (!sub.interactive) continue
    const args = typeof sub.arguments === 'string' ? sub.arguments : JSON.stringify(sub.arguments ?? {})
    total += 8 + estimateTextTokens(sub.name) + estimateTextTokens(args) + estimateBlocksTokens(sub.content)
  }
  return total
}

function allocUniqueId(preferred: string | undefined, used: Set<string>, fallbackPrefix: string): string {
  if (preferred !== undefined && preferred !== '' && !used.has(preferred)) {
    used.add(preferred)
    return preferred
  }
  let seq = 1
  while (used.has(`${fallbackPrefix}-${seq}`)) seq += 1
  const id = `${fallbackPrefix}-${seq}`
  used.add(id)
  return id
}

/**
 * Trim text by keeping head (65%) and tail (35%), while strictly preserving any
 * trailing `[exit code: N]` badge used by DSH's `TerminalBlock`.
 */
export function trimHeadTail(text: string, maxChars: number, preserveExitCode: boolean): {
  readonly text: string
  readonly shortened: boolean
} {
  let exitSuffix = ''
  let body = text
  if (preserveExitCode) {
    const match = text.match(EXIT_CODE_RE)
    if (match) {
      exitSuffix = `\n[exit code: ${match[1]}]`
      body = text.slice(0, match.index).replace(/\s+$/, '')
    }
  }
  const budget = Math.max(40, maxChars - exitSuffix.length)
  if (body.length <= budget) return { text: `${body}${exitSuffix}`, shortened: false }
  const marker = `\n... [truncated ${body.length - budget} chars] ...\n`
  const inner = Math.max(20, budget - marker.length)
  const headLen = Math.ceil(inner * 0.65)
  const tailLen = Math.max(0, inner - headLen)
  const trimmed = `${body.slice(0, headLen)}${marker}${tailLen > 0 ? body.slice(body.length - tailLen) : ''}`
  return { text: `${trimmed}${exitSuffix}`, shortened: true }
}

function singleLineExcerpt(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= maxChars ? clean : `${clean.slice(0, Math.max(1, maxChars - 1))}…`
}

const textOfBlocks = (blocks: readonly Record<string, unknown>[]): string =>
  blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()

function basenameOfPath(raw: string): string {
  const clean = raw.replace(/[\\/]+$/, '')
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || raw
}

function firstNonEmptyString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function extractApplyPatchLabel(patchText: string): string | undefined {
  const seen = new Set<string>()
  const files: string[] = []
  for (const match of patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
    const target = match[1]?.trim()
    if (!target) continue
    const base = basenameOfPath(target)
    if (!seen.has(base)) {
      seen.add(base)
      files.push(base)
    }
  }
  if (files.length === 0) return undefined
  return files.length === 1 ? `apply_patch ${files[0]}` : `apply_patch ${files[0]} (+${files.length - 1})`
}

function toolLabelOf(name: string, argsRaw: string): string {
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    if (isRecord(parsed)) {
      if (name === 'read' || name === 'edit' || name === 'write' || name === 'read_image') {
        const filePath = firstNonEmptyString(parsed, ['file_path', 'path'])
        if (filePath !== undefined) return `${name} ${basenameOfPath(filePath)}`
      }
      if (name === 'str_replace_editor') {
        const filePath = firstNonEmptyString(parsed, ['path'])
        if (filePath !== undefined) return `${name} ${basenameOfPath(filePath)}`
      }
      if (name === 'apply_patch' && typeof parsed.input === 'string') {
        const patchLabel = extractApplyPatchLabel(parsed.input)
        if (patchLabel !== undefined) return patchLabel
      }
      if (name === 'bash' || name === 'pwsh' || name === 'exec_command') {
        const desc = firstNonEmptyString(parsed, ['description', 'command', 'cmd'])
        if (desc !== undefined) return `${name} ${singleLineExcerpt(desc, 40)}`
      }
      if ((name === 'grep' || name === 'glob') && typeof parsed.pattern === 'string' && parsed.pattern.trim() !== '') {
        return `${name} ${singleLineExcerpt(parsed.pattern, 36)}`
      }
      if (name === 'web_fetch') {
        const urlRaw = firstNonEmptyString(parsed, ['url', 'uri'])
        if (urlRaw !== undefined) {
          try {
            const u = new URL(urlRaw)
            const segs = u.pathname.split('/').filter(Boolean)
            const lastSeg = segs.at(-1)
            const suffix = lastSeg !== undefined && lastSeg.length <= 20 ? `/${lastSeg}` : ''
            return `web_fetch ${singleLineExcerpt(`${u.hostname}${suffix}`, 40)}`
          } catch {
            return `web_fetch ${singleLineExcerpt(urlRaw, 40)}`
          }
        }
      }
      if (name === 'web_search') {
        const query = firstNonEmptyString(parsed, ['query'])
          ?? (Array.isArray(parsed.queries) ? parsed.queries.find((q): q is string => typeof q === 'string' && q.trim() !== '')?.trim() : undefined)
        if (query !== undefined) return `web_search ${singleLineExcerpt(query, 36)}`
      }
      if (name.startsWith('subagent')) {
        const detail = firstNonEmptyString(parsed, ['description', 'objective', 'task', 'role', 'prompt'])
        if (detail !== undefined) return `${name} ${singleLineExcerpt(detail, 36)}`
      }
      if (name === 'run_code' || name === 'cua_run_code') {
        const desc = firstNonEmptyString(parsed, ['description'])
        if (desc !== undefined) return `${name} ${singleLineExcerpt(desc, 36)}`
      }
      if (name === 'present' && Array.isArray(parsed.files) && isRecord(parsed.files[0])) {
        const filePath = firstNonEmptyString(parsed.files[0], ['path'])
        const target = filePath !== undefined
          ? basenameOfPath(filePath)
          : firstNonEmptyString(parsed.files[0], ['title'])
        if (target !== undefined) return `present ${singleLineExcerpt(target, 32)}`
      }
      const generic = firstNonEmptyString(parsed, [
        'description',
        'title',
        'objective',
        'task',
        'action',
        'query',
        'pattern',
        'file_path',
        'path',
        'target',
      ])
      if (generic !== undefined) return `${name} ${singleLineExcerpt(generic, 32)}`
    }
  } catch {
    if (name === 'apply_patch') {
      const patchLabel = extractApplyPatchLabel(argsRaw)
      if (patchLabel !== undefined) return patchLabel
    }
  }
  return name
}

function formatCodeChip(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  let maxRun = 0
  for (const match of clean.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length
  }
  const fence = '`'.repeat(maxRun + 1)
  return clean.startsWith('`') || clean.endsWith('`')
    ? `${fence} ${clean} ${fence}`
    : `${fence}${clean}${fence}`
}

function formatFoldedDigest(tools: readonly ExtractedTool[], locale: string | undefined): string {
  const grouped = new Map<string, number>()
  for (const tool of tools) {
    grouped.set(tool.label, (grouped.get(tool.label) ?? 0) + 1)
  }
  const visible = [...grouped.entries()].slice(0, 6)
  const shownCount = visible.reduce((sum, [, count]) => sum + count, 0)
  const remainingCount = tools.length - shownCount
  const chips = visible.map(([label, count]) => (
    count > 1 ? `${formatCodeChip(label)} ×${count}` : formatCodeChip(label)
  ))
  if (isZh(locale)) {
    const extra = remainingCount > 0 ? ` 等共 ${tools.length} 项` : ''
    return `> 已折叠 ${tools.length} 个常规工具：${chips.join('、')}${extra}`
  }
  const extra = remainingCount > 0 ? ` (+${remainingCount} more)` : ''
  return `> Folded ${tools.length} routine tool${tools.length === 1 ? '' : 's'}: ${chips.join(', ')}${extra}`
}

const formatNoReplyNote = (reasonLabel: string, locale: string | undefined): string =>
  isZh(locale)
    ? `[本轮无最终文本回复 · 结束原因：${reasonLabel}]`
    : `[No final text reply · Ended: ${reasonLabel}]`

const formatCompactionExcerpt = (locale: string | undefined): string =>
  isZh(locale) ? '历史压缩摘要' : 'Compaction summary'

const formatCompactionCarriedNote = (locale: string | undefined): string =>
  isZh(locale)
    ? '[已沿用历史压缩摘要]'
    : '[Carried forward compaction summary]'

const formatOmittedInputNote = (locale: string | undefined): string =>
  isZh(locale)
    ? '[已省略本轮输入]'
    : '[Omitted turn input]'

const formatOmittedReplyNote = (locale: string | undefined): string =>
  isZh(locale)
    ? '[已省略本轮回复]'
    : '[Omitted assistant reply]'

/** Preserve `source` verbatim except lifting retired V3 `{ kind: 'plugin', plugin }` wrappers. */
function normalizeInputSource(source: Record<string, unknown>): Record<string, unknown> {
  if (source.kind === 'plugin' && nonEmptyString(source.plugin)) {
    const { plugin, ...rest } = source
    return { ...rest, kind: `plugin:${plugin}` }
  }
  return source
}

function classifyInputSource(
  source: Record<string, unknown>,
  content: readonly Record<string, unknown>[],
): InputClass {
  const kind = typeof source.kind === 'string' ? source.kind : ''
  const form = typeof source.form === 'string' ? source.form : ''
  if (form === 'snapshot' || EPHEMERAL_SNAPSHOT_KINDS.has(kind)) return 'ephemeral-env'
  if (form === 'catalog' || kind === 'skill-catalog') return 'ephemeral-env'
  if (kind === 'agent-instructions' && source.baseline === true) return 'ephemeral-env'
  if (kind === 'retry' && content.length === 0) return 'ephemeral-env'
  if (content.length > 0 && content.every(block => block.type === 'tool-addition' || block.type === 'tool-removal')) {
    return 'ephemeral-env'
  }
  if (CORE_KINDS.has(kind) || form === 'recall' || form === 'relay') return 'core'
  if (kind === 'subagent-settled') return form === 'notice' ? 'notice' : 'core'
  if (form === 'instructions' || kind === 'skill-invocation' || kind === 'agent-instructions') {
    return 'instructions'
  }
  if (form === 'notice' || NOTICE_KINDS.has(kind)) return 'notice'
  return 'other'
}

function keepInputForLevel(inputClass: InputClass, level: DistillLevel): boolean {
  if (inputClass === 'ephemeral-env') return false
  if (inputClass === 'core') return true
  if (inputClass === 'notice') return level === 'detailed'
  return level !== 'outline'
}

function assistantSourceOf(
  source: Record<string, unknown> | undefined,
  level: DistillLevel,
  stripReplayState: boolean,
): Record<string, unknown> {
  if (source?.kind !== 'model' || typeof source.provider !== 'string' || typeof source.model !== 'string') {
    return { kind: 'model', provider: 'distill', model: level }
  }
  if (!stripReplayState || !('replayState' in source)) return source
  const { replayState: _, ...rest } = source
  return rest
}

function boundToolMeta(
  name: string,
  meta: Record<string, unknown> | undefined,
  maxChars: number,
): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined
  if (name === 'read' && Array.isArray(meta.lines) && meta.lines.length > READ_META_MAX_LINES) {
    return { ...meta, lines: meta.lines.slice(0, READ_META_MAX_LINES) }
  }
  if ((name === 'edit' || name === 'write' || name === 'apply_patch' || name === 'str_replace_editor') && Array.isArray(meta.diffs)) {
    return {
      ...meta,
      diffs: meta.diffs.map(item => isRecord(item) ? {
        ...item,
        oldText: typeof item.oldText === 'string' ? trimHeadTail(item.oldText, maxChars, false).text : item.oldText,
        newText: typeof item.newText === 'string' ? trimHeadTail(item.newText, maxChars, false).text : item.newText,
      } : item),
    }
  }
  return meta
}

function isReplaceSurfaceOp(
  op: unknown,
): op is { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number } {
  return isRecord(op) && op.op === 'replace' && typeof op.startSeq === 'number' && typeof op.endSeq === 'number'
}

function resolveSurface(
  events: readonly RawSessionEvent[],
  historyMode: DistillHistoryMode,
): { readonly surfaceSeqs: Set<number>; readonly hasCompaction: boolean } {
  let hasCompaction = false
  const surface: number[] = []
  const active = new Set<number>()

  for (const event of events) {
    if (event.surfaceOp === 'append') {
      if (historyMode === 'compacted') surface.push(event.seq)
      else active.add(event.seq)
      continue
    }
    if (!isReplaceSurfaceOp(event.surfaceOp)) continue
    if (event.type === 'user/message' && isRecord(event.data?.source) && event.data.source.kind === 'compact-checkpoint') {
      hasCompaction = true
    }
    if (historyMode === 'compacted') {
      const start = surface.indexOf(event.surfaceOp.startSeq)
      const end = surface.indexOf(event.surfaceOp.endSeq)
      if (start >= 0 && end >= start) surface.splice(start, end - start + 1, event.seq)
    } else if (
      event.type === 'tool/result'
      && event.surfaceOp.startSeq === event.surfaceOp.endSeq
      && active.has(event.surfaceOp.startSeq)
    ) {
      active.delete(event.surfaceOp.startSeq)
      active.add(event.seq)
    }
  }

  if (historyMode !== 'compacted') return { surfaceSeqs: active, hasCompaction }
  for (const seq of surface) active.add(seq)

  // Rescue the opening human prompt of any surviving turn shadowed by mid-turn compaction.
  let inTurn = false
  let hasActive = false
  let hasHuman = false
  let firstHumanSeq: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      inTurn = true; hasActive = false; hasHuman = false; firstHumanSeq = undefined
    } else if (event.type === 'turn/end') {
      if (inTurn && hasActive && !hasHuman && firstHumanSeq !== undefined) active.add(firstHumanSeq)
      inTurn = false
    } else if (inTurn) {
      const isHuman = event.type === 'user/message' && (!isRecord(event.data?.source) || event.data.source.kind === 'user')
      if (isHuman && event.surfaceOp === 'append' && firstHumanSeq === undefined) firstHumanSeq = event.seq
      if ((event.type === 'user/message' || event.type === 'assistant/message') && active.has(event.seq)) {
        hasActive = true
        if (isHuman) hasHuman = true
      }
    }
  }
  return { surfaceSeqs: active, hasCompaction }
}

function applyOffloadedImages(
  blocks: readonly Record<string, unknown>[],
  indexes: ReadonlySet<number> | undefined,
): readonly Record<string, unknown>[] {
  if (indexes === undefined || indexes.size === 0) return blocks
  let imageIndex = 0
  return blocks.map(block => (
    block.type !== 'image' ? block : indexes.has(imageIndex++) ? { ...block, offloaded: true } : block
  ))
}

function toolResultCallId(message: Record<string, unknown> | undefined): string | undefined {
  if (typeof message?.toolCallId === 'string') return message.toolCallId
  return isRecord(message?.source) && typeof message.source.callId === 'string'
    ? message.source.callId
    : undefined
}

function recordStateEvent(
  eventType: string,
  data: Record<string, unknown>,
  state: { readonly events: Map<string, Record<string, unknown>>; hasExplicitWorkspaceRoot: boolean },
): boolean {
  switch (eventType) {
    case 'agent-preset/selected':
      if (nonEmptyString(data.agentPreset)) state.events.set(eventType, { agentPreset: data.agentPreset })
      return true
    case 'model/selection':
      state.events.set(eventType, data)
      return true
    case 'workspace-root/change':
      if (nonEmptyString(data.cwd)) {
        state.events.set(eventType, { cwd: data.cwd, ...(isRecord(data.host) ? { host: data.host } : {}) })
        state.hasExplicitWorkspaceRoot = true
      }
      return true
    case 'working-directory/change':
      if (!state.hasExplicitWorkspaceRoot && nonEmptyString(data.cwd)) {
        state.events.set('workspace-root/change', { cwd: data.cwd })
      }
      return true
    case 'plan/mode':
      if (typeof data.active === 'boolean') {
        if (data.active) state.events.set(eventType, { active: true })
        else state.events.delete(eventType)
      }
      return true
    case 'permission/preset':
      if (nonEmptyString(data.preset)) state.events.set(eventType, { preset: data.preset })
      return true
    case 'sandbox/mode':
      if (nonEmptyString(data.mode)) state.events.set(eventType, { mode: data.mode })
      return true
    case 'approval/policy':
      if (nonEmptyString(data.policy)) state.events.set(eventType, { policy: data.policy })
      return true
    default:
      return false
  }
}

function trailingAssistantSet(assistants: readonly ExtractedAssistant[]): Set<ExtractedAssistant> {
  const included = new Set<ExtractedAssistant>()
  let hasText = false
  for (let i = assistants.length - 1; i >= 0; i -= 1) {
    const entry = assistants[i]!
    if (entry.hadToolCalls && hasText) break
    if (entry.texts.length > 0) {
      included.add(entry)
      hasText = true
    }
    if (entry.hadToolCalls) break
  }
  return included
}

function trailingAssistantTail(assistants: readonly ExtractedAssistant[]): {
  readonly texts: string[]
  readonly source?: Record<string, unknown>
  readonly sourceMessageIds: readonly string[]
} {
  const texts: string[] = []
  const sourceMessageIds: string[] = []
  for (let i = assistants.length - 1; i >= 0; i -= 1) {
    const entry = assistants[i]!
    if (entry.hadToolCalls && texts.length > 0) break
    if (entry.texts.length > 0) {
      texts.unshift(...entry.texts)
      if (entry.id !== undefined) sourceMessageIds.unshift(entry.id)
    }
    if (entry.hadToolCalls) break
  }
  const last = assistants.at(-1)
  if (last?.id !== undefined && !sourceMessageIds.includes(last.id)) sourceMessageIds.push(last.id)
  const source = last?.source
  return { texts, ...(source === undefined ? {} : { source }), sourceMessageIds }
}

interface TurnSegment {
  leading: LeadingItem[]
  assistants: ExtractedAssistant[]
  trailingGoalChanges: Record<string, unknown>[]
}

function segmentTurnEntries(
  entries: readonly TurnEntry[],
  keptInputIndices: ReadonlySet<number>,
): TurnSegment[] {
  const segments: TurnSegment[] = []
  let current: TurnSegment = { leading: [], assistants: [], trailingGoalChanges: [] }
  let pendingGoals: Record<string, unknown>[] = []
  const flushGoalsTo = (target: 'leading' | 'trailing'): void => {
    if (target === 'leading') current.leading.push(...pendingGoals.map(data => ({ kind: 'goal-change' as const, data })))
    else current.trailingGoalChanges.push(...pendingGoals)
    pendingGoals = []
  }

  entries.forEach((entry, index) => {
    if (entry.kind === 'goal-change') { pendingGoals.push(entry.data); return }
    if (entry.kind === 'input') {
      if (!keptInputIndices.has(index)) return
      if (current.assistants.length > 0) {
        flushGoalsTo('trailing')
        segments.push(current)
        current = { leading: [], assistants: [], trailingGoalChanges: [] }
      }
      flushGoalsTo('leading')
      current.leading.push({ kind: 'input', input: entry.input })
      return
    }
    if (pendingGoals.length > 0) flushGoalsTo(current.assistants.length === 0 ? 'leading' : 'trailing')
    current.assistants.push(entry.assistant)
  })
  flushGoalsTo('trailing')
  return segments.length > 0 || current.leading.length > 0 || current.assistants.length > 0 || current.trailingGoalChanges.length > 0
    ? [...segments, current]
    : [current]
}

function assistantToolKeptForDefault(tool: ExtractedTool, level: DistillLevel): boolean {
  if (tool.interactive || (level === 'summary' && tool.problem)) return true
  return (tool.ptcDispatches ?? []).some(sub => sub.interactive)
}

function buildTurnCatalog(
  turnNum: number,
  entries: readonly TurnEntry[],
): { readonly thinkItemId?: string; readonly items: readonly DistillItemMeta[] } {
  const firstNonEphemeralIdx = entries.findIndex(
    entry => entry.kind === 'input' && entry.input.inputClass !== 'ephemeral-env',
  )
  const hasTierInput = {
    outline: entries.some(entry => entry.kind === 'input' && keepInputForLevel(entry.input.inputClass, 'outline')),
    summary: entries.some(entry => entry.kind === 'input' && keepInputForLevel(entry.input.inputClass, 'summary')),
    detailed: entries.some(entry => entry.kind === 'input' && keepInputForLevel(entry.input.inputClass, 'detailed')),
  }
  const inputDefaultsByIdx = new Map<number, Record<DistillLevel, DistillItemDisposition>>()
  entries.forEach((entry, index) => {
    if (entry.kind !== 'input' || entry.input.inputClass === 'ephemeral-env') return
    const defaults: Record<DistillLevel, DistillItemDisposition> = {
      outline: (keepInputForLevel(entry.input.inputClass, 'outline') || (!hasTierInput.outline && index === firstNonEphemeralIdx)) ? 'keep' : 'drop',
      summary: (keepInputForLevel(entry.input.inputClass, 'summary') || (!hasTierInput.summary && index === firstNonEphemeralIdx)) ? 'keep' : 'drop',
      detailed: (keepInputForLevel(entry.input.inputClass, 'detailed') || (!hasTierInput.detailed && index === firstNonEphemeralIdx)) ? 'keep' : 'drop',
    }
    entry.input.defaults = defaults
    inputDefaultsByIdx.set(index, defaults)
  })

  const keptAssistants = new Map<DistillLevel, Set<ExtractedAssistant>>()
  for (const level of ['outline', 'summary'] as const) {
    const keptInputs = new Set<number>()
    for (const [index, defaults] of inputDefaultsByIdx) {
      if (defaults[level] === 'keep') keptInputs.add(index)
    }
    const keptSet = new Set<ExtractedAssistant>()
    for (const segment of segmentTurnEntries(entries, keptInputs)) {
      let lastEmittedIdx = -1
      for (let i = 0; i < segment.assistants.length; i += 1) {
        const assistant = segment.assistants[i]!
        if (assistant.texts.length === 0 && assistant.mediaBlocks.length > 0) keptSet.add(assistant)
        if (assistant.tools.some(tool => assistantToolKeptForDefault(tool, level))) {
          keptSet.add(assistant)
          lastEmittedIdx = i
        }
      }
      const tailSet = trailingAssistantSet(segment.assistants.slice(lastEmittedIdx + 1))
      for (const assistant of segment.assistants.slice(lastEmittedIdx + 1)) {
        if (tailSet.has(assistant) || (assistant.texts.length === 0 && assistant.mediaBlocks.length > 0)) keptSet.add(assistant)
      }
    }
    keptAssistants.set(level, keptSet)
  }

  let inOrd = 0
  let toolOrd = 0
  let outOrd = 0
  let remainingThinkChars = REASONING_MAX_CHARS
  let thinkTokens = 0
  let thinkPlaceholderIndex: number | undefined
  const items: DistillItemMeta[] = []

  for (const entry of entries) {
    if (entry.kind === 'input') {
      if (entry.input.inputClass === 'ephemeral-env') continue
      const id = `t${turnNum}:in:${++inOrd}`
      entry.input.itemId = id
      items.push({ id, tokens: estimateBlocksTokens(entry.input.content), defaults: entry.input.defaults! })
      continue
    }
    if (entry.kind !== 'assistant') continue

    const assistant = entry.assistant
    const toolById = new Map(assistant.tools.map(tool => [tool.callId, tool]))
    const hasContent = assistant.texts.length > 0 || assistant.mediaBlocks.length > 0
    let emittedAssistantItem = false

    const emitAssistantItem = (): void => {
      if (!hasContent || emittedAssistantItem) return
      emittedAssistantItem = true
      const id = `t${turnNum}:out:${++outOrd}`
      assistant.itemId = id
      const defaults: Record<DistillLevel, DistillItemDisposition> = {
        outline: keptAssistants.get('outline')!.has(assistant) ? 'keep' : 'drop',
        summary: keptAssistants.get('summary')!.has(assistant) ? 'keep' : 'drop',
        detailed: 'keep',
      }
      assistant.defaults = defaults
      const nonToolBlocks = assistant.content.filter(block => block.type !== 'reasoning' && block.type !== 'tool-call')
      items.push({
        id,
        tokens: estimateBlocksTokens(nonToolBlocks),
        defaults,
        ...(assistant.id === undefined ? {} : { ref: assistant.id }),
      })
    }

    for (const block of assistant.content) {
      if (block.type === 'reasoning') {
        if (typeof block.text === 'string' && block.text.trim() !== '') {
          if (thinkPlaceholderIndex === undefined) {
            thinkPlaceholderIndex = items.length
            items.push({ id: `t${turnNum}:think`, tokens: 0, defaults: { outline: 'drop', summary: 'drop', detailed: 'keep' } })
          }
          if (remainingThinkChars >= 40) {
            const trimmed = trimHeadTail(block.text, remainingThinkChars, false)
            remainingThinkChars = Math.max(0, remainingThinkChars - trimmed.text.length)
            thinkTokens += estimateTextTokens(trimmed.text)
          }
        }
      } else if (block.type === 'tool-call') {
        const tool = typeof block.id === 'string' ? toolById.get(block.id) : undefined
        if (tool === undefined) continue
        const id = `t${turnNum}:tool:${++toolOrd}`
        tool.itemId = id
        const defaults: Record<DistillLevel, DistillItemDisposition> = tool.interactive
          ? { outline: 'keep', summary: 'keep', detailed: 'keep' }
          : tool.problem
            ? { outline: 'drop', summary: 'keep', detailed: 'keep' }
            : { outline: 'drop', summary: 'fold', detailed: 'keep' }
        tool.defaults = defaults
        const bounded = boundToolPayload('detailed', tool, tool.resultBlocks, tool.rawMeta, tool.resultText)
        const ptcDispatches = tool.ptcDispatches?.map(sub => ({
          ...sub,
          content: boundToolPayload('detailed', sub, sub.content, sub.meta).blocks,
        }))
        const tokens = 8 + estimateTextTokens(tool.name) + estimateTextTokens(tool.arguments)
          + estimateBlocksTokens(bounded.blocks) + estimatePtcInteractiveTokens(ptcDispatches)
        items.push({ id, tokens, defaults, ...(tool.problem ? { problem: true } : {}), ref: tool.callId })
      } else {
        emitAssistantItem()
      }
    }
    emitAssistantItem()
  }

  let thinkItemId: string | undefined
  if (thinkPlaceholderIndex !== undefined) {
    thinkItemId = `t${turnNum}:think`
    items[thinkPlaceholderIndex] = {
      id: thinkItemId,
      tokens: Math.max(thinkTokens, 1),
      defaults: { outline: 'drop', summary: 'drop', detailed: 'keep' },
    }
  }
  return { ...(thinkItemId === undefined ? {} : { thinkItemId }), items }
}

function preIndexEvents(events: readonly RawSessionEvent[], surfaceSeqs: ReadonlySet<number>) {
  const offloadedImages = new Map<number, Set<number>>()
  const toolCalls = new Map<string, { readonly name: string; readonly arguments: string }>()
  const toolResults = new Map<string, { readonly seq: number; readonly data: Record<string, unknown>; readonly message: Record<string, unknown> }>()
  const deliverables = new Map<string, readonly Record<string, unknown>[]>()
  const ptcStarts = new Map<string, Pick<PtcDispatch, 'rootCallId' | 'parentCallId' | 'subCallId' | 'name' | 'arguments'> | null>()
  const ptcDispatchesByRoot = new Map<string, PtcDispatch[]>()
  let inTurn = false

  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {}
    if (event.type === 'turn/start') { inTurn = true; continue }
    if (event.type === 'turn/end') { inTurn = false; continue }
    if (event.type === 'image/offload' && Array.isArray(data.targets)) {
      for (const target of data.targets) {
        if (!isRecord(target) || typeof target.seq !== 'number' || !surfaceSeqs.has(target.seq) || !Array.isArray(target.imageIndexes)) continue
        let indexes = offloadedImages.get(target.seq)
        if (indexes === undefined) offloadedImages.set(target.seq, (indexes = new Set()))
        for (const index of target.imageIndexes) {
          if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) indexes.add(index)
        }
      }
      continue
    }
    // Single-node pruned tool/result replacements may be logged during idle manual compaction.
    if (event.type === 'tool/result' && surfaceSeqs.has(event.seq)) {
      const message = isRecord(data.message) ? data.message : undefined
      const callId = toolResultCallId(message)
      if (message !== undefined && callId !== undefined) {
        toolResults.set(callId, { seq: event.seq, data, message })
      }
      continue
    }
    if (!inTurn) continue
    if (event.type === 'tool/call' && typeof data.callId === 'string') {
      toolCalls.set(data.callId, {
        name: typeof data.name === 'string' ? data.name : 'tool',
        arguments: typeof data.arguments === 'string' ? data.arguments : '{}',
      })
    } else if (event.type === 'deliverables/presented' && typeof data.callId === 'string' && Array.isArray(data.files)) {
      deliverables.set(data.callId, data.files.filter(isRecord))
    } else if (
      (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch')
      && nonEmptyString(data.rootCallId)
      && nonEmptyString(data.parentCallId)
      && nonEmptyString(data.subCallId)
      && nonEmptyString(data.name)
    ) {
      if (event.type === 'tool/ptc-dispatch-start') {
        if (!ptcStarts.has(data.subCallId)) {
          ptcStarts.set(data.subCallId, {
            rootCallId: data.rootCallId,
            parentCallId: data.parentCallId,
            subCallId: data.subCallId,
            name: data.name,
            arguments: data.arguments === undefined ? {} : data.arguments,
          })
        }
        continue
      }
      const start = ptcStarts.get(data.subCallId)
      if (!start || start.rootCallId !== data.rootCallId || start.parentCallId !== data.parentCallId || start.name !== data.name) {
        continue
      }
      ptcStarts.set(data.subCallId, null)
      const content = Array.isArray(data.content) ? data.content.filter(isRecord) : []
      const isError = data.isError === true
      const rawError = isRecord(data.error) ? data.error : undefined
      let list = ptcDispatchesByRoot.get(start.rootCallId)
      if (list === undefined) ptcDispatchesByRoot.set(start.rootCallId, (list = []))
      list.push({
        ...start,
        isError,
        problem: isProblemToolResult(isError, rawError, textOfBlocks(content)),
        interactive: INTERACTIVE_TOOLS.has(start.name),
        content,
        ...('meta' in data && data.meta !== undefined ? { meta: data.meta } : {}),
        ...(rawError === undefined ? {} : { error: rawError }),
      })
    }
  }
  return { offloadedImages, toolCalls, toolResults, deliverables, ptcDispatchesByRoot }
}

function extractInputMessage(
  event: RawSessionEvent,
  data: Record<string, unknown>,
  offloadedImages: ReadonlyMap<number, ReadonlySet<number>>,
): ExtractedInputMessage {
  const rawContent = Array.isArray(data.content) ? data.content.filter(isRecord) : []
  const content = applyOffloadedImages(rawContent, offloadedImages.get(event.seq))
  const source = normalizeInputSource(isRecord(data.source) ? data.source : { kind: 'user' })
  return {
    source,
    inputClass: classifyInputSource(source, content),
    content,
    text: textOfBlocks(content),
  }
}

function analyzeEvents(
  events: readonly RawSessionEvent[],
  options: {
    readonly anchorMessageId?: string | undefined
    readonly historyMode?: DistillHistoryMode | undefined
    readonly locale?: string | undefined
  } = {},
) {
  const historyMode: DistillHistoryMode = options.historyMode ?? 'transcript'
  const { surfaceSeqs, hasCompaction } = resolveSurface(events, historyMode)
  const index = preIndexEvents(events, surfaceSeqs)
  const sessionState = {
    events: new Map<string, Record<string, unknown>>(),
    hasExplicitWorkspaceRoot: false,
  }
  let todos: readonly TodoEntry[] | undefined
  let sourceTitle = ''
  const preTurnGoalChanges: Record<string, unknown>[] = []
  const pendingIdleCheckpoints: ExtractedInputMessage[] = []
  const turns: SettledTurn[] = []

  interface ActiveTurn {
    readonly sourceTurn: number
    readonly entries: TurnEntry[]
    readonly inputs: ExtractedInputMessage[]
    readonly assistants: ExtractedAssistant[]
    readonly turnMessageIds: string[]
    readonly actionCardDecisions: Record<string, unknown>[]
    hasPlanWrite: boolean
    sourceTokens: number
    toolCount: number
    problemToolCount: number
  }
  let active: ActiveTurn | undefined

  const pushOrphanGoal = (data: Record<string, unknown>): void => {
    ;(turns.at(-1)?.trailingGoalChanges ?? preTurnGoalChanges).push(data)
  }

  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {}
    if (event.type === 'session/title' && typeof data.title === 'string' && data.title.trim() !== '') {
      sourceTitle = data.title.trim()
      continue
    }
    if (recordStateEvent(event.type, data, sessionState)) continue
    if (event.type === 'todo/write' && Array.isArray(data.todos)) {
      todos = data.todos
        .filter(isRecord)
        .filter(item => typeof item.content === 'string' && item.content.trim() !== '')
        .map(item => ({ content: item.content as string, status: normalizeTodoStatus(item.status) }))
      if (active !== undefined && todos.length > 0) active.hasPlanWrite = true
      continue
    }
    if (event.type === 'goal/change') {
      if (active !== undefined) active.entries.push({ kind: 'goal-change', data })
      else pushOrphanGoal(data)
      continue
    }
    if (
      event.type === 'action-cards/decision'
      && nonEmptyString(data.cardId)
      && nonEmptyString(data.action)
      && nonEmptyString(data.phase)
    ) {
      if (active !== undefined) active.actionCardDecisions.push(data)
      else turns.at(-1)?.actionCardDecisions.push(data)
      continue
    }
    if (event.type === 'turn/start') {
      const turnNum = typeof data.turn === 'number' ? data.turn : turns.length + 1
      if (active === undefined || active.sourceTurn !== turnNum) {
        active = {
          sourceTurn: turnNum,
          entries: [],
          inputs: [],
          assistants: [],
          turnMessageIds: [],
          actionCardDecisions: [],
          hasPlanWrite: false,
          sourceTokens: 0,
          toolCount: 0,
          problemToolCount: 0,
        }
      }
      continue
    }
    if (event.type === 'turn/end') {
      if (active === undefined) continue
      const finished = active
      active = undefined
      if (finished.inputs.length === 0 && finished.assistants.length === 0) {
        // Preserve chronological goal/change records even when a turn is fully shadowed.
        for (const entry of finished.entries) {
          if (entry.kind === 'goal-change') pushOrphanGoal(entry.data)
        }
        continue
      }
      if (historyMode === 'compacted' && pendingIdleCheckpoints.length > 0) {
        const idle = pendingIdleCheckpoints.splice(0)
        finished.entries.unshift(...idle.map(input => ({ kind: 'input' as const, input })))
        finished.inputs.unshift(...idle)
        for (const checkpoint of idle) {
          finished.sourceTokens += estimateBlocksTokens(checkpoint.content)
        }
      }
      const humanInput = finished.inputs.find(input => input.source.kind === 'user' && input.text !== '')
      const fallbackInput = finished.inputs.find(input => input.inputClass !== 'ephemeral-env' && input.text !== '')
      const endedReason = isRecord(data.reason) ? data.reason : { kind: 'completed' }
      const turnNum = turns.length + 1
      const catalog = buildTurnCatalog(turnNum, finished.entries)
      turns.push({
        turn: turnNum,
        endedReason,
        endedReasonLabel: typeof endedReason.kind === 'string' ? endedReason.kind : 'completed',
        entries: finished.entries,
        trailingGoalChanges: [],
        actionCardDecisions: finished.actionCardDecisions,
        promptExcerpt: singleLineExcerpt(humanInput?.text || fallbackInput?.text || '(attachment)', 100),
        hasFinalReply: trailingAssistantTail(finished.assistants).texts.length > 0,
        toolCount: finished.toolCount,
        problemToolCount: finished.problemToolCount,
        hasPlan: finished.hasPlanWrite,
        turnMessageIds: finished.turnMessageIds,
        stateSnapshot: { events: new Map(sessionState.events), ...(todos === undefined ? {} : { todos }) },
        sourceTokens: Math.max(finished.sourceTokens, 1),
        ...(catalog.thinkItemId === undefined ? {} : { thinkItemId: catalog.thinkItemId }),
        items: catalog.items,
      })
      continue
    }
    if (active === undefined) {
      if (historyMode === 'compacted' && event.type === 'user/message' && surfaceSeqs.has(event.seq)) {
        const input = extractInputMessage(event, data, index.offloadedImages)
        if (input.source.kind === 'compact-checkpoint') {
          pendingIdleCheckpoints.push(input)
        }
      }
      continue
    }
    if (event.type === 'user/message' && surfaceSeqs.has(event.seq)) {
      const input = extractInputMessage(event, data, index.offloadedImages)
      if (typeof data.id === 'string') active.turnMessageIds.push(data.id)
      active.inputs.push(input)
      active.entries.push({ kind: 'input', input })
      active.sourceTokens += estimateBlocksTokens(input.content)
    } else if (event.type === 'assistant/message' && surfaceSeqs.has(event.seq)) {
      const message = isRecord(data.message) ? data.message : undefined
      if (message === undefined) continue
      const content = Array.isArray(message.content) ? message.content.filter(isRecord) : []
      const messageId = typeof message.id === 'string' ? message.id : undefined
      if (messageId !== undefined) active.turnMessageIds.push(messageId)
      active.sourceTokens += estimateBlocksTokens(content)
      const texts: string[] = []
      const mediaBlocks: Record<string, unknown>[] = []
      const tools: ExtractedTool[] = []
      let hadToolCalls = false
      let hadDroppedToolCalls = false
      for (const block of content) {
        if (block.type === 'tool-call') {
          hadToolCalls = true
          const callId = typeof block.id === 'string' ? block.id : undefined
          const call = callId === undefined ? undefined : index.toolCalls.get(callId)
          const res = callId === undefined ? undefined : index.toolResults.get(callId)
          if (callId === undefined || call === undefined || res === undefined) {
            hadDroppedToolCalls = true
            continue
          }
          const rawBlocks = Array.isArray(res.message.content) ? res.message.content.filter(isRecord) : []
          const resultBlocks = applyOffloadedImages(rawBlocks, index.offloadedImages.get(res.seq))
          active.sourceTokens += estimateBlocksTokens(resultBlocks)
          const resultText = textOfBlocks(resultBlocks)
          const isError = res.message.isError === true
          const rawError = isRecord(res.data.error) ? res.data.error : undefined
          const problem = isProblemToolResult(isError, rawError, resultText)
          const interactive = INTERACTIVE_TOOLS.has(call.name)
          const presentedFiles = index.deliverables.get(callId)
          const ptcDispatches = index.ptcDispatchesByRoot.get(callId)
          active.sourceTokens += estimatePtcInteractiveTokens(ptcDispatches)
          active.toolCount += 1
          if (problem) active.problemToolCount += 1
          tools.push({
            callId,
            name: call.name,
            arguments: call.arguments,
            ...(isRecord(res.data.meta) ? { rawMeta: res.data.meta } : {}),
            ...(rawError === undefined ? {} : { rawError }),
            isError,
            problem,
            interactive,
            resultText,
            resultBlocks,
            ...(presentedFiles === undefined ? {} : { presentedFiles }),
            ...(ptcDispatches === undefined || ptcDispatches.length === 0 ? {} : { ptcDispatches }),
            label: toolLabelOf(call.name, call.arguments),
          })
        } else if (block.type === 'text') {
          if (typeof block.text === 'string' && block.text.trim() !== '') texts.push(block.text)
        } else if (block.type !== 'reasoning') {
          mediaBlocks.push(block)
        }
      }
      const assistant: ExtractedAssistant = {
        ...(messageId === undefined ? {} : { id: messageId }),
        ...(isRecord(message.source) ? { source: message.source } : {}),
        content,
        texts,
        mediaBlocks,
        hadToolCalls,
        hadDroppedToolCalls,
        tools,
      }
      active.assistants.push(assistant)
      active.entries.push({ kind: 'assistant', assistant })
    }
  }

  if (historyMode === 'compacted' && pendingIdleCheckpoints.length > 0) {
    const checkpointTokens = pendingIdleCheckpoints.reduce((sum, item) => sum + estimateBlocksTokens(item.content), 0)
    const checkpointEntries = pendingIdleCheckpoints.map(input => ({ kind: 'input' as const, input }))
    const turnNum = turns.length + 1
    const catalog = buildTurnCatalog(turnNum, checkpointEntries)
    turns.push({
      turn: turnNum,
      endedReason: { kind: 'completed' },
      endedReasonLabel: 'completed',
      entries: checkpointEntries,
      trailingGoalChanges: [],
      actionCardDecisions: [],
      promptExcerpt: singleLineExcerpt(pendingIdleCheckpoints[0]!.text || formatCompactionExcerpt(options.locale), 100),
      hasFinalReply: false,
      toolCount: 0,
      problemToolCount: 0,
      hasPlan: false,
      turnMessageIds: [],
      stateSnapshot: { events: new Map(sessionState.events), ...(todos === undefined ? {} : { todos }) },
      sourceTokens: Math.max(checkpointTokens, 1),
      ...(catalog.thinkItemId === undefined ? {} : { thinkItemId: catalog.thinkItemId }),
      items: catalog.items,
    })
  }

  const matched = options.anchorMessageId
    ? turns.find(turn => turn.turnMessageIds.includes(options.anchorMessageId!))
    : undefined
  return {
    sourceTitle,
    preTurnGoalChanges,
    turns,
    hasCompaction,
    historyMode,
    defaultThroughTurn: matched?.turn ?? turns.length,
  }
}

function buildTrimmedBlocks(
  blocks: readonly Record<string, unknown>[],
  text: string,
  maxChars: number,
  preserveExitCode: boolean,
): readonly Record<string, unknown>[] {
  if (!blocks.some(block => block.type === 'text' && typeof block.text === 'string')) {
    return blocks
  }
  const trimmed = trimHeadTail(text, maxChars, preserveExitCode)
  let emittedText = false
  return blocks.flatMap(block => {
    if (block.type !== 'text' || typeof block.text !== 'string') return [block]
    if (emittedText) return []
    emittedText = true
    return [{ type: 'text', text: trimmed.text }]
  })
}

function boundToolPayload(
  level: DistillLevel,
  spec: { readonly name: string; readonly interactive: boolean; readonly problem: boolean },
  blocks: readonly Record<string, unknown>[],
  rawMeta: unknown,
  resultText?: string,
): { readonly blocks: readonly Record<string, unknown>[]; readonly meta: unknown } {
  if (spec.interactive) return { blocks, meta: rawMeta }
  const maxChars = spec.problem
    ? (level === 'summary' ? PROBLEM_TOOL_MAX_CHARS_SUMMARY : PROBLEM_TOOL_MAX_CHARS_DETAILED)
    : ROUTINE_TOOL_MAX_CHARS
  return {
    blocks: buildTrimmedBlocks(blocks, resultText ?? textOfBlocks(blocks), maxChars, spec.name === 'bash'),
    meta: isRecord(rawMeta) ? boundToolMeta(spec.name, rawMeta, maxChars) : rawMeta,
  }
}

function promotePtcDispatch(sub: PtcDispatch): ExtractedTool {
  const args = typeof sub.arguments === 'string' ? sub.arguments : JSON.stringify(sub.arguments ?? {})
  const resultText = textOfBlocks(sub.content)
  return {
    callId: sub.subCallId,
    name: sub.name,
    arguments: args,
    ...(isRecord(sub.meta) ? { rawMeta: sub.meta } : {}),
    ...(sub.error === undefined ? {} : { rawError: sub.error }),
    isError: sub.isError,
    problem: sub.problem,
    interactive: sub.interactive,
    resultText,
    resultBlocks: sub.content,
    label: toolLabelOf(sub.name, args),
  }
}

function fallbackNoteText(
  leading: readonly LeadingItem[],
  hasAssistants: boolean,
  endedReasonLabel: string,
  locale: string | undefined,
): string {
  const pureCompaction = !hasAssistants
    && leading.some(item => item.kind === 'input' && item.input.source.kind === 'compact-checkpoint')
    && leading.every(item => item.kind !== 'input' || item.input.source.kind === 'compact-checkpoint')
  return pureCompaction
    ? formatCompactionCarriedNote(locale)
    : formatNoReplyNote(endedReasonLabel, locale)
}

function turnHasOverrides(
  turnNum: number,
  overrides: Readonly<Record<string, DistillOverrideDisposition>> | undefined,
): boolean {
  if (overrides === undefined) return false
  const prefix = `t${turnNum}:`
  for (const key of Object.keys(overrides)) {
    if (key.startsWith(prefix)) return true
  }
  return false
}

function planTurnForTier(
  turn: SettledTurn,
  level: DistillLevel,
  locale: string | undefined,
  itemOverrides?: Readonly<Record<string, DistillOverrideDisposition>>,
): PlannedTurn {
  const hasOverrides = turnHasOverrides(turn.turn, itemOverrides)
  const keptInputIndices = new Set<number>()
  let firstNonEphemeralInputIndex: number | undefined
  turn.entries.forEach((entry, index) => {
    if (entry.kind !== 'input' || entry.input.inputClass === 'ephemeral-env') return
    if (firstNonEphemeralInputIndex === undefined) firstNonEphemeralInputIndex = index
    const ov = entry.input.itemId !== undefined ? itemOverrides?.[entry.input.itemId] : undefined
    const keep = ov !== undefined ? ov === 'keep' : keepInputForLevel(entry.input.inputClass, level)
    if (keep) keptInputIndices.add(index)
  })
  if (!hasOverrides && keptInputIndices.size === 0 && firstNonEphemeralInputIndex !== undefined) {
    keptInputIndices.add(firstNonEphemeralInputIndex)
  }

  const keepReasoning = turn.thinkItemId !== undefined
    && ((itemOverrides?.[turn.thinkItemId] ?? (level === 'detailed' ? 'keep' : 'drop')) === 'keep')
  const resolveTool = (tool: ExtractedTool) => {
    const ov = tool.itemId !== undefined ? itemOverrides?.[tool.itemId] : undefined
    const disp: DistillItemDisposition = ov ?? (
      tool.interactive || level === 'detailed'
        ? 'keep'
        : level === 'summary'
          ? (tool.problem ? 'keep' : 'fold')
          : 'drop'
    )
    return { ov, disp }
  }
  let manuallyDroppedOutput = false
  if (hasOverrides) {
    let hasSurviving = keptInputIndices.size > 0 || keepReasoning
    for (const entry of turn.entries) {
      if (entry.kind !== 'assistant') continue
      const { assistant } = entry
      if (assistant.itemId !== undefined) {
        const ov = itemOverrides?.[assistant.itemId]
        if (ov === 'drop') manuallyDroppedOutput = true
        if ((ov ?? assistant.defaults![level]) === 'keep') hasSurviving = true
      }
      for (const tool of assistant.tools) {
        const { ov, disp } = resolveTool(tool)
        if (ov === 'drop') manuallyDroppedOutput = true
        if (disp !== 'drop' || (ov !== 'drop' && (tool.ptcDispatches ?? []).some(sub => sub.interactive))) {
          hasSurviving = true
        }
      }
    }
    if (!hasSurviving) {
      return {
        isEmpty: true,
        steps: [],
        trailingGoalChanges: turn.trailingGoalChanges,
        tokens: 0,
        keptTools: 0,
        foldedTools: 0,
        droppedTools: turn.toolCount,
        keptProblems: 0,
      }
    }
  }

  const segments = segmentTurnEntries(turn.entries, keptInputIndices)
  if (keptInputIndices.size === 0 && (hasOverrides || firstNonEphemeralInputIndex === undefined)) {
    const text = hasOverrides ? formatOmittedInputNote(locale) : '(empty prompt)'
    segments[hasOverrides ? 0 : segments.length - 1]!.leading.unshift({
      kind: 'input',
      input: { source: { kind: 'user' }, inputClass: 'core', content: [{ type: 'text', text }], text },
    })
  }

  const steps: PlannedStep[] = []
  let tokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0
  let remainingReasoningChars = REASONING_MAX_CHARS

  const takeReasoning = (assistant: ExtractedAssistant): { readonly blocks: Record<string, unknown>[]; readonly modified: boolean } => {
    const blocks: Record<string, unknown>[] = []
    let modified = false
    for (const block of assistant.content) {
      if (block.type !== 'reasoning') continue
      if (keepReasoning && typeof block.text === 'string' && block.text.trim() !== '' && remainingReasoningChars >= 40) {
        const trimmed = trimHeadTail(block.text, remainingReasoningChars, false)
        remainingReasoningChars = Math.max(0, remainingReasoningChars - trimmed.text.length)
        if (trimmed.shortened) modified = true
        blocks.push({ type: 'reasoning', text: trimmed.text })
      } else modified = true
    }
    return { blocks, modified }
  }

  const planTool = (tool: ExtractedTool): PlannedTool => {
    keptTools += 1
    if (tool.problem) keptProblems += 1
    const bounded = boundToolPayload(level, tool, tool.resultBlocks, tool.rawMeta, tool.resultText)
    const meta = isRecord(bounded.meta) ? bounded.meta : undefined
    const hasNonZeroExit = (parseExitCode(tool.resultText) ?? 0) !== 0
    const isError = tool.name === 'bash' && hasNonZeroExit ? false : tool.isError
    const ptcDispatches = tool.ptcDispatches === undefined || tool.ptcDispatches.length === 0
      ? undefined
      : tool.ptcDispatches.map(sub => {
        const subBounded = boundToolPayload(level, sub, sub.content, sub.meta)
        return {
          rootCallId: sub.rootCallId,
          parentCallId: sub.parentCallId,
          subCallId: sub.subCallId,
          name: sub.name,
          arguments: sub.arguments,
          isError: sub.isError,
          problem: sub.problem,
          interactive: sub.interactive,
          content: subBounded.blocks,
          ...(subBounded.meta === undefined ? {} : { meta: subBounded.meta }),
          ...(!sub.isError || sub.error === undefined ? {} : { error: sub.error }),
        }
      })
    tokens += 8 + estimateTextTokens(tool.name) + estimateTextTokens(tool.arguments)
      + estimateBlocksTokens(bounded.blocks) + estimatePtcInteractiveTokens(ptcDispatches)
    return {
      ...(tool.itemId === undefined ? {} : { itemId: tool.itemId }),
      callId: tool.callId,
      name: tool.name,
      arguments: tool.arguments,
      ...(meta === undefined ? {} : { meta }),
      ...(!isError || tool.rawError === undefined ? {} : { error: tool.rawError }),
      isError,
      blocks: bounded.blocks,
      ...(tool.presentedFiles === undefined ? {} : { presentedFiles: tool.presentedFiles }),
      ...(ptcDispatches === undefined ? {} : { ptcDispatches }),
    }
  }

  const pushDigest = (routineTools: readonly ExtractedTool[], blocks: Record<string, unknown>[]): void => {
    if (routineTools.length === 0) return
    foldedTools += routineTools.length
    const digest = formatFoldedDigest(routineTools, locale)
    tokens += estimateTextTokens(digest) + 2
    blocks.push({ type: 'text', text: digest })
  }

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const segment = segments[segIdx]!
    const isFinalSegment = segIdx === segments.length - 1
    let leadingPending = segment.leading.length > 0
    const takeLeading = (): readonly LeadingItem[] => {
      if (!leadingPending) return []
      leadingPending = false
      for (const item of segment.leading) {
        if (item.kind === 'input') tokens += estimateBlocksTokens(item.input.content)
      }
      return segment.leading
    }

    const segmentSteps: PlannedStep[] = []
    if (level === 'detailed') {
      for (const assistant of segment.assistants) {
        const toolById = new Map(assistant.tools.map(tool => [tool.callId, tool]))
        const keepMsg = assistant.itemId === undefined || (itemOverrides?.[assistant.itemId] ?? 'keep') === 'keep'
        const blocks: Record<string, unknown>[] = []
        const plannedTools: PlannedTool[] = []
        let modified = assistant.hadDroppedToolCalls
        for (const block of assistant.content) {
          if (block.type === 'reasoning') {
            if (keepReasoning && typeof block.text === 'string' && block.text.trim() !== '' && remainingReasoningChars >= 40) {
              const trimmed = trimHeadTail(block.text, remainingReasoningChars, false)
              remainingReasoningChars = Math.max(0, remainingReasoningChars - trimmed.text.length)
              if (trimmed.shortened) modified = true
              blocks.push({ type: 'reasoning', text: trimmed.text })
            } else modified = true
          } else if (block.type === 'tool-call') {
            modified = true
            const matched = typeof block.id === 'string' ? toolById.get(block.id) : undefined
            if (matched === undefined) continue
            const { ov, disp } = resolveTool(matched)
            if (disp === 'keep') {
              const planned = planTool(matched)
              plannedTools.push(planned)
              blocks.push({ type: 'tool-call', id: planned.callId, name: planned.name, arguments: planned.arguments })
            } else {
              droppedTools += 1
              if (ov !== 'drop') {
                for (const sub of matched.ptcDispatches ?? []) {
                  if (!sub.interactive) continue
                  const planned = planTool(promotePtcDispatch(sub))
                  plannedTools.push(planned)
                  blocks.push({ type: 'tool-call', id: planned.callId, name: planned.name, arguments: planned.arguments })
                }
              }
            }
          } else if (keepMsg) {
            blocks.push(block)
          } else modified = true
        }
        if (blocks.length === 0) continue
        tokens += estimateBlocksTokens(blocks)
        segmentSteps.push({
          leading: takeLeading(),
          assistant: {
            ...(assistant.itemId === undefined ? {} : { itemId: assistant.itemId }),
            blocks,
            source: assistantSourceOf(assistant.source, level, modified),
            sourceMessageIds: assistant.id === undefined ? [] : [assistant.id],
          },
          tools: plannedTools,
          goalChangesAfter: [],
        })
      }
    } else {
      const pendingReasoning: Record<string, unknown>[] = []
      const pendingRoutine: ExtractedTool[] = []
      const pendingMedia: Record<string, unknown>[] = []
      const toolEmitting = segment.assistants.map(assistant => assistant.tools.some(tool => {
        const { ov, disp } = resolveTool(tool)
        return disp === 'keep' || (ov !== 'drop' && (tool.ptcDispatches ?? []).some(sub => sub.interactive))
      }))
      const lastToolEmittedIdx = toolEmitting.lastIndexOf(true)
      const tailCandidates = segment.assistants
        .slice(lastToolEmittedIdx + 1)
        .filter(a => (a.itemId !== undefined ? itemOverrides?.[a.itemId] : undefined) !== 'drop')
      const tailSet = trailingAssistantSet(tailCandidates)
      const emitsIntermediate = segment.assistants.map(assistant => {
        const msgOv = assistant.itemId !== undefined ? itemOverrides?.[assistant.itemId] : undefined
        const hasEmittedTool = assistant.tools.some(tool => {
          const { ov, disp } = resolveTool(tool)
          return disp === 'keep' || (ov !== 'drop' && (tool.ptcDispatches ?? []).some(sub => sub.interactive))
        })
        const forceEmitMsg = hasOverrides && msgOv === 'keep' && !tailSet.has(assistant)
        return hasEmittedTool || forceEmitMsg
      })
      const finalIntermediateIdx = emitsIntermediate.lastIndexOf(true)
      const closingPreview = segment.assistants
        .slice(finalIntermediateIdx + 1)
        .filter(a => (a.itemId !== undefined ? itemOverrides?.[a.itemId] : undefined) !== 'drop')
      const closingPreviewTail = trailingAssistantTail(closingPreview)
      const hasClosingReplyOrMedia = closingPreviewTail.texts.join('\n\n').trim() !== ''
        || closingPreview.some(a => a.mediaBlocks.length > 0)
      let lastEmittedIdx = -1

      for (let i = 0; i < segment.assistants.length; i += 1) {
        const assistant = segment.assistants[i]!
        const msgOv = assistant.itemId !== undefined ? itemOverrides?.[assistant.itemId] : undefined
        const stepReasoning = keepReasoning ? takeReasoning(assistant).blocks : []
        const keptStepTools: ExtractedTool[] = []
        const routineTools: ExtractedTool[] = []
        for (const tool of assistant.tools) {
          const { ov, disp } = resolveTool(tool)
          if (disp === 'keep') keptStepTools.push(tool)
          else if (disp === 'fold') {
            routineTools.push(tool)
            keptStepTools.push(...(tool.ptcDispatches ?? []).filter(sub => sub.interactive).map(promotePtcDispatch))
          } else {
            droppedTools += 1
            if (ov !== 'drop') {
              keptStepTools.push(...(tool.ptcDispatches ?? []).filter(sub => sub.interactive).map(promotePtcDispatch))
            }
          }
        }
        const forceEmitMsg = hasOverrides && msgOv === 'keep' && !tailSet.has(assistant)
        if (keptStepTools.length === 0 && !forceEmitMsg) {
          pendingReasoning.push(...stepReasoning)
          pendingRoutine.push(...routineTools)
          if (msgOv !== 'drop') pendingMedia.push(...assistant.mediaBlocks)
          continue
        }
        const blocks: Record<string, unknown>[] = [...pendingReasoning, ...stepReasoning]
        pendingReasoning.length = 0
        const flushDigestHere = !hasClosingReplyOrMedia && i === finalIntermediateIdx
        if (flushDigestHere) {
          pendingRoutine.push(...routineTools)
          pushDigest(pendingRoutine, blocks)
          pendingRoutine.length = 0
        }
        blocks.push(...pendingMedia)
        pendingMedia.length = 0
        if (msgOv !== 'drop') {
          blocks.push(...assistant.mediaBlocks)
          if (assistant.texts.length > 0) blocks.push({ type: 'text', text: assistant.texts.join('\n\n') })
        }
        const plannedTools = keptStepTools.map(planTool)
        for (const planned of plannedTools) {
          blocks.push({ type: 'tool-call', id: planned.callId, name: planned.name, arguments: planned.arguments })
        }
        tokens += estimateBlocksTokens(blocks)
        if (!flushDigestHere) pendingRoutine.push(...routineTools)
        lastEmittedIdx = i
        segmentSteps.push({
          leading: takeLeading(),
          assistant: {
            ...(assistant.itemId === undefined ? {} : { itemId: assistant.itemId }),
            blocks,
            source: assistantSourceOf(assistant.source, level, true),
            sourceMessageIds: assistant.id === undefined ? [] : [assistant.id],
          },
          tools: plannedTools,
          goalChangesAfter: [],
        })
      }
      const closingCandidates = segment.assistants
        .slice(lastEmittedIdx + 1)
        .filter(a => (a.itemId !== undefined ? itemOverrides?.[a.itemId] : undefined) !== 'drop')
      const tail = trailingAssistantTail(closingCandidates)
      const hasClosing = pendingReasoning.length > 0 || pendingRoutine.length > 0 || pendingMedia.length > 0 || tail.texts.length > 0
      const needNote = isFinalSegment && !hasClosing
      if (hasClosing || needNote) {
        const blocks: Record<string, unknown>[] = [...pendingReasoning, ...pendingMedia]
        pushDigest(pendingRoutine, blocks)
        const reply = tail.texts.join('\n\n').trim()
        if (reply !== '') blocks.push({ type: 'text', text: reply })
        else if (needNote) {
          blocks.push({
            type: 'text',
            text: hasOverrides && manuallyDroppedOutput
              ? formatOmittedReplyNote(locale)
              : fallbackNoteText(segment.leading, segment.assistants.length > 0, turn.endedReasonLabel, locale),
          })
        }
        tokens += estimateBlocksTokens(blocks)
        const closingItemId = closingCandidates.filter(a => a.itemId !== undefined && tailSet.has(a)).at(-1)?.itemId
        segmentSteps.push({
          leading: takeLeading(),
          assistant: {
            ...(closingItemId === undefined ? {} : { itemId: closingItemId }),
            blocks,
            source: assistantSourceOf(tail.source ?? segment.assistants.at(-1)?.source, level, true),
            sourceMessageIds: tail.sourceMessageIds,
          },
          tools: [],
          goalChangesAfter: [],
        })
      }
    }

    if (segmentSteps.length === 0 && !isFinalSegment) {
      const leading = takeLeading()
      if (leading.length > 0 || segment.trailingGoalChanges.length > 0) {
        steps.push({ leading, tools: [], goalChangesAfter: segment.trailingGoalChanges })
      }
      continue
    }
    if (segmentSteps.length === 0) {
      const leading = takeLeading()
      const blocks: Record<string, unknown>[] = [{
        type: 'text',
        text: hasOverrides && manuallyDroppedOutput
          ? formatOmittedReplyNote(locale)
          : fallbackNoteText(leading, segment.assistants.length > 0, turn.endedReasonLabel, locale),
      }]
      tokens += estimateBlocksTokens(blocks)
      segmentSteps.push({
        leading,
        assistant: { blocks, source: assistantSourceOf(segment.assistants.at(-1)?.source, level, true), sourceMessageIds: [] },
        tools: [],
        goalChangesAfter: [],
      })
    }
    if (segment.trailingGoalChanges.length > 0) {
      const last = segmentSteps[segmentSteps.length - 1]!
      segmentSteps[segmentSteps.length - 1] = { ...last, goalChangesAfter: [...last.goalChangesAfter, ...segment.trailingGoalChanges] }
    }
    steps.push(...segmentSteps)
  }

  return { steps, trailingGoalChanges: turn.trailingGoalChanges, tokens, keptTools, foldedTools, droppedTools, keptProblems }
}

type AnalyzedSession = ReturnType<typeof analyzeEvents>

function buildPreviewFromAnalyzed(
  analyzed: AnalyzedSession,
  options: AnalyzeOptions,
  captureLevel?: DistillLevel,
): { readonly preview: DistillPreviewResponse; readonly capturedPlans?: readonly PlannedTurn[] } {
  const fallbackTitle = options.fallbackTitle?.trim() || options.sessionId
  const firstPrompt = analyzed.turns[0]?.promptExcerpt
  const sourceTitle = analyzed.sourceTitle !== ''
    ? analyzed.sourceTitle
    : singleLineExcerpt(firstPrompt && firstPrompt !== '(attachment)' ? firstPrompt : fallbackTitle, 80)

  const capturedPlans: PlannedTurn[] | undefined = captureLevel === undefined ? undefined : []
  const tierOf = (planned: PlannedTurn, tokens: number): DistillTierPreview => ({
    tokens,
    keptTools: planned.keptTools,
    foldedTools: planned.foldedTools,
    droppedTools: planned.droppedTools,
    keptProblems: planned.keptProblems,
  })
  const turns: DistillTurnPreview[] = analyzed.turns.map(turn => {
    const todos = turn.stateSnapshot.todos
    const planBonus = todos !== undefined && todos.length > 0
      ? estimateTextTokens(todos.map(entry => `${entry.status}: ${entry.content}`).join(' · ')) + 4
      : 0
    const plans = {
      outline: planTurnForTier(turn, 'outline', options.locale),
      summary: planTurnForTier(turn, 'summary', options.locale),
      detailed: planTurnForTier(turn, 'detailed', options.locale),
    }
    if (capturedPlans !== undefined && captureLevel !== undefined) capturedPlans.push(plans[captureLevel])
    // Guarantee deterministic monotonicity even on tiny synthetic turns.
    const detailedTokens = Math.min(turn.sourceTokens, plans.detailed.tokens + planBonus)
    const summaryTokens = Math.min(detailedTokens, plans.summary.tokens + planBonus)
    const outlineTokens = Math.min(summaryTokens, plans.outline.tokens + planBonus)
    return {
      turn: turn.turn,
      promptExcerpt: turn.promptExcerpt,
      endedReason: turn.endedReasonLabel,
      hasFinalReply: turn.hasFinalReply,
      toolCount: turn.toolCount,
      problemToolCount: turn.problemToolCount,
      hasPlan: turn.hasPlan,
      sourceTokens: turn.sourceTokens,
      tiers: {
        outline: tierOf(plans.outline, outlineTokens),
        summary: tierOf(plans.summary, summaryTokens),
        detailed: tierOf(plans.detailed, detailedTokens),
      },
      items: turn.items,
    }
  })

  return {
    preview: {
      sessionId: options.sessionId,
      sourceTitle,
      cwd: options.cwd,
      ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
      ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
      totalTurns: turns.length,
      defaultThroughTurn: analyzed.defaultThroughTurn,
      hasCompaction: analyzed.hasCompaction,
      historyMode: analyzed.historyMode,
      turns,
    },
    ...(capturedPlans === undefined ? {} : { capturedPlans }),
  }
}

function goalChangesOfTurn(turn: SettledTurn): Record<string, unknown>[] {
  const collected: Record<string, unknown>[] = []
  for (const entry of turn.entries) {
    if (entry.kind === 'goal-change') collected.push(entry.data)
  }
  collected.push(...turn.trailingGoalChanges)
  return collected
}

function emptySelectionError(): Error {
  return Object.assign(new Error('No turns or items selected to distill'), { code: 'DISTILL_EMPTY_SELECTION' })
}

function emitDistilledFromAnalyzed(
  analyzed: AnalyzedSession,
  options: BuildDistilledOptions,
  preplanned?: readonly PlannedTurn[],
): BuildDistilledResult {
  if (analyzed.turns.length === 0) throw new Error('Source session has no completed turns to distill')
  const requestedThrough = Math.min(Math.max(1, options.throughTurn), analyzed.turns.length)
  const hasSelection = options.selection !== undefined
  const selectedTurnSet = options.selection?.turns !== undefined ? new Set(options.selection.turns) : undefined
  const itemOverrides = options.selection?.items

  const candidateIndices: number[] = []
  analyzed.turns.forEach((turn, idx) => {
    if (selectedTurnSet !== undefined ? selectedTurnSet.has(turn.turn) : turn.turn <= requestedThrough) {
      candidateIndices.push(idx)
    }
  })

  const surviving: { readonly turn: SettledTurn; readonly turnIndex: number; readonly planned: PlannedTurn }[] = []
  for (const idx of candidateIndices) {
    const turn = analyzed.turns[idx]!
    const planned = !hasSelection && preplanned !== undefined
      ? preplanned[idx]!
      : planTurnForTier(turn, options.level, options.locale, itemOverrides)
    if (!planned.isEmpty) surviving.push({ turn, turnIndex: idx, planned })
  }
  if (surviving.length === 0) throw emptySelectionError()

  const lastSurvivingTurn = surviving.at(-1)!.turn.turn
  const scopeThroughTurn = selectedTurnSet !== undefined
    ? Math.max(requestedThrough, lastSurvivingTurn)
    : requestedThrough
  const survivingByIndex = new Map(surviving.map(item => [item.turnIndex, item]))
  const cutState = surviving.at(-1)!.turn.stateSnapshot
  const latestPlan = cutState.todos

  const tuples: DistilledEventTuple[] = []
  const emit = (type: string, data: Record<string, unknown>, surface?: true): void => {
    tuples.push(surface ? [type, cloneJson(data), { surfaceOp: 'append' }] : [type, cloneJson(data)])
  }

  const usedCallIds = new Set<string>()
  const usedAssistantIds = new Set<string>()
  const assistantIdRemap = new Map<string, string>()

  let sourceTokens = 0
  let distilledTokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0

  for (const data of analyzed.preTurnGoalChanges) emit('goal/change', data)

  let emittedTurnNum = 0
  for (let idx = 0; idx < analyzed.turns.length; idx += 1) {
    const turn = analyzed.turns[idx]!
    if (turn.turn <= scopeThroughTurn) sourceTokens += turn.sourceTokens
    const entry = survivingByIndex.get(idx)
    if (entry === undefined) {
      if (turn.turn <= scopeThroughTurn) droppedTools += turn.toolCount
      if (turn.turn < lastSurvivingTurn) {
        for (const data of goalChangesOfTurn(turn)) emit('goal/change', data)
      }
      continue
    }

    const { planned } = entry
    const turnNum = ++emittedTurnNum
    const isLastTurn = turnNum === surviving.length
    distilledTokens += planned.tokens
    keptTools += planned.keptTools
    foldedTools += planned.foldedTools
    droppedTools += planned.droppedTools
    keptProblems += planned.keptProblems

    emit('turn/start', { turn: turnNum })
    for (let stepIdx = 0; stepIdx < planned.steps.length; stepIdx += 1) {
      const step = planned.steps[stepIdx]!
      const stepNum = stepIdx + 1
      emit('step/start', { turn: turnNum, step: stepNum })

      if (turnNum === 1 && stepNum === 1) {
        // Reserve protectedHead at surface node 0 so future /compact works cleanly.
        emit('system/message', {
          turn: 1,
          step: 1,
          message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
        }, true)
        emit('session/title', { title: options.title, messageSeqs: [], source: { kind: 'user' } })
        for (const type of STATE_EVENT_ORDER) {
          const payload = cutState.events.get(type)
          if (payload !== undefined) emit(type, payload)
        }
      }

      for (const item of step.leading) {
        if (item.kind === 'goal-change') emit('goal/change', item.data)
        else emit('user/message', { id: item.input.itemId ?? randomUUID(), role: 'user', source: item.input.source, content: item.input.content }, true)
      }

      const stepCallIds = new Map<string, string>()
      const resolvedTools = step.tools.map(tool => {
        const callId = allocUniqueId(tool.callId, usedCallIds, tool.itemId ?? `distill-t${turnNum}`)
        if (callId !== tool.callId) stepCallIds.set(tool.callId, callId)
        return { tool, callId }
      })

      if (step.assistant !== undefined) {
        const preferred = step.assistant.sourceMessageIds.at(-1)
        const emittedAssistantId = preferred !== undefined && !usedAssistantIds.has(preferred)
          ? preferred
          : (step.assistant.itemId !== undefined && !usedAssistantIds.has(step.assistant.itemId)
              ? step.assistant.itemId
              : randomUUID())
        usedAssistantIds.add(emittedAssistantId)
        for (const sourceId of step.assistant.sourceMessageIds) assistantIdRemap.set(sourceId, emittedAssistantId)
        const blocks = stepCallIds.size === 0
          ? step.assistant.blocks
          : step.assistant.blocks.map(block => (
            block.type === 'tool-call' && typeof block.id === 'string' && stepCallIds.has(block.id)
              ? { ...block, id: stepCallIds.get(block.id)! }
              : block
          ))
        emit('assistant/message', {
          turn: turnNum,
          step: stepNum,
          stream: [],
          message: { id: emittedAssistantId, role: 'assistant', source: step.assistant.source, content: blocks },
        }, true)
      }

      for (const { tool, callId } of resolvedTools) {
        emit('tool/call', { turn: turnNum, step: stepNum, callId, name: tool.name, arguments: tool.arguments })
        if (tool.ptcDispatches !== undefined) {
          const subRemap = new Map<string, string>()
          for (const sub of tool.ptcDispatches) {
            const subCallId = allocUniqueId(sub.subCallId, usedCallIds, `${callId}:ptc`)
            if (subCallId !== sub.subCallId) subRemap.set(sub.subCallId, subCallId)
            const parentCallId = sub.parentCallId === tool.callId
              ? callId
              : (subRemap.get(sub.parentCallId) ?? sub.parentCallId)
            const base = { rootCallId: callId, parentCallId, subCallId, name: sub.name, arguments: sub.arguments }
            emit('tool/ptc-dispatch-start', base)
            emit('tool/ptc-dispatch', {
              ...base,
              isError: sub.isError,
              content: sub.content,
              ...(sub.meta === undefined ? {} : { meta: sub.meta }),
              ...(sub.error === undefined ? {} : { error: sub.error }),
            })
          }
        }
        emit('tool/result', {
          turn: turnNum,
          step: stepNum,
          ...(tool.meta === undefined ? {} : { meta: tool.meta }),
          ...(tool.error === undefined ? {} : { error: tool.error }),
          message: {
            id: randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            isError: tool.isError,
            content: tool.blocks,
          },
        }, true)
        if (tool.presentedFiles !== undefined) {
          emit('deliverables/presented', { turn: turnNum, callId, files: tool.presentedFiles })
        }
      }
      if (isLastTurn && stepIdx === planned.steps.length - 1 && latestPlan !== undefined && latestPlan.length > 0) {
        emit('todo/write', { todos: latestPlan.map(item => ({ content: item.content, status: item.status })) })
      }
      for (const data of step.goalChangesAfter) emit('goal/change', data)
      emit('step/end', { turn: turnNum, step: stepNum })
    }
    for (const data of planned.trailingGoalChanges) emit('goal/change', data)
    emit('turn/end', { turn: turnNum, reason: turn.endedReason })
    for (const decision of turn.actionCardDecisions) {
      const mappedCardId = typeof decision.cardId === 'string' ? assistantIdRemap.get(decision.cardId) : undefined
      if (mappedCardId !== undefined) emit('action-cards/decision', { ...decision, cardId: mappedCardId })
    }
  }

  return {
    tuples,
    sourceTokens,
    distilledTokens: Math.min(sourceTokens, distilledTokens),
    keptTools,
    foldedTools,
    droppedTools,
    keptProblems,
  }
}

/** Compute per-turn, per-tier previews and monotonic token estimates for the distillation preview stage. */
export function analyzeSessionForDistill(
  events: readonly RawSessionEvent[],
  options: AnalyzeOptions,
): DistillPreviewResponse {
  return buildPreviewFromAnalyzed(analyzeEvents(events, options), options).preview
}

/** Build a strictly V4-valid array of event tuples distilled up through `options.throughTurn` at `options.level`. */
export function buildDistilledSessionEvents(
  events: readonly RawSessionEvent[],
  options: BuildDistilledOptions,
): BuildDistilledResult {
  return emitDistilledFromAnalyzed(analyzeEvents(events, options), options)
}

/** Single-pass preview analysis plus distilled tuple build for `GET /preview`, reusing `analyzeEvents` and `PlannedTurn[]`. */
export function previewAndBuildDistilled(
  events: readonly RawSessionEvent[],
  options: PreviewAndBuildOptions,
): PreviewAndBuildResult {
  const analyzed = analyzeEvents(events, options)
  const previewLevel = options.level ?? 'summary'
  const { preview, capturedPlans } = buildPreviewFromAnalyzed(analyzed, options, previewLevel)
  if (preview.totalTurns === 0 || options.cwd === '') return { preview }
  const previewThroughTurn = Math.min(Math.max(1, options.throughTurn ?? preview.defaultThroughTurn), preview.totalTurns)
  const built = emitDistilledFromAnalyzed(
    analyzed,
    {
      level: previewLevel,
      throughTurn: previewThroughTurn,
      title: preview.sourceTitle,
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.historyMode === undefined ? {} : { historyMode: options.historyMode }),
    },
    capturedPlans,
  )
  return { preview, built, previewLevel, previewThroughTurn }
}
