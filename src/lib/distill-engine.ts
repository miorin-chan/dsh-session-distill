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
  DistillLevel,
  DistillPreviewResponse,
  DistillTierPreview,
  DistillTurnPreview,
  DistillTurnPreviewItem,
} from './distill-protocol.js'

export const REASONING_MAX_CHARS = 1_200
export const ROUTINE_TOOL_MAX_CHARS = 2_400
export const PROBLEM_TOOL_MAX_CHARS_SUMMARY = 2_400
export const PROBLEM_TOOL_MAX_CHARS_DETAILED = 6_000
export const READ_META_MAX_LINES = 40
const PREVIEW_TEXT_MAX_CHARS = 280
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
  readonly agentPresetSelected?: { readonly agentPreset: string }
  readonly modelSelection?: Record<string, unknown>
  readonly workspaceRoot?: { readonly cwd: string; readonly host?: Record<string, unknown> }
  readonly planMode?: { readonly active: boolean }
  readonly permissionPreset?: { readonly preset: string }
  readonly sandboxMode?: { readonly mode: string }
  readonly approvalPolicy?: { readonly policy: string }
  readonly todos?: readonly TodoEntry[]
}

interface ExtractedInputMessage {
  readonly seq: number
  readonly id?: string
  readonly source: Record<string, unknown>
  readonly inputClass: InputClass
  readonly content: readonly Record<string, unknown>[]
  readonly text: string
}

interface ExtractedTool {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly rawMeta?: Record<string, unknown>
  readonly rawError?: Record<string, unknown>
  readonly isError: boolean
  readonly exitCode?: number
  readonly problem: boolean
  readonly resultText: string
  readonly resultBlocks: readonly Record<string, unknown>[]
  readonly presentedFiles?: readonly Record<string, unknown>[]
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
  readonly sourceTurn: number
  readonly endedReason: Record<string, unknown>
  readonly endedReasonLabel: string
  readonly entries: readonly TurnEntry[]
  readonly trailingGoalChanges: readonly Record<string, unknown>[]
  readonly promptExcerpt: string
  readonly hasFinalReply: boolean
  readonly toolCount: number
  readonly problemToolCount: number
  readonly hasPlan: boolean
  readonly turnMessageIds: readonly string[]
  readonly stateSnapshot: SessionStateSnapshot
  readonly sourceTokens: number
}

interface AnalyzedSession {
  readonly sourceTitle: string
  readonly preTurnGoalChanges: readonly Record<string, unknown>[]
  readonly turns: readonly SettledTurn[]
  readonly defaultThroughTurn: number
}

interface PlannedTool {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly meta?: Record<string, unknown>
  readonly error?: Record<string, unknown>
  readonly isError: boolean
  readonly blocks: readonly Record<string, unknown>[]
  readonly presentedFiles?: readonly Record<string, unknown>[]
}

type LeadingItem =
  | { readonly kind: 'goal-change'; readonly data: Record<string, unknown> }
  | { readonly kind: 'input'; readonly input: ExtractedInputMessage }

interface PlannedStep {
  readonly leading: readonly LeadingItem[]
  readonly assistant?: {
    readonly blocks: readonly Record<string, unknown>[]
    readonly source: Record<string, unknown>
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
  readonly items: readonly DistillTurnPreviewItem[]
}

export interface AnalyzeOptions {
  readonly sessionId: string
  readonly cwd: string
  readonly workspaceId?: string
  readonly agentPreset?: string
  readonly fallbackTitle?: string
  readonly anchorMessageId?: string
  readonly locale?: string
}

export interface BuildDistilledOptions {
  readonly level: DistillLevel
  readonly throughTurn: number
  readonly title: string
  readonly locale?: string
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isZh(locale: string | undefined): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh')
}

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
    ) {
      cjk += 1
    } else {
      other += 1
    }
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
  if (body.length <= budget) {
    return { text: `${body}${exitSuffix}`, shortened: false }
  }
  const marker = `\n... [truncated ${body.length - budget} chars] ...\n`
  const inner = Math.max(20, budget - marker.length)
  const headLen = Math.ceil(inner * 0.65)
  const tailLen = Math.max(0, inner - headLen)
  const trimmed = `${body.slice(0, headLen)}${marker}${tailLen > 0 ? body.slice(body.length - tailLen) : ''}`
  return { text: `${trimmed}${exitSuffix}`, shortened: true }
}

function singleLineExcerpt(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`
}

function textOfBlocks(blocks: readonly Record<string, unknown>[]): string {
  return blocks
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('\n')
    .trim()
}

function basenameLike(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, '')
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

function toolLabelOf(name: string, argsRaw: string): string {
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    if (isRecord(parsed)) {
      if ((name === 'read' || name === 'edit' || name === 'write') && typeof parsed.file_path === 'string') {
        return `${name} ${basenameLike(parsed.file_path)}`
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
  const extra = tools.length > 6 ? (isZh(locale) ? ` 等共 ${tools.length} 项` : ` (+${tools.length - 6} more)`) : ''
  if (isZh(locale)) {
    return `[已折叠 ${tools.length} 个常规工具：${labels.join('、')}${extra}]`
  }
  return `[Folded ${tools.length} routine tool${tools.length === 1 ? '' : 's'}: ${labels.join(', ')}${extra}]`
}

function formatNoReplyNote(reasonLabel: string, locale: string | undefined): string {
  return isZh(locale)
    ? `[本轮无最终文本回复 · 结束原因：${reasonLabel}]`
    : `[No final text reply · Ended: ${reasonLabel}]`
}

function endedReasonLabelOf(reason: Record<string, unknown>): string {
  return typeof reason.kind === 'string' ? reason.kind : 'completed'
}

/** Preserve `source` verbatim except lifting retired V3 `{ kind: 'plugin', plugin }` wrappers. */
function normalizeInputSource(source: Record<string, unknown>): Record<string, unknown> {
  const cloned = cloneJson(source)
  if (cloned.kind === 'plugin' && typeof cloned.plugin === 'string' && cloned.plugin !== '') {
    const plugin = cloned.plugin
    delete cloned.plugin
    cloned.kind = `plugin:${plugin}`
  }
  return cloned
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
  if (source === undefined || source.kind !== 'model' || typeof source.provider !== 'string' || typeof source.model !== 'string') {
    return { kind: 'model', provider: 'distill', model: level }
  }
  const copy = cloneJson(source)
  if (stripReplayState) delete copy.replayState
  return copy
}

function boundToolMeta(
  name: string,
  meta: Record<string, unknown> | undefined,
  maxChars: number,
): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined
  const next = cloneJson(meta)
  if (name === 'read' && Array.isArray(next.lines) && next.lines.length > READ_META_MAX_LINES) {
    next.lines = next.lines.slice(0, READ_META_MAX_LINES)
  }
  if ((name === 'edit' || name === 'write') && Array.isArray(next.diffs)) {
    next.diffs = next.diffs.map(item => {
      if (!isRecord(item)) return item
      const oldText = typeof item.oldText === 'string'
        ? trimHeadTail(item.oldText, maxChars, false).text
        : item.oldText
      const newText = typeof item.newText === 'string'
        ? trimHeadTail(item.newText, maxChars, false).text
        : item.newText
      return { ...item, oldText, newText }
    })
  }
  return next
}

/** Replay `surfaceOp` markers over raw events and return the active surface seq set. */
function foldSurfaceSeqs(events: readonly RawSessionEvent[]): Set<number> {
  const surface: number[] = []
  for (const event of events) {
    if (event.surfaceOp === 'append') {
      surface.push(event.seq)
      continue
    }
    if (isRecord(event.surfaceOp) && event.surfaceOp.op === 'replace') {
      const start = surface.indexOf(event.surfaceOp.startSeq as number)
      const end = surface.indexOf(event.surfaceOp.endSeq as number)
      if (start >= 0 && end >= start) {
        surface.splice(start, end - start + 1, event.seq)
      }
    }
  }
  return new Set(surface)
}

function collectOffloadedImages(
  events: readonly RawSessionEvent[],
  surfaceSeqs: ReadonlySet<number>,
): Map<number, Set<number>> {
  const offloaded = new Map<number, Set<number>>()
  for (const event of events) {
    if (event.type !== 'image/offload' || !isRecord(event.data) || !Array.isArray(event.data.targets)) continue
    for (const target of event.data.targets) {
      if (
        !isRecord(target)
        || typeof target.seq !== 'number'
        || !surfaceSeqs.has(target.seq)
        || !Array.isArray(target.imageIndexes)
      ) {
        continue
      }
      let indexes = offloaded.get(target.seq)
      if (indexes === undefined) {
        indexes = new Set<number>()
        offloaded.set(target.seq, indexes)
      }
      for (const index of target.imageIndexes) {
        if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) {
          indexes.add(index)
        }
      }
    }
  }
  return offloaded
}

function applyOffloadedImages(
  blocks: readonly Record<string, unknown>[],
  indexes: ReadonlySet<number> | undefined,
): Record<string, unknown>[] {
  if (indexes === undefined || indexes.size === 0) return blocks.map(cloneJson)
  let imageIndex = 0
  return blocks.map(block => {
    const copy = cloneJson(block)
    if (copy.type === 'image') {
      if (indexes.has(imageIndex)) copy.offloaded = true
      imageIndex += 1
    }
    return copy
  })
}

interface MutableSessionState {
  agentPresetSelected?: { readonly agentPreset: string }
  modelSelection?: Record<string, unknown>
  workspaceRoot?: { readonly cwd: string; readonly host?: Record<string, unknown> }
  hasExplicitWorkspaceRoot: boolean
  planMode?: { readonly active: boolean }
  permissionPreset?: { readonly preset: string }
  sandboxMode?: { readonly mode: string }
  approvalPolicy?: { readonly policy: string }
  todos?: readonly TodoEntry[]
}

function snapshotSessionState(state: MutableSessionState): SessionStateSnapshot {
  return {
    ...(state.agentPresetSelected === undefined ? {} : { agentPresetSelected: cloneJson(state.agentPresetSelected) }),
    ...(state.modelSelection === undefined ? {} : { modelSelection: cloneJson(state.modelSelection) }),
    ...(state.workspaceRoot === undefined ? {} : { workspaceRoot: cloneJson(state.workspaceRoot) }),
    ...(state.planMode === undefined ? {} : { planMode: cloneJson(state.planMode) }),
    ...(state.permissionPreset === undefined ? {} : { permissionPreset: cloneJson(state.permissionPreset) }),
    ...(state.sandboxMode === undefined ? {} : { sandboxMode: cloneJson(state.sandboxMode) }),
    ...(state.approvalPolicy === undefined ? {} : { approvalPolicy: cloneJson(state.approvalPolicy) }),
    ...(state.todos === undefined ? {} : { todos: state.todos.map(item => ({ ...item })) }),
  }
}

function trailingAssistantTail(assistants: readonly ExtractedAssistant[]): {
  readonly startIndex: number
  readonly texts: string[]
  readonly source?: Record<string, unknown>
} {
  const texts: string[] = []
  let startIndex = assistants.length
  for (let i = assistants.length - 1; i >= 0; i -= 1) {
    const entry = assistants[i]!
    if (entry.hadToolCalls && texts.length > 0) break
    if (entry.texts.length > 0) {
      texts.unshift(...entry.texts)
      startIndex = i
    }
    if (entry.hadToolCalls) break
  }
  const last = assistants.at(-1)
  return {
    startIndex,
    texts,
    ...(last?.source === undefined ? {} : { source: last.source }),
  }
}

function analyzeEvents(events: readonly RawSessionEvent[], anchorMessageId?: string): AnalyzedSession {
  const surfaceSeqs = foldSurfaceSeqs(events)
  const offloadedImages = collectOffloadedImages(events, surfaceSeqs)
  let sourceTitle = ''
  const preTurnGoalChanges: Record<string, unknown>[] = []
  const sessionState: MutableSessionState = { hasExplicitWorkspaceRoot: false }

  interface WorkingAssistant {
    readonly id?: string
    readonly source?: Record<string, unknown>
    readonly content: Record<string, unknown>[]
    readonly advertisedCallIds: string[]
    readonly texts: string[]
    readonly mediaBlocks: Record<string, unknown>[]
    readonly hadToolCalls: boolean
  }

  type WorkingEntry =
    | { readonly kind: 'goal-change'; readonly data: Record<string, unknown> }
    | { readonly kind: 'input'; readonly input: ExtractedInputMessage }
    | { readonly kind: 'assistant'; readonly assistant: WorkingAssistant }

  interface WorkingTurn {
    sourceTurn: number
    entries: WorkingEntry[]
    trailingGoalChanges: Record<string, unknown>[]
    turnMessageIds: string[]
    toolCallsById: Map<string, { readonly callId: string; readonly name: string; readonly arguments: string }>
    toolResultsById: Map<string, { readonly event: RawSessionEvent; readonly message: Record<string, unknown> }>
    deliverablesByCallId: Map<string, readonly Record<string, unknown>[]>
    hasPlanWrite: boolean
    endedReason?: Record<string, unknown>
    sourceTokens: number
  }

  const turns: (SettledTurn & { trailingGoalChanges: Record<string, unknown>[] })[] = []
  let active: WorkingTurn | undefined
  const callIdToTurn = new Map<string, WorkingTurn>()

  const appendOrphanGoalChange = (data: Record<string, unknown>): void => {
    const target = turns.at(-1)?.trailingGoalChanges ?? preTurnGoalChanges
    target.push(data)
  }

  const pushGoalChange = (data: Record<string, unknown>): void => {
    const cloned = cloneJson(data)
    if (active !== undefined) active.entries.push({ kind: 'goal-change', data: cloned })
    else appendOrphanGoalChange(cloned)
  }

  const getOrCreateTurn = (turnNum: number): WorkingTurn => {
    if (active !== undefined && active.sourceTurn === turnNum) return active
    active = {
      sourceTurn: turnNum,
      entries: [],
      trailingGoalChanges: [],
      turnMessageIds: [],
      toolCallsById: new Map(),
      toolResultsById: new Map(),
      deliverablesByCallId: new Map(),
      hasPlanWrite: false,
      sourceTokens: 0,
    }
    return active
  }

  const finalizeTurn = (working: WorkingTurn): void => {
    const entries: TurnEntry[] = []
    let hasInput = false
    let hasAssistant = false
    let toolCount = 0
    let problemToolCount = 0
    const inputs: ExtractedInputMessage[] = []
    const assistants: ExtractedAssistant[] = []

    for (const entry of working.entries) {
      if (entry.kind === 'goal-change') {
        entries.push(entry)
        continue
      }
      if (entry.kind === 'input') {
        hasInput = true
        inputs.push(entry.input)
        entries.push(entry)
        continue
      }
      const raw = entry.assistant
      const tools: ExtractedTool[] = []
      let hadDroppedToolCalls = false
      for (const callId of raw.advertisedCallIds) {
        const call = working.toolCallsById.get(callId)
        const resultEntry = working.toolResultsById.get(callId)
        if (call === undefined || resultEntry === undefined) {
          hadDroppedToolCalls = true
          continue
        }
        const resultData = isRecord(resultEntry.event.data) ? resultEntry.event.data : {}
        const rawBlocks = Array.isArray(resultEntry.message.content)
          ? resultEntry.message.content.filter(isRecord)
          : []
        const resultBlocks = applyOffloadedImages(rawBlocks, offloadedImages.get(resultEntry.event.seq))
        const resultText = textOfBlocks(resultBlocks)
        const exitCode = parseExitCode(resultText)
        const isError = resultEntry.message.isError === true
        const rawError = isRecord(resultData.error) ? cloneJson(resultData.error) : undefined
        const problem = isError || rawError !== undefined || (exitCode !== undefined && exitCode !== 0)
        const presentedFiles = working.deliverablesByCallId.get(callId)
        toolCount += 1
        if (problem) problemToolCount += 1
        tools.push({
          callId,
          name: call.name,
          arguments: call.arguments,
          ...(isRecord(resultData.meta) ? { rawMeta: cloneJson(resultData.meta) } : {}),
          ...(rawError === undefined ? {} : { rawError }),
          isError,
          ...(exitCode === undefined ? {} : { exitCode }),
          problem,
          resultText,
          resultBlocks,
          ...(presentedFiles === undefined ? {} : { presentedFiles }),
          label: toolLabelOf(call.name, call.arguments),
        })
      }
      const assistant: ExtractedAssistant = {
        ...(raw.id === undefined ? {} : { id: raw.id }),
        ...(raw.source === undefined ? {} : { source: raw.source }),
        content: raw.content,
        texts: raw.texts,
        mediaBlocks: raw.mediaBlocks,
        hadToolCalls: raw.hadToolCalls,
        hadDroppedToolCalls,
        tools,
      }
      hasAssistant = true
      assistants.push(assistant)
      entries.push({ kind: 'assistant', assistant })
    }

    if (!hasInput && !hasAssistant) {
      // Preserve chronological goal/change records even when a turn is fully shadowed.
      for (const entry of working.entries) {
        if (entry.kind === 'goal-change') appendOrphanGoalChange(entry.data)
      }
      return
    }

    const humanInput = inputs.find(input => input.source.kind === 'user' && input.text !== '')
    const fallbackInput = inputs.find(input => input.inputClass !== 'ephemeral-env' && input.text !== '')
    const endedReason = working.endedReason ?? { kind: 'completed' }
    const hasFinalReply = trailingAssistantTail(assistants).texts.length > 0

    turns.push({
      turn: turns.length + 1,
      sourceTurn: working.sourceTurn,
      endedReason,
      endedReasonLabel: endedReasonLabelOf(endedReason),
      entries,
      trailingGoalChanges: working.trailingGoalChanges,
      promptExcerpt: singleLineExcerpt(humanInput?.text || fallbackInput?.text || '(attachment)', 100),
      hasFinalReply,
      toolCount,
      problemToolCount,
      hasPlan: working.hasPlanWrite,
      turnMessageIds: working.turnMessageIds,
      stateSnapshot: snapshotSessionState(sessionState),
      sourceTokens: Math.max(working.sourceTokens, 1),
    })
  }

  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {}
    if (event.type === 'session/title' && typeof data.title === 'string' && data.title.trim() !== '') {
      sourceTitle = data.title.trim()
      continue
    }
    if (event.type === 'agent-preset/selected' && typeof data.agentPreset === 'string' && data.agentPreset !== '') {
      sessionState.agentPresetSelected = { agentPreset: data.agentPreset }
      continue
    }
    if (event.type === 'model/selection') {
      sessionState.modelSelection = cloneJson(data)
      continue
    }
    if (event.type === 'workspace-root/change' && typeof data.cwd === 'string' && data.cwd !== '') {
      sessionState.workspaceRoot = {
        cwd: data.cwd,
        ...(isRecord(data.host) ? { host: cloneJson(data.host) } : {}),
      }
      sessionState.hasExplicitWorkspaceRoot = true
      continue
    }
    if (event.type === 'working-directory/change' && !sessionState.hasExplicitWorkspaceRoot && typeof data.cwd === 'string' && data.cwd !== '') {
      sessionState.workspaceRoot = { cwd: data.cwd }
      continue
    }
    if (event.type === 'plan/mode' && typeof data.active === 'boolean') {
      sessionState.planMode = { active: data.active }
      continue
    }
    if (event.type === 'permission/preset' && typeof data.preset === 'string' && data.preset !== '') {
      sessionState.permissionPreset = { preset: data.preset }
      continue
    }
    if (event.type === 'sandbox/mode' && typeof data.mode === 'string' && data.mode !== '') {
      sessionState.sandboxMode = { mode: data.mode }
      continue
    }
    if (event.type === 'approval/policy' && typeof data.policy === 'string' && data.policy !== '') {
      sessionState.approvalPolicy = { policy: data.policy }
      continue
    }
    if (event.type === 'todo/write' && Array.isArray(data.todos)) {
      const normalized = data.todos
        .filter(isRecord)
        .filter(item => typeof item.content === 'string' && item.content.trim() !== '')
        .map(item => ({ content: item.content as string, status: normalizeTodoStatus(item.status) }))
      sessionState.todos = normalized
      if (active !== undefined && normalized.length > 0) active.hasPlanWrite = true
      continue
    }
    if (event.type === 'goal/change') {
      pushGoalChange(data)
      continue
    }
    if (event.type === 'turn/start') {
      const turnNum = typeof data.turn === 'number' ? data.turn : turns.length + 1
      active = getOrCreateTurn(turnNum)
      continue
    }
    if (event.type === 'turn/end') {
      if (active !== undefined) {
        active.endedReason = isRecord(data.reason) ? cloneJson(data.reason) : { kind: 'completed' }
        const finished = active
        active = undefined
        finalizeTurn(finished)
      }
      continue
    }
    if (active === undefined) continue

    if (event.type === 'tool/call' && typeof data.callId === 'string') {
      active.toolCallsById.set(data.callId, {
        callId: data.callId,
        name: typeof data.name === 'string' ? data.name : 'tool',
        arguments: typeof data.arguments === 'string' ? data.arguments : '{}',
      })
      callIdToTurn.set(data.callId, active)
      continue
    }
    if (event.type === 'deliverables/presented' && typeof data.callId === 'string' && Array.isArray(data.files)) {
      const owner = callIdToTurn.get(data.callId) ?? active
      owner.deliverablesByCallId.set(data.callId, data.files.filter(isRecord).map(cloneJson))
      continue
    }
    if (event.type === 'user/message') {
      if (!surfaceSeqs.has(event.seq)) continue
      const rawContent = Array.isArray(data.content) ? data.content.filter(isRecord) : []
      const content = applyOffloadedImages(rawContent, offloadedImages.get(event.seq))
      const rawSource = isRecord(data.source) ? data.source : { kind: 'user' }
      const source = normalizeInputSource(rawSource)
      const id = typeof data.id === 'string' ? data.id : undefined
      if (id !== undefined) active.turnMessageIds.push(id)
      active.entries.push({
        kind: 'input',
        input: {
          seq: event.seq,
          ...(id === undefined ? {} : { id }),
          source,
          inputClass: classifyInputSource(source, content),
          content,
          text: textOfBlocks(content),
        },
      })
      active.sourceTokens += estimateBlocksTokens(content)
      continue
    }
    if (event.type === 'assistant/message') {
      if (!surfaceSeqs.has(event.seq)) continue
      const message = isRecord(data.message) ? data.message : undefined
      if (message === undefined) continue
      const content = Array.isArray(message.content) ? message.content.filter(isRecord).map(cloneJson) : []
      active.sourceTokens += estimateBlocksTokens(content)
      const id = typeof message.id === 'string' ? message.id : undefined
      if (id !== undefined) active.turnMessageIds.push(id)
      const advertisedCallIds: string[] = []
      const texts: string[] = []
      const mediaBlocks: Record<string, unknown>[] = []
      let hadToolCalls = false
      for (const block of content) {
        if (block.type === 'tool-call') {
          hadToolCalls = true
          if (typeof block.id === 'string') advertisedCallIds.push(block.id)
        } else if (block.type === 'text') {
          if (typeof block.text === 'string' && block.text.trim() !== '') texts.push(block.text)
        } else if (block.type !== 'reasoning') {
          mediaBlocks.push(cloneJson(block))
        }
      }
      active.entries.push({
        kind: 'assistant',
        assistant: {
          ...(id === undefined ? {} : { id }),
          ...(isRecord(message.source) ? { source: cloneJson(message.source) } : {}),
          content,
          advertisedCallIds,
          texts,
          mediaBlocks,
          hadToolCalls,
        },
      })
      continue
    }
    if (event.type === 'tool/result') {
      if (!surfaceSeqs.has(event.seq)) continue
      const message = isRecord(data.message) ? data.message : undefined
      const callId = typeof message?.toolCallId === 'string'
        ? message.toolCallId
        : isRecord(message?.source) && typeof message.source.callId === 'string'
          ? message.source.callId
          : undefined
      if (message === undefined || callId === undefined) continue
      const owner = callIdToTurn.get(callId) ?? active
      owner.toolResultsById.set(callId, { event, message })
      const rawContent = Array.isArray(message.content) ? message.content.filter(isRecord) : []
      const content = applyOffloadedImages(rawContent, offloadedImages.get(event.seq))
      owner.sourceTokens += estimateBlocksTokens(content)
    }
  }

  let defaultThroughTurn = turns.length
  if (anchorMessageId !== undefined && anchorMessageId !== '') {
    const matched = turns.find(turn => turn.turnMessageIds.includes(anchorMessageId))
    if (matched !== undefined) defaultThroughTurn = matched.turn
  }

  return { sourceTitle, preTurnGoalChanges, turns, defaultThroughTurn }
}

function buildTrimmedToolResultBlocks(
  tool: ExtractedTool,
  maxChars: number,
): { readonly blocks: Record<string, unknown>[]; readonly shortened: boolean; readonly textExcerpt: string } {
  const hasText = tool.resultBlocks.some(block => block.type === 'text' && typeof block.text === 'string')
  if (!hasText) {
    const blocks = tool.resultBlocks.map(cloneJson)
    return { blocks, shortened: false, textExcerpt: blocks.length > 0 ? '[media]' : '' }
  }
  const trimmed = trimHeadTail(tool.resultText, maxChars, tool.name === 'bash')
  const blocks: Record<string, unknown>[] = []
  let emittedText = false
  for (const block of tool.resultBlocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      if (!emittedText) {
        blocks.push({ type: 'text', text: trimmed.text })
        emittedText = true
      }
    } else {
      blocks.push(cloneJson(block))
    }
  }
  return {
    blocks,
    shortened: trimmed.shortened,
    textExcerpt: singleLineExcerpt(trimmed.text, PREVIEW_TEXT_MAX_CHARS),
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
    if (keepInputForLevel(entry.input.inputClass, level)) {
      keptInputIndices.add(index)
    }
  })
  if (keptInputIndices.size === 0 && firstNonEphemeralInputIndex !== undefined) {
    keptInputIndices.add(firstNonEphemeralInputIndex)
  }
  const synthesizeEmptyPrompt = keptInputIndices.size === 0 && firstNonEphemeralInputIndex === undefined

  interface Segment {
    leading: LeadingItem[]
    assistants: ExtractedAssistant[]
    trailingGoalChanges: Record<string, unknown>[]
  }

  const segments: Segment[] = []
  let current: Segment = { leading: [], assistants: [], trailingGoalChanges: [] }
  let pendingGoalChanges: Record<string, unknown>[] = []

  turn.entries.forEach((entry, index) => {
    if (entry.kind === 'goal-change') {
      pendingGoalChanges.push(entry.data)
      return
    }
    if (entry.kind === 'input') {
      if (!keptInputIndices.has(index)) return
      if (current.assistants.length > 0) {
        current.trailingGoalChanges.push(...pendingGoalChanges)
        pendingGoalChanges = []
        segments.push(current)
        current = { leading: [], assistants: [], trailingGoalChanges: [] }
      }
      for (const data of pendingGoalChanges) current.leading.push({ kind: 'goal-change', data })
      pendingGoalChanges = []
      current.leading.push({ kind: 'input', input: entry.input })
      return
    }
    if (pendingGoalChanges.length > 0) {
      if (current.assistants.length === 0) {
        for (const data of pendingGoalChanges) current.leading.push({ kind: 'goal-change', data })
      } else {
        current.trailingGoalChanges.push(...pendingGoalChanges)
      }
      pendingGoalChanges = []
    }
    current.assistants.push(entry.assistant)
  })
  if (pendingGoalChanges.length > 0) {
    current.trailingGoalChanges.push(...pendingGoalChanges)
  }
  if (synthesizeEmptyPrompt) {
    current.leading.unshift({
      kind: 'input',
      input: {
        seq: -1,
        source: { kind: 'user' },
        inputClass: 'core',
        content: [{ type: 'text', text: '(empty prompt)' }],
        text: '(empty prompt)',
      },
    })
  }
  if (current.leading.length > 0 || current.assistants.length > 0 || current.trailingGoalChanges.length > 0 || segments.length === 0) {
    segments.push(current)
  }

  const steps: PlannedStep[] = []
  const items: DistillTurnPreviewItem[] = []
  let tokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0
  let nextToolSeq = 1
  let remainingReasoningChars = REASONING_MAX_CHARS

  const recordLeading = (leading: readonly LeadingItem[]): void => {
    for (const item of leading) {
      if (item.kind !== 'input') continue
      tokens += estimateBlocksTokens(item.input.content)
      const isHuman = item.input.source.kind === 'user'
      items.push({
        role: isHuman ? 'user' : 'context',
        label: isHuman ? 'user' : String(item.input.source.kind ?? 'context'),
        text: singleLineExcerpt(item.input.text || '(attachment)', PREVIEW_TEXT_MAX_CHARS),
      })
    }
  }

  const planTool = (tool: ExtractedTool): PlannedTool => {
    keptTools += 1
    if (tool.problem) keptProblems += 1
    const maxChars = tool.problem
      ? (level === 'summary' ? PROBLEM_TOOL_MAX_CHARS_SUMMARY : PROBLEM_TOOL_MAX_CHARS_DETAILED)
      : ROUTINE_TOOL_MAX_CHARS
    const callId = `distill-t${turn.turn}-${nextToolSeq++}`
    const trimmed = buildTrimmedToolResultBlocks(tool, maxChars)
    const meta = boundToolMeta(tool.name, tool.rawMeta, maxChars)
    const isError = tool.name === 'bash' ? false : tool.isError
    tokens += 8 + estimateTextTokens(tool.name) + estimateTextTokens(tool.arguments) + estimateBlocksTokens(trimmed.blocks)
    items.push({
      role: tool.problem ? 'problem' : 'tool',
      label: tool.label,
      text: trimmed.textExcerpt,
      ...(trimmed.shortened ? { shortened: true } : {}),
      ...(tool.exitCode === undefined ? {} : { exitCode: tool.exitCode }),
    })
    return {
      callId,
      name: tool.name,
      arguments: tool.arguments,
      ...(meta === undefined ? {} : { meta }),
      ...(!isError || tool.rawError === undefined ? {} : { error: cloneJson(tool.rawError) }),
      isError,
      blocks: trimmed.blocks,
      ...(tool.presentedFiles === undefined ? {} : { presentedFiles: tool.presentedFiles }),
    }
  }

  const pushDigest = (routineTools: readonly ExtractedTool[], blocks: Record<string, unknown>[]): void => {
    if (routineTools.length === 0) return
    foldedTools += routineTools.length
    const digest = formatFoldedDigest(routineTools, locale)
    tokens += estimateTextTokens(digest) + 2
    blocks.push({ type: 'text', text: digest })
    items.push({ role: 'digest', label: `×${routineTools.length}`, text: digest })
  }

  const pushReplyItem = (texts: readonly string[], hasMedia: boolean): void => {
    const joined = texts.join('\n\n').trim()
    if (joined !== '') {
      items.push({ role: 'reply', label: 'assistant', text: singleLineExcerpt(joined, PREVIEW_TEXT_MAX_CHARS) })
    } else if (hasMedia) {
      items.push({ role: 'reply', label: 'assistant', text: '[media]' })
    }
  }

  const appendReplyOrNote = (
    blocks: Record<string, unknown>[],
    texts: readonly string[],
    hasMedia: boolean,
    emitNoReplyNote: boolean,
  ): void => {
    const joined = texts.join('\n\n').trim()
    if (joined !== '') {
      blocks.push({ type: 'text', text: joined })
      items.push({ role: 'reply', label: 'assistant', text: singleLineExcerpt(joined, PREVIEW_TEXT_MAX_CHARS) })
    } else if (emitNoReplyNote) {
      const note = formatNoReplyNote(turn.endedReasonLabel, locale)
      blocks.push({ type: 'text', text: note })
      items.push({ role: 'reply', label: 'assistant', text: note })
    } else if (hasMedia) {
      items.push({ role: 'reply', label: 'assistant', text: '[media]' })
    }
  }

  const pushFallbackOrLeading = (
    target: PlannedStep[],
    leading: readonly LeadingItem[],
    goalChangesAfter: readonly Record<string, unknown>[],
    source: Record<string, unknown> | undefined,
    isFinalSegment: boolean,
  ): void => {
    if (isFinalSegment) {
      const blocks: Record<string, unknown>[] = []
      appendReplyOrNote(blocks, [], false, true)
      tokens += estimateBlocksTokens(blocks)
      target.push({
        leading,
        assistant: { blocks, source: assistantSourceOf(source, level, true) },
        tools: [],
        goalChangesAfter,
      })
    } else if (leading.length > 0 || goalChangesAfter.length > 0) {
      target.push({ leading, tools: [], goalChangesAfter })
    }
  }

  const attachTrailingGoalChanges = (
    segmentSteps: PlannedStep[],
    goalChanges: readonly Record<string, unknown>[],
  ): void => {
    if (goalChanges.length === 0) return
    const last = segmentSteps[segmentSteps.length - 1]!
    segmentSteps[segmentSteps.length - 1] = {
      ...last,
      goalChangesAfter: [...last.goalChangesAfter, ...goalChanges],
    }
  }

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const segment = segments[segIdx]!
    const isFinalSegment = segIdx === segments.length - 1
    let leadingPending = segment.leading.length > 0
    const takeLeading = (): readonly LeadingItem[] => {
      if (!leadingPending) return []
      leadingPending = false
      recordLeading(segment.leading)
      return segment.leading
    }

    if (level === 'detailed') {
      const segmentSteps: PlannedStep[] = []
      for (const assistant of segment.assistants) {
        const toolById = new Map(assistant.tools.map(tool => [tool.callId, tool]))
        const blocks: Record<string, unknown>[] = []
        const plannedTools: PlannedTool[] = []
        let modified = assistant.hadDroppedToolCalls
        const reasoningTexts: string[] = []
        let reasoningShortened = false
        const replyTexts: string[] = []
        let hasMedia = false

        for (const block of assistant.content) {
          if (block.type === 'reasoning') {
            if (typeof block.text === 'string' && block.text.trim() !== '' && remainingReasoningChars >= 40) {
              const trimmed = trimHeadTail(block.text, remainingReasoningChars, false)
              remainingReasoningChars = Math.max(0, remainingReasoningChars - trimmed.text.length)
              if (trimmed.shortened) {
                modified = true
                reasoningShortened = true
              }
              blocks.push({ type: 'reasoning', text: trimmed.text })
              reasoningTexts.push(trimmed.text)
            } else {
              modified = true
            }
            continue
          }
          if (block.type === 'tool-call') {
            const rawId = typeof block.id === 'string' ? block.id : undefined
            const matched = rawId === undefined ? undefined : toolById.get(rawId)
            if (matched === undefined) {
              modified = true
              continue
            }
            const planned = planTool(matched)
            plannedTools.push(planned)
            modified = true
            blocks.push({
              type: 'tool-call',
              id: planned.callId,
              name: planned.name,
              arguments: planned.arguments,
            })
            continue
          }
          if (block.type === 'text') {
            if (typeof block.text === 'string' && block.text.trim() !== '') replyTexts.push(block.text)
            blocks.push(cloneJson(block))
            continue
          }
          hasMedia = true
          blocks.push(cloneJson(block))
        }

        if (reasoningTexts.length > 0) {
          items.push({
            role: 'reasoning',
            label: 'reasoning',
            text: singleLineExcerpt(reasoningTexts.join('\n'), PREVIEW_TEXT_MAX_CHARS),
            ...(reasoningShortened ? { shortened: true } : {}),
          })
        }
        if (blocks.length === 0) continue
        tokens += estimateBlocksTokens(blocks)
        pushReplyItem(replyTexts, hasMedia)
        segmentSteps.push({
          leading: takeLeading(),
          assistant: { blocks, source: assistantSourceOf(assistant.source, level, modified) },
          tools: plannedTools,
          goalChangesAfter: [],
        })
      }

      if (segmentSteps.length === 0) {
        pushFallbackOrLeading(steps, takeLeading(), segment.trailingGoalChanges, segment.assistants.at(-1)?.source, isFinalSegment)
      } else {
        attachTrailingGoalChanges(segmentSteps, segment.trailingGoalChanges)
        steps.push(...segmentSteps)
      }
      continue
    }

    if (level === 'summary') {
      const segmentSteps: PlannedStep[] = []
      const pendingRoutine: ExtractedTool[] = []
      const pendingMedia: Record<string, unknown>[] = []
      let lastEmittedAssistantIdx = -1

      for (let i = 0; i < segment.assistants.length; i += 1) {
        const assistant = segment.assistants[i]!
        const problemTools = assistant.tools.filter(tool => tool.problem)
        const routineTools = assistant.tools.filter(tool => !tool.problem)
        if (problemTools.length === 0) {
          pendingRoutine.push(...routineTools)
          pendingMedia.push(...assistant.mediaBlocks.map(cloneJson))
          continue
        }
        const blocks: Record<string, unknown>[] = []
        pushDigest(pendingRoutine, blocks)
        pendingRoutine.length = 0
        const stepMedia = [...pendingMedia, ...assistant.mediaBlocks.map(cloneJson)]
        pendingMedia.length = 0
        blocks.push(...stepMedia)
        if (assistant.texts.length > 0) blocks.push({ type: 'text', text: assistant.texts.join('\n\n') })
        const plannedTools = problemTools.map(planTool)
        for (const planned of plannedTools) {
          blocks.push({ type: 'tool-call', id: planned.callId, name: planned.name, arguments: planned.arguments })
        }
        tokens += estimateBlocksTokens(blocks)
        pushReplyItem(assistant.texts, stepMedia.length > 0)
        pendingRoutine.push(...routineTools)
        lastEmittedAssistantIdx = i
        segmentSteps.push({
          leading: takeLeading(),
          assistant: { blocks, source: assistantSourceOf(assistant.source, level, true) },
          tools: plannedTools,
          goalChangesAfter: [],
        })
      }

      const tail = trailingAssistantTail(segment.assistants.slice(lastEmittedAssistantIdx + 1))
      const hasClosingPayload = pendingRoutine.length > 0 || pendingMedia.length > 0 || tail.texts.length > 0
      const needNoReplyNote = isFinalSegment && !hasClosingPayload

      if (hasClosingPayload || needNoReplyNote) {
        const blocks: Record<string, unknown>[] = [...pendingMedia]
        pushDigest(pendingRoutine, blocks)
        appendReplyOrNote(blocks, tail.texts, pendingMedia.length > 0, needNoReplyNote)
        tokens += estimateBlocksTokens(blocks)
        segmentSteps.push({
          leading: takeLeading(),
          assistant: { blocks, source: assistantSourceOf(tail.source ?? segment.assistants.at(-1)?.source, level, true) },
          tools: [],
          goalChangesAfter: [],
        })
      } else if (leadingPending || segmentSteps.length === 0) {
        segmentSteps.push({ leading: takeLeading(), tools: [], goalChangesAfter: [] })
      }

      attachTrailingGoalChanges(segmentSteps, segment.trailingGoalChanges)
      steps.push(...segmentSteps)
      continue
    }

    // level === 'outline'
    const unreleasedMedia: Record<string, unknown>[] = []
    for (const assistant of segment.assistants) {
      droppedTools += assistant.tools.length
      unreleasedMedia.push(...assistant.mediaBlocks.map(cloneJson))
    }
    const tail = trailingAssistantTail(segment.assistants)
    const leading = takeLeading()
    if (!isFinalSegment && tail.texts.length === 0 && unreleasedMedia.length === 0) {
      if (leading.length > 0 || segment.trailingGoalChanges.length > 0) {
        steps.push({ leading, tools: [], goalChangesAfter: segment.trailingGoalChanges })
      }
      continue
    }
    const blocks: Record<string, unknown>[] = [...unreleasedMedia]
    appendReplyOrNote(blocks, tail.texts, unreleasedMedia.length > 0, isFinalSegment && unreleasedMedia.length === 0)
    tokens += estimateBlocksTokens(blocks)
    steps.push({
      leading,
      assistant: { blocks, source: assistantSourceOf(tail.source, level, true) },
      tools: [],
      goalChangesAfter: segment.trailingGoalChanges,
    })
  }

  return {
    steps,
    trailingGoalChanges: turn.trailingGoalChanges,
    tokens,
    keptTools,
    foldedTools,
    droppedTools,
    keptProblems,
    items,
  }
}

function buildTierPreviewForTurn(
  turn: SettledTurn,
  level: DistillLevel,
  latestPlanForTurn: readonly TodoEntry[] | undefined,
  locale: string | undefined,
): DistillTierPreview {
  const planned = planTurnForTier(turn, level, locale)
  let tokens = planned.tokens
  const items = [...planned.items]
  if (latestPlanForTurn !== undefined && latestPlanForTurn.length > 0) {
    const planText = latestPlanForTurn.map(entry => `${entry.status}: ${entry.content}`).join(' · ')
    tokens += estimateTextTokens(planText) + 4
    items.push({ role: 'todo', label: 'plan', text: singleLineExcerpt(planText, PREVIEW_TEXT_MAX_CHARS) })
  }
  return {
    tokens,
    keptTools: planned.keptTools,
    foldedTools: planned.foldedTools,
    droppedTools: planned.droppedTools,
    keptProblems: planned.keptProblems,
    items,
  }
}

/**
 * Compute per-turn, per-tier previews and monotonic token estimates for the
 * distillation preview modal.
 */
export function analyzeSessionForDistill(
  events: readonly RawSessionEvent[],
  options: AnalyzeOptions,
): DistillPreviewResponse {
  const analyzed = analyzeEvents(events, options.anchorMessageId)
  const fallbackTitle = options.fallbackTitle?.trim() || options.sessionId
  const firstTurnPrompt = analyzed.turns[0]?.promptExcerpt
  const sourceTitle = analyzed.sourceTitle !== ''
    ? analyzed.sourceTitle
    : singleLineExcerpt(firstTurnPrompt && firstTurnPrompt !== '(attachment)' ? firstTurnPrompt : fallbackTitle, 80)

  const turns: DistillTurnPreview[] = analyzed.turns.map(turn => {
    const latestPlan = turn.stateSnapshot.todos
    const outline = buildTierPreviewForTurn(turn, 'outline', latestPlan, options.locale)
    const summary = buildTierPreviewForTurn(turn, 'summary', latestPlan, options.locale)
    const detailed = buildTierPreviewForTurn(turn, 'detailed', latestPlan, options.locale)
    // Guarantee deterministic monotonicity even on tiny synthetic turns.
    const clampedDetailedTokens = Math.min(turn.sourceTokens, detailed.tokens)
    const clampedSummaryTokens = Math.min(clampedDetailedTokens, summary.tokens)
    const clampedOutlineTokens = Math.min(clampedSummaryTokens, outline.tokens)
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
        outline: { ...outline, tokens: clampedOutlineTokens },
        summary: { ...summary, tokens: clampedSummaryTokens },
        detailed: { ...detailed, tokens: clampedDetailedTokens },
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
    turns,
  }
}

/**
 * Build a strictly V4-valid array of event tuples representing the source
 * session distilled up through `options.throughTurn` at `options.level`.
 */
export function buildDistilledSessionEvents(
  events: readonly RawSessionEvent[],
  options: BuildDistilledOptions,
): BuildDistilledResult {
  const analyzed = analyzeEvents(events)
  if (analyzed.turns.length === 0) {
    throw new Error('Source session has no completed turns to distill')
  }
  const throughTurn = Math.min(Math.max(1, options.throughTurn), analyzed.turns.length)
  const selected = analyzed.turns.slice(0, throughTurn)
  const cutState = selected.at(-1)!.stateSnapshot
  const latestPlan = cutState.todos

  const tuples: DistilledEventTuple[] = []
  let sourceTokens = 0
  let distilledTokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0

  for (const data of analyzed.preTurnGoalChanges) {
    tuples.push(['goal/change', cloneJson(data)])
  }

  for (let idx = 0; idx < selected.length; idx += 1) {
    const turn = selected[idx]!
    const turnNum = idx + 1
    const isFirstTurn = turnNum === 1
    const isLastTurn = turnNum === selected.length
    const planned = planTurnForTier(turn, options.level, options.locale)

    sourceTokens += turn.sourceTokens
    distilledTokens += planned.tokens
    keptTools += planned.keptTools
    foldedTools += planned.foldedTools
    droppedTools += planned.droppedTools
    keptProblems += planned.keptProblems

    tuples.push(['turn/start', { turn: turnNum }])

    for (let stepIdx = 0; stepIdx < planned.steps.length; stepIdx += 1) {
      const step = planned.steps[stepIdx]!
      const stepNum = stepIdx + 1
      const isFirstStepOfSession = isFirstTurn && stepNum === 1
      const isLastStepOfSession = isLastTurn && stepIdx === planned.steps.length - 1

      tuples.push(['step/start', { turn: turnNum, step: stepNum }])

      if (isFirstStepOfSession) {
        // Reserve protectedHead at surface node 0 so future /compact works cleanly.
        tuples.push(['system/message', {
          turn: 1,
          step: 1,
          message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
        }, { surfaceOp: 'append' }])
        tuples.push(['session/title', {
          title: options.title,
          messageSeqs: [],
          source: { kind: 'user' },
        }])
        if (cutState.agentPresetSelected !== undefined) {
          tuples.push(['agent-preset/selected', { agentPreset: cutState.agentPresetSelected.agentPreset }])
        }
        if (cutState.modelSelection !== undefined) {
          tuples.push(['model/selection', cloneJson(cutState.modelSelection)])
        }
        if (cutState.workspaceRoot !== undefined) {
          tuples.push(['workspace-root/change', cloneJson(cutState.workspaceRoot)])
        }
        if (cutState.planMode?.active === true) {
          tuples.push(['plan/mode', { active: true }])
        }
        if (cutState.permissionPreset !== undefined) {
          tuples.push(['permission/preset', { preset: cutState.permissionPreset.preset }])
        }
        if (cutState.sandboxMode !== undefined) {
          tuples.push(['sandbox/mode', { mode: cutState.sandboxMode.mode }])
        }
        if (cutState.approvalPolicy !== undefined) {
          tuples.push(['approval/policy', { policy: cutState.approvalPolicy.policy }])
        }
      }

      for (const item of step.leading) {
        if (item.kind === 'goal-change') {
          tuples.push(['goal/change', cloneJson(item.data)])
        } else {
          tuples.push(['user/message', {
            id: randomUUID(),
            role: 'user',
            source: cloneJson(item.input.source),
            content: item.input.content.map(cloneJson),
          }, { surfaceOp: 'append' }])
        }
      }

      if (step.assistant !== undefined) {
        tuples.push(['assistant/message', {
          turn: turnNum,
          step: stepNum,
          stream: [],
          message: {
            id: randomUUID(),
            role: 'assistant',
            source: cloneJson(step.assistant.source),
            content: step.assistant.blocks.map(cloneJson),
          },
        }, { surfaceOp: 'append' }])
      }

      for (const tool of step.tools) {
        tuples.push(['tool/call', {
          turn: turnNum,
          step: stepNum,
          callId: tool.callId,
          name: tool.name,
          arguments: tool.arguments,
        }])
        tuples.push(['tool/result', {
          turn: turnNum,
          step: stepNum,
          ...(tool.meta === undefined ? {} : { meta: cloneJson(tool.meta) }),
          ...(tool.error === undefined ? {} : { error: cloneJson(tool.error) }),
          message: {
            id: randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId: tool.callId },
            toolCallId: tool.callId,
            isError: tool.isError,
            content: tool.blocks.map(cloneJson),
          },
        }, { surfaceOp: 'append' }])
        if (tool.presentedFiles !== undefined) {
          tuples.push(['deliverables/presented', {
            turn: turnNum,
            callId: tool.callId,
            files: tool.presentedFiles.map(cloneJson),
          }])
        }
      }

      if (isLastStepOfSession && latestPlan !== undefined && latestPlan.length > 0) {
        tuples.push(['todo/write', {
          todos: latestPlan.map(item => ({ content: item.content, status: item.status })),
        }])
      }

      for (const data of step.goalChangesAfter) {
        tuples.push(['goal/change', cloneJson(data)])
      }

      tuples.push(['step/end', { turn: turnNum, step: stepNum }])
    }

    for (const data of planned.trailingGoalChanges) {
      tuples.push(['goal/change', cloneJson(data)])
    }

    tuples.push(['turn/end', { turn: turnNum, reason: cloneJson(turn.endedReason) }])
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
