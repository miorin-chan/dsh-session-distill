/**
 * Shared routes, domain types, and pure TypeScript input validators for
 * `@miorin/dsh-session-distill`.
 *
 * Kept free of runtime npm dependencies so the plugin ships zero runtime deps.
 *
 * @module @miorin/dsh-session-distill/distill-protocol
 */

export const DISTILL_PREVIEW_PATH = '/api/dsh-session-distill/preview'
export const DISTILL_PREVIEW_SESSION_PATH = '/api/dsh-session-distill/preview-session'
export const DISTILL_CREATE_PATH = '/api/dsh-session-distill/create'

/** Fixed UUID prefix bounding ephemeral preview sessions to a deterministic pool. */
export const DISTILL_PREVIEW_ID_PREFIX = 'session-00000000-0000-4000-8000-d1571110'
const DISTILL_PREVIEW_ID_RE = /^session-00000000-0000-4000-8000-d1571110[0-9a-f]{4}$/

/** Format a rotating pool slot (`1..0xffff`) into a preview session ID. */
export function formatDistillPreviewSessionId(slot: number): string {
  const clamped = Math.max(1, Math.min(0xFFFF, Math.trunc(slot)))
  return `${DISTILL_PREVIEW_ID_PREFIX}${clamped.toString(16).padStart(4, '0')}`
}

/** Whether `value` belongs to the ephemeral distill preview session ID pool. */
export function isDistillPreviewSessionId(value: string): boolean {
  return DISTILL_PREVIEW_ID_RE.test(value)
}

export const DISTILL_LEVELS = ['outline', 'summary', 'detailed'] as const
export type DistillLevel = (typeof DISTILL_LEVELS)[number]

export const DISTILL_HISTORY_MODES = ['transcript', 'compacted'] as const
export type DistillHistoryMode = (typeof DISTILL_HISTORY_MODES)[number]

export interface DistillTierPreview {
  readonly tokens: number
  readonly keptTools: number
  readonly foldedTools: number
  readonly droppedTools: number
  readonly keptProblems: number
}

export interface DistillTurnPreview {
  readonly turn: number
  readonly promptExcerpt: string
  readonly endedReason: string
  readonly hasFinalReply: boolean
  readonly toolCount: number
  readonly problemToolCount: number
  readonly hasPlan: boolean
  readonly sourceTokens: number
  readonly tiers: Readonly<Record<DistillLevel, DistillTierPreview>>
}

export interface DistillPreviewResponse {
  readonly sessionId: string
  readonly sourceTitle: string
  readonly cwd: string
  readonly workspaceId?: string
  readonly agentPreset?: string
  readonly totalTurns: number
  readonly defaultThroughTurn: number
  readonly hasCompaction: boolean
  readonly historyMode: DistillHistoryMode
  readonly turns: readonly DistillTurnPreview[]
  readonly previewSessionId?: string
  readonly previewLevel?: DistillLevel
  readonly previewThroughTurn?: number
}

export interface DistillPreviewParams {
  readonly sessionId: string
  readonly anchorMessageId?: string
  readonly locale?: string
  readonly level?: DistillLevel
  readonly throughTurn?: number
  readonly historyMode?: DistillHistoryMode
}

export type DistillPreviewSessionRequest =
  | {
    readonly action: 'update'
    readonly sessionId: string
    readonly level: DistillLevel
    readonly throughTurn: number
    readonly historyMode?: DistillHistoryMode
    readonly title?: string
    readonly locale?: string
    readonly previousPreviewSessionId?: string
  }
  | {
    readonly action: 'release'
    readonly previewSessionId: string
  }

export interface DistillPreviewSessionResponse {
  readonly ok: true
  readonly previewSessionId?: string
}

export interface DistillCreateRequest {
  readonly sessionId: string
  readonly level: DistillLevel
  readonly throughTurn: number
  readonly historyMode?: DistillHistoryMode
  readonly title: string
  readonly workspaceId?: string
  readonly locale?: string
  readonly previewSessionId?: string
}

export interface DistillCreateResponse {
  readonly ok: true
  readonly sessionId: string
  readonly sourceSessionId: string
  readonly level: DistillLevel
  readonly throughTurn: number
  readonly title: string
  readonly sourceTokens: number
  readonly distilledTokens: number
  readonly keptTools: number
  readonly foldedTools: number
  readonly droppedTools: number
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(error: string): ValidationResult<never> {
  return { ok: false, error }
}

function cleanSessionId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw.length === 0 || raw !== raw.trim() || raw.includes('\0') || raw.length > 256) return undefined
  return raw
}

function cleanOptionalText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.includes('\0')) return undefined
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

function isPositiveTurn(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function parseSourceSessionId(raw: unknown): ValidationResult<string> {
  const sessionId = cleanSessionId(raw)
  if (sessionId === undefined) return fail('invalid-session-id')
  return isDistillPreviewSessionId(sessionId)
    ? fail('preview-session-unsupported')
    : { ok: true, value: sessionId }
}

function parsePreviewId(raw: unknown): ValidationResult<string> {
  const id = cleanSessionId(raw)
  return id === undefined || !isDistillPreviewSessionId(id)
    ? fail('invalid-preview-session-id')
    : { ok: true, value: id }
}

function parseOptionalPreviewId(raw: unknown): ValidationResult<string | undefined> {
  return raw === undefined ? { ok: true, value: undefined } : parsePreviewId(raw)
}

function parseTargetBase(raw: Record<string, unknown>): ValidationResult<{
  readonly sessionId: string
  readonly level: DistillLevel
  readonly throughTurn: number
  readonly historyMode?: DistillHistoryMode
  readonly locale?: string
}> {
  const sessionId = parseSourceSessionId(raw.sessionId)
  if (!sessionId.ok) return sessionId
  if (!isDistillLevel(raw.level)) return fail('invalid-level')
  if (!isPositiveTurn(raw.throughTurn)) return fail('invalid-turn')
  if (raw.historyMode !== undefined && !isDistillHistoryMode(raw.historyMode)) return fail('invalid-history-mode')
  const locale = raw.locale === undefined ? undefined : cleanOptionalText(raw.locale, 32)
  return {
    ok: true,
    value: {
      sessionId: sessionId.value,
      level: raw.level,
      throughTurn: raw.throughTurn,
      ...(raw.historyMode === undefined ? {} : { historyMode: raw.historyMode }),
      ...(locale === undefined ? {} : { locale }),
    },
  }
}

/** Narrow a value to one of the three distillation tiers. */
export function isDistillLevel(value: unknown): value is DistillLevel {
  return value === 'outline' || value === 'summary' || value === 'detailed'
}

/** Narrow a value to one of the two compaction history modes. */
export function isDistillHistoryMode(value: unknown): value is DistillHistoryMode {
  return value === 'transcript' || value === 'compacted'
}

/** Validate and parse `GET /api/dsh-session-distill/preview` query parameters. */
export function parsePreviewParams(url: URL): ValidationResult<DistillPreviewParams> {
  const sessionId = parseSourceSessionId(url.searchParams.get('sessionId'))
  if (!sessionId.ok) return sessionId
  const anchorRaw = url.searchParams.get('anchorMessageId')
  const anchorMessageId = anchorRaw === null ? undefined : cleanOptionalText(anchorRaw, 256)
  if (anchorRaw !== null && anchorMessageId === undefined) return fail('invalid-anchor')
  const localeRaw = url.searchParams.get('locale')
  const locale = localeRaw === null ? undefined : cleanOptionalText(localeRaw, 32)
  const levelRaw = url.searchParams.get('level')
  if (levelRaw !== null && !isDistillLevel(levelRaw)) return fail('invalid-level')
  const historyModeRaw = url.searchParams.get('historyMode')
  if (historyModeRaw !== null && !isDistillHistoryMode(historyModeRaw)) return fail('invalid-history-mode')
  const turnRaw = url.searchParams.get('throughTurn')
  let throughTurn: number | undefined
  if (turnRaw !== null) {
    const parsedTurn = Number(turnRaw)
    if (!/^\d+$/.test(turnRaw) || !isPositiveTurn(parsedTurn)) return fail('invalid-turn')
    throughTurn = parsedTurn
  }
  return {
    ok: true,
    value: {
      sessionId: sessionId.value,
      ...(anchorMessageId === undefined ? {} : { anchorMessageId }),
      ...(locale === undefined ? {} : { locale }),
      ...(levelRaw === null ? {} : { level: levelRaw }),
      ...(historyModeRaw === null ? {} : { historyMode: historyModeRaw }),
      ...(throughTurn === undefined ? {} : { throughTurn }),
    },
  }
}

/** Validate and parse a `POST /api/dsh-session-distill/preview-session` JSON body. */
export function parsePreviewSessionRequest(raw: unknown): ValidationResult<DistillPreviewSessionRequest> {
  if (!isRecord(raw)) return fail('invalid-body')
  if (raw.action === 'release') {
    const previewSessionId = parsePreviewId(raw.previewSessionId)
    return previewSessionId.ok
      ? { ok: true, value: { action: 'release', previewSessionId: previewSessionId.value } }
      : previewSessionId
  }
  if (raw.action !== 'update') return fail('invalid-action')
  const base = parseTargetBase(raw)
  if (!base.ok) return base
  const title = raw.title === undefined ? undefined : cleanOptionalText(raw.title, 120)
  if (raw.title !== undefined && title === undefined) return fail('invalid-title')
  const previousPreviewSessionId = parseOptionalPreviewId(raw.previousPreviewSessionId)
  if (!previousPreviewSessionId.ok) return previousPreviewSessionId
  return {
    ok: true,
    value: {
      action: 'update',
      ...base.value,
      ...(title === undefined ? {} : { title }),
      ...(previousPreviewSessionId.value === undefined
        ? {}
        : { previousPreviewSessionId: previousPreviewSessionId.value }),
    },
  }
}

/** Validate and parse a `POST /api/dsh-session-distill/create` JSON body. */
export function parseCreateRequest(raw: unknown): ValidationResult<DistillCreateRequest> {
  if (!isRecord(raw)) return fail('invalid-body')
  const base = parseTargetBase(raw)
  if (!base.ok) return base
  const title = cleanOptionalText(raw.title, 120)
  if (title === undefined) return fail('invalid-title')
  const workspaceId = raw.workspaceId === undefined ? undefined : cleanOptionalText(raw.workspaceId, 128)
  if (raw.workspaceId !== undefined && workspaceId === undefined) return fail('invalid-workspace-id')
  const previewSessionId = parseOptionalPreviewId(raw.previewSessionId)
  if (!previewSessionId.ok) return previewSessionId
  return {
    ok: true,
    value: {
      ...base.value,
      title,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(previewSessionId.value === undefined ? {} : { previewSessionId: previewSessionId.value }),
    },
  }
}
