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
  DistillLevel,
  DistillPreviewResponse,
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
])
const NOTICE_KINDS = new Set([
  'model-selection',
  'plan-mode',
  'timeline-priority',
  'cua-activity',
  'cua-held-inputs',
  'cua-inputs-released',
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
}

interface ExtractedPtcDispatch {
  readonly rootCallId: string
  readonly parentCallId: string
  readonly subCallId: string
  readonly name: string
  readonly arguments: unknown
  readonly isError: boolean
  readonly problem: boolean
  readonly interactive: boolean
  readonly content: readonly Record<string, unknown>[]
  readonly rawMeta?: unknown
  readonly rawError?: Record<string, unknown>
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
  readonly ptcDispatches?: readonly ExtractedPtcDispatch[]
  readonly label: string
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
}

interface PlannedPtcDispatch {
  readonly sourceSubCallId: string
  readonly rootCallId: string
  readonly parentCallId: string
  readonly subCallId: string
  readonly name: string
  readonly arguments: unknown
  readonly isError: boolean
  readonly content: readonly Record<string, unknown>[]
  readonly meta?: unknown
  readonly error?: Record<string, unknown>
}

interface PlannedTool {
  readonly sourceCallId: string
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly meta?: Record<string, unknown>
  readonly error?: Record<string, unknown>
  readonly isError: boolean
  readonly blocks: readonly Record<string, unknown>[]
  readonly presentedFiles?: readonly Record<string, unknown>[]
  readonly ptcDispatches?: readonly PlannedPtcDispatch[]
}

type LeadingItem =
  | { readonly kind: 'goal-change'; readonly data: Record<string, unknown> }
  | { readonly kind: 'input'; readonly input: ExtractedInputMessage }

interface PlannedStep {
  readonly leading: readonly LeadingItem[]
  readonly assistant?: {
    readonly blocks: readonly Record<string, unknown>[]
    readonly source: Record<string, unknown>
    readonly sourceMessageIds: readonly string[]
  }
  readonly tools: readonly PlannedTool[]
  readonly goalChangesAfter: readonly Record<string, unknown>[]
}

interface PlannedTurn {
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

function toolLabelOf(name: string, argsRaw: string): string {
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    if (isRecord(parsed)) {
      if ((name === 'read' || name === 'edit' || name === 'write') && typeof parsed.file_path === 'string') {
        const clean = parsed.file_path.replace(/[\\/]+$/, '')
        const parts = clean.split(/[\\/]/)
        return `${name} ${parts[parts.length - 1] || parsed.file_path}`
      }
      if (name === 'bash') {
        const desc = typeof parsed.description === 'string' && parsed.description.trim() !== ''
          ? parsed.description.trim()
          : typeof parsed.command === 'string'
            ? parsed.command.trim()
            : ''
        if (desc !== '') return `bash ${singleLineExcerpt(desc, 48)}`
      }
      if (name === 'grep' && typeof parsed.pattern === 'string') {
        return `grep ${singleLineExcerpt(parsed.pattern, 40)}`
      }
      if (typeof parsed.title === 'string' && parsed.title.trim() !== '') {
        return singleLineExcerpt(parsed.title, 48)
      }
    }
  } catch {
    // Non-JSON arguments fall back to tool name.
  }
  return name
}

function formatFoldedDigest(tools: readonly ExtractedTool[], locale: string | undefined): string {
  const labels = tools.slice(0, 6).map(tool => tool.label)
  if (isZh(locale)) {
    const extra = tools.length > 6 ? ` 等共 ${tools.length} 项` : ''
    return `[已折叠 ${tools.length} 个常规工具：${labels.join('、')}${extra}]`
  }
  const extra = tools.length > 6 ? ` (+${tools.length - 6} more)` : ''
  return `[Folded ${tools.length} routine tool${tools.length === 1 ? '' : 's'}: ${labels.join(', ')}${extra}]`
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
  if ((name === 'edit' || name === 'write') && Array.isArray(meta.diffs)) {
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
  return isRecord(op)
    && op.op === 'replace'
    && typeof op.startSeq === 'number'
    && typeof op.endSeq === 'number'
}

function isCompactionReplacementEvent(event: RawSessionEvent): boolean {
  return event.type === 'user/message'
    && isReplaceSurfaceOp(event.surfaceOp)
    && isRecord(event.data?.source)
    && event.data.source.kind === 'compact-checkpoint'
}

function detectHasCompaction(events: readonly RawSessionEvent[]): boolean {
  return events.some(isCompactionReplacementEvent)
}

/**
 * Resolve active surface seqs according to `historyMode`:
 * - `transcript` (default): keep all append-origin events and apply only single-node
 *   `tool/result` pruning replacements, ignoring multi-turn compaction replacements so
 *   earlier user prompts and interactions remain intact.
 * - `compacted`: replay all `surfaceOp` replacements so `compact-checkpoint` folds
 *   shadowed pre-compaction turns.
 */
function selectActiveSurfaceSeqs(
  events: readonly RawSessionEvent[],
  historyMode: DistillHistoryMode,
): Set<number> {
  if (historyMode === 'compacted') {
    const surface: number[] = []
    for (const event of events) {
      if (event.surfaceOp === 'append') {
        surface.push(event.seq)
      } else if (isReplaceSurfaceOp(event.surfaceOp)) {
        const start = surface.indexOf(event.surfaceOp.startSeq)
        const end = surface.indexOf(event.surfaceOp.endSeq)
        if (start >= 0 && end >= start) surface.splice(start, end - start + 1, event.seq)
      }
    }
    return new Set(surface)
  }

  const active = new Set<number>()
  for (const event of events) {
    if (event.surfaceOp === 'append') {
      active.add(event.seq)
    } else if (
      event.type === 'tool/result'
      && isReplaceSurfaceOp(event.surfaceOp)
      && event.surfaceOp.startSeq === event.surfaceOp.endSeq
      && active.has(event.surfaceOp.startSeq)
    ) {
      active.delete(event.surfaceOp.startSeq)
      active.add(event.seq)
    }
  }
  return active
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

function preIndexEvents(events: readonly RawSessionEvent[], surfaceSeqs: ReadonlySet<number>) {
  const offloadedImages = new Map<number, Set<number>>()
  const toolCalls = new Map<string, { readonly name: string; readonly arguments: string }>()
  const toolResults = new Map<string, { readonly seq: number; readonly data: Record<string, unknown>; readonly message: Record<string, unknown> }>()
  const deliverables = new Map<string, readonly Record<string, unknown>[]>()
  const ptcStarts = new Map<string, {
    readonly rootCallId: string
    readonly parentCallId: string
    readonly subCallId: string
    readonly name: string
    readonly arguments: unknown
    settled: boolean
  }>()
  const ptcDispatchesByRoot = new Map<string, ExtractedPtcDispatch[]>()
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
      event.type === 'tool/ptc-dispatch-start'
      && nonEmptyString(data.rootCallId)
      && nonEmptyString(data.parentCallId)
      && nonEmptyString(data.subCallId)
      && nonEmptyString(data.name)
    ) {
      if (!ptcStarts.has(data.subCallId)) {
        ptcStarts.set(data.subCallId, {
          rootCallId: data.rootCallId,
          parentCallId: data.parentCallId,
          subCallId: data.subCallId,
          name: data.name,
          arguments: data.arguments === undefined ? {} : data.arguments,
          settled: false,
        })
      }
    } else if (
      event.type === 'tool/ptc-dispatch'
      && nonEmptyString(data.rootCallId)
      && nonEmptyString(data.parentCallId)
      && nonEmptyString(data.subCallId)
      && nonEmptyString(data.name)
    ) {
      const start = ptcStarts.get(data.subCallId)
      if (
        start === undefined
        || start.settled
        || start.rootCallId !== data.rootCallId
        || start.parentCallId !== data.parentCallId
        || start.name !== data.name
      ) continue
      start.settled = true
      const content = Array.isArray(data.content) ? data.content.filter(isRecord) : []
      const isError = data.isError === true
      const rawError = isRecord(data.error) ? data.error : undefined
      const resultText = textOfBlocks(content)
      const exitCode = parseExitCode(resultText)
      const problem = isError || rawError !== undefined || (exitCode !== undefined && exitCode !== 0)
      let list = ptcDispatchesByRoot.get(start.rootCallId)
      if (list === undefined) ptcDispatchesByRoot.set(start.rootCallId, (list = []))
      list.push({
        rootCallId: start.rootCallId,
        parentCallId: start.parentCallId,
        subCallId: start.subCallId,
        name: start.name,
        arguments: start.arguments,
        isError,
        problem,
        interactive: INTERACTIVE_TOOLS.has(start.name),
        content,
        ...('meta' in data && data.meta !== undefined ? { rawMeta: data.meta } : {}),
        ...(rawError === undefined ? {} : { rawError }),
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
    readonly anchorMessageId?: string
    readonly historyMode?: DistillHistoryMode
    readonly locale?: string
  } = {},
) {
  const historyMode: DistillHistoryMode = options.historyMode ?? 'transcript'
  const hasCompaction = detectHasCompaction(events)
  const surfaceSeqs = selectActiveSurfaceSeqs(events, historyMode)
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
    readonly idleCheckpoints: ExtractedInputMessage[]
    readonly shadowedHumanInputs: { readonly id?: string; readonly input: ExtractedInputMessage }[]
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
          idleCheckpoints: pendingIdleCheckpoints.splice(0),
          shadowedHumanInputs: [],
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
        // Preserve chronological goal/change records and idle checkpoints even when a turn is fully shadowed.
        for (const entry of finished.entries) {
          if (entry.kind === 'goal-change') pushOrphanGoal(entry.data)
        }
        if (finished.idleCheckpoints.length > 0) {
          pendingIdleCheckpoints.unshift(...finished.idleCheckpoints)
        }
        continue
      }
      if (historyMode === 'compacted') {
        if (finished.idleCheckpoints.length > 0) {
          finished.entries.unshift(...finished.idleCheckpoints.map(input => ({ kind: 'input' as const, input })))
          finished.inputs.unshift(...finished.idleCheckpoints)
          for (const checkpoint of finished.idleCheckpoints) {
            finished.sourceTokens += estimateBlocksTokens(checkpoint.content)
          }
        }
        if (!finished.inputs.some(input => input.source.kind === 'user') && finished.shadowedHumanInputs.length > 0) {
          // Rescue the turn's opening human prompt when mid-turn auto-compaction shadowed it.
          const opening = finished.shadowedHumanInputs[0]!
          finished.entries.unshift({ kind: 'input', input: opening.input })
          finished.inputs.unshift(opening.input)
          if (opening.id !== undefined) finished.turnMessageIds.unshift(opening.id)
          finished.sourceTokens += estimateBlocksTokens(opening.input.content)
        }
      }
      const humanInput = finished.inputs.find(input => input.source.kind === 'user' && input.text !== '')
      const fallbackInput = finished.inputs.find(input => input.inputClass !== 'ephemeral-env' && input.text !== '')
      const endedReason = isRecord(data.reason) ? data.reason : { kind: 'completed' }
      turns.push({
        turn: turns.length + 1,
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
    if (event.type === 'user/message') {
      if (surfaceSeqs.has(event.seq)) {
        const input = extractInputMessage(event, data, index.offloadedImages)
        if (typeof data.id === 'string') active.turnMessageIds.push(data.id)
        active.inputs.push(input)
        active.entries.push({ kind: 'input', input })
        active.sourceTokens += estimateBlocksTokens(input.content)
      } else if (historyMode === 'compacted' && event.surfaceOp === 'append') {
        const input = extractInputMessage(event, data, index.offloadedImages)
        if (input.source.kind === 'user') {
          active.shadowedHumanInputs.push({
            ...(typeof data.id === 'string' ? { id: data.id } : {}),
            input,
          })
        }
      }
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
          const exitCode = parseExitCode(resultText)
          const isError = res.message.isError === true
          const rawError = isRecord(res.data.error) ? res.data.error : undefined
          const problem = isError || rawError !== undefined || (exitCode !== undefined && exitCode !== 0)
          const interactive = INTERACTIVE_TOOLS.has(call.name)
          const presentedFiles = index.deliverables.get(callId)
          const ptcDispatches = index.ptcDispatchesByRoot.get(callId)
          if (ptcDispatches !== undefined) {
            for (const sub of ptcDispatches) {
              if (!sub.interactive) continue
              const subArgs = typeof sub.arguments === 'string' ? sub.arguments : JSON.stringify(sub.arguments ?? {})
              active.sourceTokens += 8 + estimateTextTokens(sub.name) + estimateTextTokens(subArgs) + estimateBlocksTokens(sub.content)
            }
          }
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
    let checkpointTokens = 0
    for (const checkpoint of pendingIdleCheckpoints) {
      checkpointTokens += estimateBlocksTokens(checkpoint.content)
    }
    turns.push({
      turn: turns.length + 1,
      endedReason: { kind: 'completed' },
      endedReasonLabel: 'completed',
      entries: pendingIdleCheckpoints.map(input => ({ kind: 'input' as const, input })),
      trailingGoalChanges: [],
      actionCardDecisions: [],
      promptExcerpt: singleLineExcerpt(
        pendingIdleCheckpoints[0]!.text || formatCompactionExcerpt(options.locale),
        100,
      ),
      hasFinalReply: false,
      toolCount: 0,
      problemToolCount: 0,
      hasPlan: false,
      turnMessageIds: [],
      stateSnapshot: { events: new Map(sessionState.events), ...(todos === undefined ? {} : { todos }) },
      sourceTokens: Math.max(checkpointTokens, 1),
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

function promotePtcDispatch(sub: ExtractedPtcDispatch): ExtractedTool {
  const args = typeof sub.arguments === 'string' ? sub.arguments : JSON.stringify(sub.arguments ?? {})
  const resultText = textOfBlocks(sub.content)
  return {
    callId: sub.subCallId,
    name: sub.name,
    arguments: args,
    ...(isRecord(sub.rawMeta) ? { rawMeta: sub.rawMeta } : {}),
    ...(sub.rawError === undefined ? {} : { rawError: sub.rawError }),
    isError: sub.isError,
    problem: sub.problem,
    interactive: sub.interactive,
    resultText,
    resultBlocks: sub.content,
    label: toolLabelOf(sub.name, args),
  }
}

function planTurnForTier(turn: SettledTurn, level: DistillLevel, locale: string | undefined): PlannedTurn {
  const keptInputIndices = new Set<number>()
  let firstNonEphemeralInputIndex: number | undefined
  turn.entries.forEach((entry, index) => {
    if (entry.kind !== 'input') return
    if (entry.input.inputClass !== 'ephemeral-env' && firstNonEphemeralInputIndex === undefined) {
      firstNonEphemeralInputIndex = index
    }
    if (keepInputForLevel(entry.input.inputClass, level)) keptInputIndices.add(index)
  })
  if (keptInputIndices.size === 0 && firstNonEphemeralInputIndex !== undefined) {
    keptInputIndices.add(firstNonEphemeralInputIndex)
  }

  interface Segment {
    leading: LeadingItem[]
    assistants: ExtractedAssistant[]
    trailingGoalChanges: Record<string, unknown>[]
  }
  const segments: Segment[] = []
  let current: Segment = { leading: [], assistants: [], trailingGoalChanges: [] }
  let pendingGoals: Record<string, unknown>[] = []
  const flushGoalsTo = (target: 'leading' | 'trailing'): void => {
    if (target === 'leading') current.leading.push(...pendingGoals.map(data => ({ kind: 'goal-change' as const, data })))
    else current.trailingGoalChanges.push(...pendingGoals)
    pendingGoals = []
  }

  turn.entries.forEach((entry, index) => {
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
  if (keptInputIndices.size === 0 && firstNonEphemeralInputIndex === undefined) {
    current.leading.unshift({
      kind: 'input',
      input: { source: { kind: 'user' }, inputClass: 'core', content: [{ type: 'text', text: '(empty prompt)' }], text: '(empty prompt)' },
    })
  }
  if (current.leading.length > 0 || current.assistants.length > 0 || current.trailingGoalChanges.length > 0 || segments.length === 0) {
    segments.push(current)
  }

  const steps: PlannedStep[] = []
  let tokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0
  let nextToolSeq = 1
  let remainingReasoningChars = REASONING_MAX_CHARS

  const planTool = (tool: ExtractedTool): PlannedTool => {
    keptTools += 1
    if (tool.problem) keptProblems += 1
    const maxChars = tool.problem
      ? (level === 'summary' ? PROBLEM_TOOL_MAX_CHARS_SUMMARY : PROBLEM_TOOL_MAX_CHARS_DETAILED)
      : ROUTINE_TOOL_MAX_CHARS
    const callId = `distill-t${turn.turn}-${nextToolSeq++}`
    // Interactive tools (user Q&A / plan review) must never be truncated or JSON-broken.
    const blocks = tool.interactive
      ? tool.resultBlocks
      : buildTrimmedBlocks(tool.resultBlocks, tool.resultText, maxChars, tool.name === 'bash')
    const meta = tool.interactive ? tool.rawMeta : boundToolMeta(tool.name, tool.rawMeta, maxChars)
    const isError = tool.name === 'bash' ? false : tool.isError
    let ptcDispatches: PlannedPtcDispatch[] | undefined
    if (tool.ptcDispatches !== undefined && tool.ptcDispatches.length > 0) {
      const subIdMap = new Map<string, string>()
      ptcDispatches = tool.ptcDispatches.map((sub, idx) => {
        const subCallId = `${callId}:ptc:${idx + 1}`
        subIdMap.set(sub.subCallId, subCallId)
        const parentCallId = sub.parentCallId === tool.callId
          ? callId
          : (subIdMap.get(sub.parentCallId) ?? callId)
        const subMax = sub.problem
          ? (level === 'summary' ? PROBLEM_TOOL_MAX_CHARS_SUMMARY : PROBLEM_TOOL_MAX_CHARS_DETAILED)
          : ROUTINE_TOOL_MAX_CHARS
        const subContent = sub.interactive
          ? sub.content
          : buildTrimmedBlocks(sub.content, textOfBlocks(sub.content), subMax, sub.name === 'bash')
        const subMeta = sub.interactive
          ? sub.rawMeta
          : (isRecord(sub.rawMeta) ? boundToolMeta(sub.name, sub.rawMeta, subMax) : sub.rawMeta)
        return {
          sourceSubCallId: sub.subCallId,
          rootCallId: callId,
          parentCallId,
          subCallId,
          name: sub.name,
          arguments: sub.arguments,
          isError: sub.isError,
          content: subContent,
          ...(subMeta === undefined ? {} : { meta: subMeta }),
          ...(!sub.isError || sub.rawError === undefined ? {} : { error: sub.rawError }),
        }
      })
    }
    tokens += 8 + estimateTextTokens(tool.name) + estimateTextTokens(tool.arguments) + estimateBlocksTokens(blocks)
    return {
      sourceCallId: tool.callId,
      callId,
      name: tool.name,
      arguments: tool.arguments,
      ...(meta === undefined ? {} : { meta }),
      ...(!isError || tool.rawError === undefined ? {} : { error: tool.rawError }),
      isError,
      blocks,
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
        const blocks: Record<string, unknown>[] = []
        const plannedTools: PlannedTool[] = []
        let modified = assistant.hadDroppedToolCalls
        for (const block of assistant.content) {
          if (block.type === 'reasoning') {
            if (typeof block.text === 'string' && block.text.trim() !== '' && remainingReasoningChars >= 40) {
              const trimmed = trimHeadTail(block.text, remainingReasoningChars, false)
              remainingReasoningChars = Math.max(0, remainingReasoningChars - trimmed.text.length)
              if (trimmed.shortened) modified = true
              blocks.push({ type: 'reasoning', text: trimmed.text })
            } else modified = true
          } else if (block.type === 'tool-call') {
            modified = true
            const matched = typeof block.id === 'string' ? toolById.get(block.id) : undefined
            if (matched === undefined) continue
            const planned = planTool(matched)
            plannedTools.push(planned)
            blocks.push({ type: 'tool-call', id: planned.callId, name: planned.name, arguments: planned.arguments })
          } else {
            blocks.push(block)
          }
        }
        if (blocks.length === 0) continue
        tokens += estimateBlocksTokens(blocks)
        segmentSteps.push({
          leading: takeLeading(),
          assistant: {
            blocks,
            source: assistantSourceOf(assistant.source, level, modified),
            sourceMessageIds: assistant.id === undefined ? [] : [assistant.id],
          },
          tools: plannedTools,
          goalChangesAfter: [],
        })
      }
    } else {
      const keepProblems = level === 'summary'
      const pendingRoutine: ExtractedTool[] = []
      const pendingMedia: Record<string, unknown>[] = []
      let lastEmittedIdx = -1
      for (let i = 0; i < segment.assistants.length; i += 1) {
        const assistant = segment.assistants[i]!
        const keptStepTools: ExtractedTool[] = []
        const routineTools: ExtractedTool[] = []
        for (const tool of assistant.tools) {
          if (tool.interactive || (keepProblems && tool.problem)) {
            keptStepTools.push(tool)
          } else {
            const promoted = (tool.ptcDispatches ?? [])
              .filter(sub => sub.interactive)
              .map(promotePtcDispatch)
            if (promoted.length > 0) keptStepTools.push(...promoted)
            if (keepProblems) routineTools.push(tool)
            else droppedTools += 1
          }
        }
        if (keptStepTools.length === 0) {
          if (keepProblems) pendingRoutine.push(...routineTools)
          pendingMedia.push(...assistant.mediaBlocks)
          continue
        }
        const blocks: Record<string, unknown>[] = []
        if (keepProblems) {
          pushDigest(pendingRoutine, blocks)
          pendingRoutine.length = 0
        }
        blocks.push(...pendingMedia, ...assistant.mediaBlocks)
        pendingMedia.length = 0
        if (assistant.texts.length > 0) blocks.push({ type: 'text', text: assistant.texts.join('\n\n') })
        const plannedTools = keptStepTools.map(planTool)
        for (const planned of plannedTools) {
          blocks.push({ type: 'tool-call', id: planned.callId, name: planned.name, arguments: planned.arguments })
        }
        tokens += estimateBlocksTokens(blocks)
        if (keepProblems) pendingRoutine.push(...routineTools)
        lastEmittedIdx = i
        segmentSteps.push({
          leading: takeLeading(),
          assistant: {
            blocks,
            source: assistantSourceOf(assistant.source, level, true),
            sourceMessageIds: assistant.id === undefined ? [] : [assistant.id],
          },
          tools: plannedTools,
          goalChangesAfter: [],
        })
      }
      const tail = trailingAssistantTail(segment.assistants.slice(lastEmittedIdx + 1))
      const hasClosing = pendingRoutine.length > 0 || pendingMedia.length > 0 || tail.texts.length > 0
      const isPureCompactionTurn = segment.assistants.length === 0
        && segment.leading.some(item => item.kind === 'input' && item.input.source.kind === 'compact-checkpoint')
        && segment.leading.every(item => item.kind !== 'input' || item.input.source.kind === 'compact-checkpoint')
      const needNote = isFinalSegment && !hasClosing
      if (hasClosing || needNote) {
        const blocks: Record<string, unknown>[] = [...pendingMedia]
        pushDigest(pendingRoutine, blocks)
        const reply = tail.texts.join('\n\n').trim()
        if (reply !== '') blocks.push({ type: 'text', text: reply })
        else if (needNote) {
          blocks.push({
            type: 'text',
            text: isPureCompactionTurn
              ? formatCompactionCarriedNote(locale)
              : formatNoReplyNote(turn.endedReasonLabel, locale),
          })
        }
        tokens += estimateBlocksTokens(blocks)
        segmentSteps.push({
          leading: takeLeading(),
          assistant: {
            blocks,
            source: assistantSourceOf(tail.source ?? segment.assistants.at(-1)?.source, level, true),
            sourceMessageIds: tail.sourceMessageIds,
          },
          tools: [],
          goalChangesAfter: [],
        })
      }
    }

    if (segmentSteps.length === 0) {
      const leading = takeLeading()
      if (isFinalSegment) {
        const isPureCompactionTurn = segment.assistants.length === 0
          && leading.some(item => item.kind === 'input' && item.input.source.kind === 'compact-checkpoint')
          && leading.every(item => item.kind !== 'input' || item.input.source.kind === 'compact-checkpoint')
        const blocks: Record<string, unknown>[] = [{
          type: 'text',
          text: isPureCompactionTurn
            ? formatCompactionCarriedNote(locale)
            : formatNoReplyNote(turn.endedReasonLabel, locale),
        }]
        tokens += estimateBlocksTokens(blocks)
        steps.push({
          leading,
          assistant: {
            blocks,
            source: assistantSourceOf(segment.assistants.at(-1)?.source, level, true),
            sourceMessageIds: [],
          },
          tools: [],
          goalChangesAfter: segment.trailingGoalChanges,
        })
      } else if (leading.length > 0 || segment.trailingGoalChanges.length > 0) {
        steps.push({ leading, tools: [], goalChangesAfter: segment.trailingGoalChanges })
      }
    } else {
      if (segment.trailingGoalChanges.length > 0) {
        const last = segmentSteps[segmentSteps.length - 1]!
        segmentSteps[segmentSteps.length - 1] = { ...last, goalChangesAfter: [...last.goalChangesAfter, ...segment.trailingGoalChanges] }
      }
      steps.push(...segmentSteps)
    }
  }

  return { steps, trailingGoalChanges: turn.trailingGoalChanges, tokens, keptTools, foldedTools, droppedTools, keptProblems }
}

function buildTierPreviewForTurn(
  turn: SettledTurn,
  level: DistillLevel,
  latestPlan: readonly TodoEntry[] | undefined,
  locale: string | undefined,
): DistillTierPreview {
  const planned = planTurnForTier(turn, level, locale)
  let tokens = planned.tokens
  if (latestPlan !== undefined && latestPlan.length > 0) {
    tokens += estimateTextTokens(latestPlan.map(entry => `${entry.status}: ${entry.content}`).join(' · ')) + 4
  }
  return {
    tokens,
    keptTools: planned.keptTools,
    foldedTools: planned.foldedTools,
    droppedTools: planned.droppedTools,
    keptProblems: planned.keptProblems,
  }
}

/**
 * Compute per-turn, per-tier previews and monotonic token estimates for the
 * distillation preview stage.
 */
export function analyzeSessionForDistill(
  events: readonly RawSessionEvent[],
  options: AnalyzeOptions,
): DistillPreviewResponse {
  const analyzed = analyzeEvents(events, {
    ...(options.anchorMessageId === undefined ? {} : { anchorMessageId: options.anchorMessageId }),
    ...(options.historyMode === undefined ? {} : { historyMode: options.historyMode }),
    ...(options.locale === undefined ? {} : { locale: options.locale }),
  })
  const fallbackTitle = options.fallbackTitle?.trim() || options.sessionId
  const firstPrompt = analyzed.turns[0]?.promptExcerpt
  const sourceTitle = analyzed.sourceTitle !== ''
    ? analyzed.sourceTitle
    : singleLineExcerpt(firstPrompt && firstPrompt !== '(attachment)' ? firstPrompt : fallbackTitle, 80)

  const turns: DistillTurnPreview[] = analyzed.turns.map(turn => {
    const todos = turn.stateSnapshot.todos
    const outline = buildTierPreviewForTurn(turn, 'outline', todos, options.locale)
    const summary = buildTierPreviewForTurn(turn, 'summary', todos, options.locale)
    const detailed = buildTierPreviewForTurn(turn, 'detailed', todos, options.locale)
    // Guarantee deterministic monotonicity even on tiny synthetic turns.
    const detailedTokens = Math.min(turn.sourceTokens, detailed.tokens)
    const summaryTokens = Math.min(detailedTokens, summary.tokens)
    const outlineTokens = Math.min(summaryTokens, outline.tokens)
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
        outline: { ...outline, tokens: outlineTokens },
        summary: { ...summary, tokens: summaryTokens },
        detailed: { ...detailed, tokens: detailedTokens },
      },
    }
  })

  return {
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
  }
}

function remapLateQuestionReply(
  input: ExtractedInputMessage,
  callIdRemap: ReadonlyMap<string, string>,
): { readonly source: Record<string, unknown>; readonly content: readonly Record<string, unknown>[] } {
  if (input.source.kind !== 'user-question-reply' || typeof input.source.callId !== 'string') {
    return { source: input.source, content: input.content }
  }
  const oldCallId = input.source.callId
  const mappedCallId = callIdRemap.get(oldCallId)
  if (mappedCallId === undefined || mappedCallId === oldCallId) {
    return { source: input.source, content: input.content }
  }
  const source = { ...input.source, callId: mappedCallId }
  const content = input.content.map(block => {
    if (block.type !== 'text' || typeof block.text !== 'string') return block
    try {
      const parsed: unknown = JSON.parse(block.text)
      if (isRecord(parsed) && parsed.callId === oldCallId) {
        return { ...block, text: JSON.stringify({ ...parsed, callId: mappedCallId }) }
      }
    } catch {
      // Leave non-JSON reply bodies intact.
    }
    return block
  })
  return { source, content }
}

/**
 * Build a strictly V4-valid array of event tuples representing the source
 * session distilled up through `options.throughTurn` at `options.level`.
 */
export function buildDistilledSessionEvents(
  events: readonly RawSessionEvent[],
  options: BuildDistilledOptions,
): BuildDistilledResult {
  const analyzed = analyzeEvents(events, {
    ...(options.historyMode === undefined ? {} : { historyMode: options.historyMode }),
    ...(options.locale === undefined ? {} : { locale: options.locale }),
  })
  if (analyzed.turns.length === 0) throw new Error('Source session has no completed turns to distill')
  const throughTurn = Math.min(Math.max(1, options.throughTurn), analyzed.turns.length)
  const selected = analyzed.turns.slice(0, throughTurn)
  const cutState = selected.at(-1)!.stateSnapshot
  const latestPlan = cutState.todos

  const tuples: DistilledEventTuple[] = []
  const emit = (type: string, data: Record<string, unknown>, surface?: true): void => {
    tuples.push(surface ? [type, cloneJson(data), { surfaceOp: 'append' }] : [type, cloneJson(data)])
  }

  const callIdRemap = new Map<string, string>()
  const assistantIdRemap = new Map<string, string>()

  let sourceTokens = 0
  let distilledTokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0

  for (const data of analyzed.preTurnGoalChanges) emit('goal/change', data)

  for (let idx = 0; idx < selected.length; idx += 1) {
    const turn = selected[idx]!
    const turnNum = idx + 1
    const isLastTurn = turnNum === selected.length
    const planned = planTurnForTier(turn, options.level, options.locale)
    sourceTokens += turn.sourceTokens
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
        else {
          const remapped = remapLateQuestionReply(item.input, callIdRemap)
          emit('user/message', { id: randomUUID(), role: 'user', source: remapped.source, content: remapped.content }, true)
        }
      }
      if (step.assistant !== undefined) {
        const emittedAssistantId = randomUUID()
        for (const sourceId of step.assistant.sourceMessageIds) {
          assistantIdRemap.set(sourceId, emittedAssistantId)
        }
        emit('assistant/message', {
          turn: turnNum,
          step: stepNum,
          stream: [],
          message: { id: emittedAssistantId, role: 'assistant', source: step.assistant.source, content: step.assistant.blocks },
        }, true)
      }
      for (const tool of step.tools) {
        callIdRemap.set(tool.sourceCallId, tool.callId)
        emit('tool/call', { turn: turnNum, step: stepNum, callId: tool.callId, name: tool.name, arguments: tool.arguments })
        if (tool.ptcDispatches !== undefined) {
          for (const sub of tool.ptcDispatches) {
            callIdRemap.set(sub.sourceSubCallId, sub.subCallId)
            emit('tool/ptc-dispatch-start', {
              rootCallId: sub.rootCallId,
              parentCallId: sub.parentCallId,
              subCallId: sub.subCallId,
              name: sub.name,
              arguments: sub.arguments,
            })
            emit('tool/ptc-dispatch', {
              rootCallId: sub.rootCallId,
              parentCallId: sub.parentCallId,
              subCallId: sub.subCallId,
              name: sub.name,
              arguments: sub.arguments,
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
            source: { kind: 'tool', callId: tool.callId },
            toolCallId: tool.callId,
            isError: tool.isError,
            content: tool.blocks,
          },
        }, true)
        if (tool.presentedFiles !== undefined) {
          emit('deliverables/presented', { turn: turnNum, callId: tool.callId, files: tool.presentedFiles })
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
      if (mappedCardId !== undefined) {
        emit('action-cards/decision', { ...decision, cardId: mappedCardId })
      }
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
