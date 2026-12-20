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

export type DistillPreviewRole = 'user' | 'context' | 'reasoning' | 'tool' | 'problem' | 'digest' | 'reply' | 'todo'

export interface DistillTurnPreviewItem {
  readonly role: DistillPreviewRole
  readonly label: string
  readonly text: string
  readonly shortened?: boolean
  readonly exitCode?: number
}

export interface DistillTierPreview {
  readonly tokens: number
  readonly keptTools: number
  readonly foldedTools: number
  readonly droppedTools: number
  readonly keptProblems: number
  readonly items: readonly DistillTurnPreviewItem[]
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
}

export type DistillPreviewSessionRequest =
  | {
    readonly action: 'update'
    readonly sessionId: string
    readonly level: DistillLevel
    readonly throughTurn: number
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

function cleanSessionId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw.length === 0 || raw !== raw.trim() || raw.includes('\0') || raw.length > 256) return undefined
  return raw
}

function cleanOptionalText(raw: unknown, maxLength: number): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.includes('\0')) return undefined
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

/** Narrow a value to one of the three distillation tiers. */
export function isDistillLevel(value: unknown): value is DistillLevel {
  return value === 'outline' || value === 'summary' || value === 'detailed'
}

/** Validate and parse `GET /api/dsh-session-distill/preview` query parameters. */
export function parsePreviewParams(url: URL): ValidationResult<DistillPreviewParams> {
  const sessionId = cleanSessionId(url.searchParams.get('sessionId'))
  if (sessionId === undefined) return { ok: false, error: 'invalid-session-id' }
  if (isDistillPreviewSessionId(sessionId)) {
    return { ok: false, error: 'preview-session-unsupported' }
  }
  const anchorRaw = url.searchParams.get('anchorMessageId')
  const anchorMessageId = anchorRaw === null ? undefined : cleanOptionalText(anchorRaw, 256)
  if (anchorRaw !== null && anchorMessageId === undefined) {
    return { ok: false, error: 'invalid-anchor' }
  }
  const localeRaw = url.searchParams.get('locale')
  const locale = localeRaw === null ? undefined : cleanOptionalText(localeRaw, 32)
  const levelRaw = url.searchParams.get('level')
  if (levelRaw !== null && !isDistillLevel(levelRaw)) {
    return { ok: false, error: 'invalid-level' }
  }
  const turnRaw = url.searchParams.get('throughTurn')
  let throughTurn: number | undefined
  if (turnRaw !== null) {
    const parsedTurn = Number(turnRaw)
    if (!/^\d+$/.test(turnRaw) || !Number.isSafeInteger(parsedTurn) || parsedTurn < 1) {
      return { ok: false, error: 'invalid-turn' }
    }
    throughTurn = parsedTurn
  }
  return {
    ok: true,
    value: {
      sessionId,
      ...(anchorMessageId === undefined ? {} : { anchorMessageId }),
      ...(locale === undefined ? {} : { locale }),
      ...(levelRaw === null ? {} : { level: levelRaw }),
      ...(throughTurn === undefined ? {} : { throughTurn }),
    },
  }
}

/** Validate and parse a `POST /api/dsh-session-distill/preview-session` JSON body. */
export function parsePreviewSessionRequest(raw: unknown): ValidationResult<DistillPreviewSessionRequest> {
  if (!isRecord(raw)) return { ok: false, error: 'invalid-body' }
  if (raw.action === 'release') {
    const previewSessionId = cleanSessionId(raw.previewSessionId)
    if (previewSessionId === undefined || !isDistillPreviewSessionId(previewSessionId)) {
      return { ok: false, error: 'invalid-preview-session-id' }
    }
    return { ok: true, value: { action: 'release', previewSessionId } }
  }
  if (raw.action === 'update') {
    const sessionId = cleanSessionId(raw.sessionId)
    if (sessionId === undefined) return { ok: false, error: 'invalid-session-id' }
    if (isDistillPreviewSessionId(sessionId)) {
      return { ok: false, error: 'preview-session-unsupported' }
    }
    if (!isDistillLevel(raw.level)) return { ok: false, error: 'invalid-level' }
    if (
      typeof raw.throughTurn !== 'number'
      || !Number.isSafeInteger(raw.throughTurn)
      || raw.throughTurn < 1
    ) {
      return { ok: false, error: 'invalid-turn' }
    }
    const title = raw.title === undefined ? undefined : cleanOptionalText(raw.title, 120)
    if (raw.title !== undefined && title === undefined) {
      return { ok: false, error: 'invalid-title' }
    }
    const locale = raw.locale === undefined ? undefined : cleanOptionalText(raw.locale, 32)
    let previousPreviewSessionId: string | undefined
    if (raw.previousPreviewSessionId !== undefined) {
      const cleaned = cleanSessionId(raw.previousPreviewSessionId)
      if (cleaned === undefined || !isDistillPreviewSessionId(cleaned)) {
        return { ok: false, error: 'invalid-preview-session-id' }
      }
      previousPreviewSessionId = cleaned
    }
    return {
      ok: true,
      value: {
        action: 'update',
        sessionId,
        level: raw.level,
        throughTurn: raw.throughTurn,
        ...(title === undefined ? {} : { title }),
        ...(locale === undefined ? {} : { locale }),
        ...(previousPreviewSessionId === undefined ? {} : { previousPreviewSessionId }),
      },
    }
  }
  return { ok: false, error: 'invalid-action' }
}

/** Validate and parse a `POST /api/dsh-session-distill/create` JSON body. */
export function parseCreateRequest(raw: unknown): ValidationResult<DistillCreateRequest> {
  if (!isRecord(raw)) return { ok: false, error: 'invalid-body' }
  const sessionId = cleanSessionId(raw.sessionId)
  if (sessionId === undefined) return { ok: false, error: 'invalid-session-id' }
  if (isDistillPreviewSessionId(sessionId)) {
    return { ok: false, error: 'preview-session-unsupported' }
  }
  if (!isDistillLevel(raw.level)) return { ok: false, error: 'invalid-level' }
  if (
    typeof raw.throughTurn !== 'number'
    || !Number.isSafeInteger(raw.throughTurn)
    || raw.throughTurn < 1
  ) {
    return { ok: false, error: 'invalid-turn' }
  }
  const title = cleanOptionalText(raw.title, 120)
  if (title === undefined) return { ok: false, error: 'invalid-title' }
  const workspaceId = raw.workspaceId === undefined
    ? undefined
    : cleanOptionalText(raw.workspaceId, 128)
  if (raw.workspaceId !== undefined && workspaceId === undefined) {
    return { ok: false, error: 'invalid-workspace-id' }
  }
  const locale = raw.locale === undefined ? undefined : cleanOptionalText(raw.locale, 32)
  let previewSessionId: string | undefined
  if (raw.previewSessionId !== undefined) {
    const cleaned = cleanSessionId(raw.previewSessionId)
    if (cleaned === undefined || !isDistillPreviewSessionId(cleaned)) {
      return { ok: false, error: 'invalid-preview-session-id' }
    }
    previewSessionId = cleaned
  }
  return {
    ok: true,
    value: {
      sessionId,
      level: raw.level,
      throughTurn: raw.throughTurn,
      title,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(locale === undefined ? {} : { locale }),
      ...(previewSessionId === undefined ? {} : { previewSessionId }),
    },
  }
}
