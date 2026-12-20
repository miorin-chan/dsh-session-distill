/**
 * Deterministic, zero-LLM `DSH Session → DSH Session` distillation engine.
 *
 * Replays `surfaceOp` replacements over a source session's event log, groups
 * settled turns (`turn/start` .. `turn/end`), estimates per-turn token usage
 * across three structural tiers (`outline`, `summary`, `detailed`), and builds
 * strictly V4-valid event tuples ready to append to a brand-new native `Session`.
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

interface ExtractedUserMessage {
  readonly seq: number
  readonly id?: string
  readonly source: Record<string, unknown>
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
  readonly label: string
  readonly summaryHint: string
}

interface SettledTurn {
  readonly turn: number
  readonly sourceTurn: number
  readonly endedReason: Record<string, unknown>
  readonly endedReasonLabel: string
  readonly users: ExtractedUserMessage[]
  readonly reasonings: string[]
  readonly finalAssistantTexts: string[]
  readonly finalAssistantId?: string
  readonly assistantSource?: Record<string, unknown>
  readonly assistantMessageIds: string[]
  readonly tools: ExtractedTool[]
  readonly latestTodos?: readonly { readonly content: string; readonly status: 'pending' | 'in_progress' | 'completed' }[]
  readonly modelSelection?: Record<string, unknown>
  readonly sourceTokens: number
}

interface AnalyzedSession {
  readonly sourceTitle: string
  readonly turns: SettledTurn[]
  readonly defaultThroughTurn: number
  readonly initialModelSelection?: Record<string, unknown>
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

function normalizeTodoStatus(raw: unknown): 'pending' | 'in_progress' | 'completed' {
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
      total += 256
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
  const kind = typeof reason.kind === 'string' ? reason.kind : 'completed'
  if (kind === 'error') return 'error'
  if (kind === 'aborted') return 'aborted'
  if (kind === 'interrupted') return 'interrupted'
  if (kind === 'blocked') return 'blocked'
  return kind
}

function sanitizeUserSource(source: Record<string, unknown>): Record<string, unknown> {
  if (source.kind === 'compact-checkpoint') {
    return { kind: 'user', distilledFrom: 'compact-checkpoint' }
  }
  if (source.kind === 'user') {
    return cloneJson(source)
  }
  return { kind: 'user' }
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

function analyzeEvents(events: readonly RawSessionEvent[], anchorMessageId?: string): AnalyzedSession {
  const surfaceSeqs = foldSurfaceSeqs(events)
  let sourceTitle = ''
  let initialModelSelection: Record<string, unknown> | undefined

  interface WorkingTurn {
    sourceTurn: number
    users: ExtractedUserMessage[]
    reasonings: string[]
    assistantMessages: { readonly id?: string; readonly source?: Record<string, unknown>; readonly texts: string[]; readonly hadToolCalls: boolean }[]
    assistantMessageIds: string[]
    toolCallsById: Map<string, { readonly callId: string; readonly name: string; readonly arguments: string }>
    toolResultsById: Map<string, { readonly event: RawSessionEvent; readonly message: Record<string, unknown> }>
    todos?: readonly { readonly content: string; readonly status: 'pending' | 'in_progress' | 'completed' }[]
    modelSelection?: Record<string, unknown>
    endedReason?: Record<string, unknown>
    sourceTokens: number
  }

  const settled: WorkingTurn[] = []
  let active: WorkingTurn | undefined
  const callIdToTurn = new Map<string, WorkingTurn>()

  const getOrCreateTurn = (turnNum: number): WorkingTurn => {
    if (active !== undefined && active.sourceTurn === turnNum) return active
    active = {
      sourceTurn: turnNum,
      users: [],
      reasonings: [],
      assistantMessages: [],
      assistantMessageIds: [],
      toolCallsById: new Map(),
      toolResultsById: new Map(),
      sourceTokens: 0,
    }
    return active
  }

  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {}
    if (event.type === 'session/title' && typeof data.title === 'string' && data.title.trim() !== '') {
      sourceTitle = data.title.trim()
      continue
    }
    if (event.type === 'model/selection') {
      const cloned = cloneJson(data)
      if (active !== undefined) active.modelSelection = cloned
      else if (settled.length === 0) initialModelSelection = cloned
      continue
    }
    if (event.type === 'turn/start') {
      const turnNum = typeof data.turn === 'number' ? data.turn : settled.length + 1
      active = getOrCreateTurn(turnNum)
      continue
    }
    if (event.type === 'turn/end') {
      if (active !== undefined) {
        active.endedReason = isRecord(data.reason) ? cloneJson(data.reason) : { kind: 'completed' }
        settled.push(active)
        active = undefined
      }
      continue
    }
    if (active === undefined) continue

    if (event.type === 'todo/write' && Array.isArray(data.todos)) {
      active.todos = data.todos
        .filter(isRecord)
        .filter(item => typeof item.content === 'string' && item.content.trim() !== '')
        .map(item => ({ content: item.content as string, status: normalizeTodoStatus(item.status) }))
      continue
    }

    if (event.type === 'tool/call' && typeof data.callId === 'string') {
      active.toolCallsById.set(data.callId, {
        callId: data.callId,
        name: typeof data.name === 'string' ? data.name : 'tool',
        arguments: typeof data.arguments === 'string' ? data.arguments : '{}',
      })
      callIdToTurn.set(data.callId, active)
      continue
    }

    if (event.type === 'user/message') {
      if (!surfaceSeqs.has(event.seq)) continue
      const content = Array.isArray(data.content)
        ? data.content.filter(isRecord).map(block => cloneJson(block))
        : []
      const source = isRecord(data.source) ? data.source : { kind: 'user' }
      active.users.push({
        seq: event.seq,
        ...(typeof data.id === 'string' ? { id: data.id } : {}),
        source,
        content,
        text: textOfBlocks(content),
      })
      active.sourceTokens += estimateBlocksTokens(content)
      continue
    }

    if (event.type === 'assistant/message') {
      if (!surfaceSeqs.has(event.seq)) continue
      const message = isRecord(data.message) ? data.message : undefined
      if (message === undefined) continue
      const content = Array.isArray(message.content) ? message.content.filter(isRecord) : []
      active.sourceTokens += estimateBlocksTokens(content)
      const id = typeof message.id === 'string' ? message.id : undefined
      if (id !== undefined) active.assistantMessageIds.push(id)
      const texts: string[] = []
      let hadToolCalls = false
      for (const block of content) {
        if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '') {
          active.reasonings.push(block.text)
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
          texts.push(block.text)
        } else if (block.type === 'tool-call') {
          hadToolCalls = true
        }
      }
      active.assistantMessages.push({
        ...(id === undefined ? {} : { id }),
        ...(isRecord(message.source) ? { source: cloneJson(message.source) } : {}),
        texts,
        hadToolCalls,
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
      const content = Array.isArray(message.content) ? message.content.filter(isRecord) : []
      owner.sourceTokens += estimateBlocksTokens(content)
    }
  }

  const turns: SettledTurn[] = settled.map((working, index) => {
    const tools: ExtractedTool[] = []
    for (const [callId, call] of working.toolCallsById) {
      const resultEntry = working.toolResultsById.get(callId)
      if (resultEntry === undefined) continue
      const resultData = isRecord(resultEntry.event.data) ? resultEntry.event.data : {}
      const content = Array.isArray(resultEntry.message.content) ? resultEntry.message.content.filter(isRecord) : []
      const resultText = content
        .filter(block => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text as string)
        .join('\n')
      const exitCode = parseExitCode(resultText)
      const isError = resultEntry.message.isError === true
      const rawError = isRecord(resultData.error) ? cloneJson(resultData.error) : undefined
      const problem = isError || rawError !== undefined || (exitCode !== undefined && exitCode !== 0)
      const label = toolLabelOf(call.name, call.arguments)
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
        label,
        summaryHint: singleLineExcerpt(resultText.replace(EXIT_CODE_RE, ''), 120),
      })
    }

    // Keep trailing pure-text assistant replies after the last tool-call message
    // (or all text replies if no assistant message advertised tools).
    let finalAssistantTexts: string[] = []
    let finalAssistantId: string | undefined
    let assistantSource: Record<string, unknown> | undefined
    const lastAssistant = working.assistantMessages.at(-1)
    if (lastAssistant !== undefined) {
      assistantSource = lastAssistant.source
      finalAssistantId = lastAssistant.id
    }
    const afterTools: string[] = []
    for (let i = working.assistantMessages.length - 1; i >= 0; i -= 1) {
      const entry = working.assistantMessages[i]!
      if (entry.hadToolCalls && afterTools.length > 0) break
      if (entry.texts.length > 0) {
        afterTools.unshift(...entry.texts)
      }
      if (entry.hadToolCalls) break
    }
    finalAssistantTexts = afterTools

    const endedReason = working.endedReason ?? { kind: 'completed' }
    const userMsgIds = working.users.map(u => u.id).filter((id): id is string => id !== undefined)
    return {
      turn: index + 1,
      sourceTurn: working.sourceTurn,
      endedReason,
      endedReasonLabel: endedReasonLabelOf(endedReason),
      users: working.users,
      reasonings: working.reasonings,
      finalAssistantTexts,
      ...(finalAssistantId === undefined ? {} : { finalAssistantId }),
      ...(assistantSource === undefined ? {} : { assistantSource }),
      assistantMessageIds: [...working.assistantMessageIds, ...userMsgIds],
      tools,
      ...(working.todos === undefined ? {} : { latestTodos: working.todos }),
      ...(working.modelSelection === undefined ? {} : { modelSelection: working.modelSelection }),
      sourceTokens: Math.max(working.sourceTokens, 1),
    }
  })

  let defaultThroughTurn = turns.length
  if (anchorMessageId !== undefined && anchorMessageId !== '') {
    const matched = turns.find(turn => turn.assistantMessageIds.includes(anchorMessageId))
    if (matched !== undefined) defaultThroughTurn = matched.turn
  }

  return {
    sourceTitle,
    turns,
    defaultThroughTurn,
    ...(initialModelSelection === undefined ? {} : { initialModelSelection }),
  }
}

function buildTierPreviewForTurn(
  turn: SettledTurn,
  level: DistillLevel,
  latestPlanForTurn: SettledTurn['latestTodos'] | undefined,
  locale: string | undefined,
): DistillTierPreview {
  const items: DistillTurnPreviewItem[] = []
  let tokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0

  for (const user of turn.users) {
    tokens += estimateBlocksTokens(user.content)
    items.push({
      role: 'user',
      label: 'user',
      text: singleLineExcerpt(user.text || '(attachment)', PREVIEW_TEXT_MAX_CHARS),
    })
  }

  if (level === 'detailed' && turn.reasonings.length > 0) {
    const combined = turn.reasonings.join('\n')
    const trimmed = trimHeadTail(combined, REASONING_MAX_CHARS, false)
    tokens += estimateTextTokens(trimmed.text) + 4
    items.push({
      role: 'reasoning',
      label: 'reasoning',
      text: singleLineExcerpt(trimmed.text, PREVIEW_TEXT_MAX_CHARS),
      ...(trimmed.shortened ? { shortened: true } : {}),
    })
  }

  const keptToolList: ExtractedTool[] = []
  const routineTools: ExtractedTool[] = []
  for (const tool of turn.tools) {
    if (level === 'outline') {
      droppedTools += 1
    } else if (level === 'summary') {
      if (tool.problem) keptToolList.push(tool)
      else routineTools.push(tool)
    } else {
      keptToolList.push(tool)
    }
  }

  for (const tool of keptToolList) {
    keptTools += 1
    if (tool.problem) keptProblems += 1
    const maxChars = tool.problem
      ? (level === 'summary' ? PROBLEM_TOOL_MAX_CHARS_SUMMARY : PROBLEM_TOOL_MAX_CHARS_DETAILED)
      : ROUTINE_TOOL_MAX_CHARS
    const trimmed = trimHeadTail(tool.resultText, maxChars, tool.name === 'bash')
    tokens += 8 + estimateTextTokens(tool.name) + estimateTextTokens(tool.arguments) + estimateTextTokens(trimmed.text)
    items.push({
      role: tool.problem ? 'problem' : 'tool',
      label: tool.label,
      text: singleLineExcerpt(trimmed.text, PREVIEW_TEXT_MAX_CHARS),
      ...(trimmed.shortened ? { shortened: true } : {}),
      ...(tool.exitCode === undefined ? {} : { exitCode: tool.exitCode }),
    })
  }

  if (level === 'summary' && routineTools.length > 0) {
    foldedTools = routineTools.length
    const digest = formatFoldedDigest(routineTools, locale)
    tokens += estimateTextTokens(digest) + 2
    items.push({
      role: 'digest',
      label: `×${routineTools.length}`,
      text: digest,
    })
  }

  const replyText = turn.finalAssistantTexts.join('\n\n').trim()
  if (replyText !== '') {
    tokens += estimateTextTokens(replyText) + 4
    items.push({
      role: 'reply',
      label: 'assistant',
      text: singleLineExcerpt(replyText, PREVIEW_TEXT_MAX_CHARS),
    })
  } else {
    const note = formatNoReplyNote(turn.endedReasonLabel, locale)
    tokens += estimateTextTokens(note) + 4
    items.push({
      role: 'reply',
      label: 'assistant',
      text: note,
    })
  }

  if (latestPlanForTurn !== undefined && latestPlanForTurn.length > 0) {
    const planText = latestPlanForTurn.map(entry => `${entry.status}: ${entry.content}`).join(' · ')
    tokens += estimateTextTokens(planText) + 4
    items.push({
      role: 'todo',
      label: 'plan',
      text: singleLineExcerpt(planText, PREVIEW_TEXT_MAX_CHARS),
    })
  }

  return {
    tokens,
    keptTools,
    foldedTools,
    droppedTools,
    keptProblems,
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
  const sourceTitle = analyzed.sourceTitle !== ''
    ? analyzed.sourceTitle
    : singleLineExcerpt(analyzed.turns[0]?.users[0]?.text || fallbackTitle, 80)

  let latestPlan: SettledTurn['latestTodos'] | undefined
  const turns: DistillTurnPreview[] = analyzed.turns.map(turn => {
    if (turn.latestTodos !== undefined && turn.latestTodos.length > 0) {
      latestPlan = turn.latestTodos
    }
    const outline = buildTierPreviewForTurn(turn, 'outline', latestPlan, options.locale)
    const summary = buildTierPreviewForTurn(turn, 'summary', latestPlan, options.locale)
    const detailed = buildTierPreviewForTurn(turn, 'detailed', latestPlan, options.locale)
    // Guarantee deterministic monotonicity even on tiny synthetic turns.
    const clampedDetailedTokens = Math.min(turn.sourceTokens, detailed.tokens)
    const clampedSummaryTokens = Math.min(clampedDetailedTokens, summary.tokens)
    const clampedOutlineTokens = Math.min(clampedSummaryTokens, outline.tokens)
    return {
      turn: turn.turn,
      promptExcerpt: singleLineExcerpt(turn.users[0]?.text || '(attachment)', 100),
      endedReason: turn.endedReasonLabel,
      hasFinalReply: turn.finalAssistantTexts.join('').trim() !== '',
      toolCount: turn.tools.length,
      problemToolCount: turn.tools.filter(tool => tool.problem).length,
      hasPlan: turn.latestTodos !== undefined && turn.latestTodos.length > 0,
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

  let latestPlan: SettledTurn['latestTodos'] | undefined
  let latestModelSelection = analyzed.initialModelSelection
  for (const turn of selected) {
    if (turn.latestTodos !== undefined && turn.latestTodos.length > 0) {
      latestPlan = turn.latestTodos
    }
    if (turn.modelSelection !== undefined) {
      latestModelSelection = turn.modelSelection
    }
  }

  const tuples: DistilledEventTuple[] = []
  let sourceTokens = 0
  let distilledTokens = 0
  let keptTools = 0
  let foldedTools = 0
  let droppedTools = 0
  let keptProblems = 0

  for (let idx = 0; idx < selected.length; idx += 1) {
    const turn = selected[idx]!
    const turnNum = idx + 1
    const isFirst = turnNum === 1
    const isLast = turnNum === selected.length
    sourceTokens += turn.sourceTokens

    tuples.push(['turn/start', { turn: turnNum }])
    tuples.push(['step/start', { turn: turnNum, step: 1 }])

    if (isFirst) {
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
      if (latestModelSelection !== undefined) {
        tuples.push(['model/selection', cloneJson(latestModelSelection)])
      }
    }

    for (const user of turn.users) {
      const content = user.content.length > 0
        ? user.content.map(block => cloneJson(block))
        : [{ type: 'text', text: '(empty prompt)' }]
      distilledTokens += estimateBlocksTokens(content)
      tuples.push(['user/message', {
        id: randomUUID(),
        role: 'user',
        source: sanitizeUserSource(user.source),
        content,
      }, { surfaceOp: 'append' }])
    }

    const keptToolList: ExtractedTool[] = []
    const routineTools: ExtractedTool[] = []
    for (const tool of turn.tools) {
      if (options.level === 'outline') {
        droppedTools += 1
      } else if (options.level === 'summary') {
        if (tool.problem) keptToolList.push(tool)
        else routineTools.push(tool)
      } else {
        keptToolList.push(tool)
      }
    }
    foldedTools += options.level === 'summary' ? routineTools.length : 0

    const trimmedReasoning = options.level === 'detailed' && turn.reasonings.length > 0
      ? trimHeadTail(turn.reasonings.join('\n'), REASONING_MAX_CHARS, false).text
      : undefined
    const assistantSource = turn.assistantSource !== undefined
      ? cloneJson(turn.assistantSource)
      : { kind: 'model', provider: 'distill', model: options.level }

    if (keptToolList.length > 0) {
      const advertisedIds = keptToolList.map((_, toolIdx) => `distill-t${turnNum}-${toolIdx + 1}`)
      const preContent: Record<string, unknown>[] = []
      if (trimmedReasoning !== undefined && trimmedReasoning !== '') {
        preContent.push({ type: 'reasoning', text: trimmedReasoning })
      }
      for (let i = 0; i < keptToolList.length; i += 1) {
        const tool = keptToolList[i]!
        preContent.push({
          type: 'tool-call',
          id: advertisedIds[i]!,
          name: tool.name,
          arguments: tool.arguments,
        })
      }
      distilledTokens += estimateBlocksTokens(preContent)
      tuples.push(['assistant/message', {
        turn: turnNum,
        step: 1,
        stream: [],
        message: {
          id: randomUUID(),
          role: 'assistant',
          source: cloneJson(assistantSource),
          content: preContent,
        },
      }, { surfaceOp: 'append' }])

      for (let i = 0; i < keptToolList.length; i += 1) {
        const tool = keptToolList[i]!
        const callId = advertisedIds[i]!
        keptTools += 1
        if (tool.problem) keptProblems += 1
        const maxChars = tool.problem
          ? (options.level === 'summary' ? PROBLEM_TOOL_MAX_CHARS_SUMMARY : PROBLEM_TOOL_MAX_CHARS_DETAILED)
          : ROUTINE_TOOL_MAX_CHARS
        const trimmed = trimHeadTail(tool.resultText, maxChars, tool.name === 'bash')
        const meta = boundToolMeta(tool.name, tool.rawMeta, maxChars)
        const isError = tool.name === 'bash' ? false : tool.isError
        const content = [{ type: 'text', text: trimmed.text }]
        distilledTokens += estimateBlocksTokens(content)

        tuples.push(['tool/call', {
          turn: turnNum,
          step: 1,
          callId,
          name: tool.name,
          arguments: tool.arguments,
        }])
        tuples.push(['tool/result', {
          turn: turnNum,
          step: 1,
          ...(meta === undefined ? {} : { meta }),
          ...(!isError || tool.rawError === undefined ? {} : { error: cloneJson(tool.rawError) }),
          message: {
            id: randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            isError,
            content,
          },
        }, { surfaceOp: 'append' }])
      }
    }

    const closingBlocks: Record<string, unknown>[] = []
    if (keptToolList.length === 0 && trimmedReasoning !== undefined && trimmedReasoning !== '') {
      closingBlocks.push({ type: 'reasoning', text: trimmedReasoning })
    }
    const textParts: string[] = []
    if (options.level === 'summary' && routineTools.length > 0) {
      textParts.push(formatFoldedDigest(routineTools, options.locale))
    }
    const finalText = turn.finalAssistantTexts.join('\n\n').trim()
    if (finalText !== '') {
      textParts.push(finalText)
    } else if (textParts.length === 0) {
      textParts.push(formatNoReplyNote(turn.endedReasonLabel, options.locale))
    }
    closingBlocks.push({ type: 'text', text: textParts.join('\n\n') })
    distilledTokens += estimateBlocksTokens(closingBlocks)

    tuples.push(['assistant/message', {
      turn: turnNum,
      step: 1,
      stream: [],
      message: {
        id: randomUUID(),
        role: 'assistant',
        source: cloneJson(assistantSource),
        content: closingBlocks,
      },
    }, { surfaceOp: 'append' }])

    if (isLast && latestPlan !== undefined && latestPlan.length > 0) {
      tuples.push(['todo/write', {
        todos: latestPlan.map(item => ({ content: item.content, status: item.status })),
      }])
    }

    tuples.push(['step/end', { turn: turnNum, step: 1 }])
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
