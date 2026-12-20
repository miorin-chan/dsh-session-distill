/**
 * Shared routes, domain types, and pure TypeScript input validators for
 * `@miorin/dsh-session-distill`.
 *
 * Kept free of runtime npm dependencies so the plugin ships zero runtime deps.
 *
 * @module @miorin/dsh-session-distill/distill-protocol
 */

export const DISTILL_PREVIEW_PATH = '/api/dsh-session-distill/preview'
export const DISTILL_CREATE_PATH = '/api/dsh-session-distill/create'

export const DISTILL_LEVELS = ['outline', 'summary', 'detailed'] as const
export type DistillLevel = (typeof DISTILL_LEVELS)[number]

export type DistillPreviewRole = 'user' | 'reasoning' | 'tool' | 'problem' | 'digest' | 'reply' | 'todo'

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
}

export interface DistillPreviewParams {
  readonly sessionId: string
  readonly anchorMessageId?: string
  readonly locale?: string
}

export interface DistillCreateRequest {
  readonly sessionId: string
  readonly level: DistillLevel
  readonly throughTurn: number
  readonly title: string
  readonly workspaceId?: string
  readonly locale?: string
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
  const anchorRaw = url.searchParams.get('anchorMessageId')
  const anchorMessageId = anchorRaw === null ? undefined : cleanOptionalText(anchorRaw, 256)
  if (anchorRaw !== null && anchorMessageId === undefined) {
    return { ok: false, error: 'invalid-anchor' }
  }
  const localeRaw = url.searchParams.get('locale')
  const locale = localeRaw === null ? undefined : cleanOptionalText(localeRaw, 32)
  return {
    ok: true,
    value: {
      sessionId,
      ...(anchorMessageId === undefined ? {} : { anchorMessageId }),
      ...(locale === undefined ? {} : { locale }),
    },
  }
}

/** Validate and parse a `POST /api/dsh-session-distill/create` JSON body. */
export function parseCreateRequest(raw: unknown): ValidationResult<DistillCreateRequest> {
  if (!isRecord(raw)) return { ok: false, error: 'invalid-body' }
  const sessionId = cleanSessionId(raw.sessionId)
  if (sessionId === undefined) return { ok: false, error: 'invalid-session-id' }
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
  return {
    ok: true,
    value: {
      sessionId,
      level: raw.level,
      throughTurn: raw.throughTurn,
      title,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(locale === undefined ? {} : { locale }),
    },
  }
}
