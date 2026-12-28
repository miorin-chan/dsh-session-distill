/**
 * Host route handlers for `@miorin/dsh-session-distill`.
 *
 * Exposes:
 * - `GET /api/dsh-session-distill/preview` — read-only observation returning
 *   per-turn previews, deterministic token estimates across all 3 tiers, and
 *   an ephemeral in-memory preview `Session` (`origin: 'side'`, never persisted).
 * - `POST /api/dsh-session-distill/preview-session` — swaps or releases the
 *   ephemeral in-memory preview `Session` when switching tiers/cutpoints or closing.
 * - `POST /api/dsh-session-distill/create` — creates a brand-new V4-valid
 *   native `Session` (`session-<uuid>`) in the same workspace while leaving the
 *   source session untouched.
 *
 * @module @miorin/dsh-session-distill/distill-host
 */

import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation, SessionObservationOptions } from '@deepseek-ai/dsh-session-query'
import {
  buildDistilledSessionEvents,
  previewAndBuildDistilled,
  type BuildDistilledOptions,
  type BuildDistilledResult,
  type DistilledEventTuple,
  type RawSessionEvent,
} from './distill-engine.js'
import {
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  DISTILL_PREVIEW_SESSION_PATH,
  formatDistillPreviewSessionId,
  isDistillPreviewSessionId,
  parseCreateRequest,
  parsePreviewParams,
  parsePreviewSessionRequest,
  type DistillCreateResponse,
  type DistillPreviewSessionResponse,
  type ValidationResult,
} from './distill-protocol.js'

export { DISTILL_CREATE_PATH, DISTILL_PREVIEW_PATH, DISTILL_PREVIEW_SESSION_PATH }

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const
const MAX_ACTIVE_PREVIEWS = 8
const PRIMARY_POOL_SLOTS = 8
const MAX_POOL_SLOT = 0xFFFF

export interface DistilledSeedEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Record<string, unknown>
  readonly surfaceOp?: 'append'
}

export interface NativeSessionDataHandle {
  flush(): Promise<void>
  close(): Promise<void>
}

export interface NativeSessionLike {
  readonly id: string
}

export interface WorkspaceLike {
  readonly id?: string
  readonly defaultEnvironmentId?: string
  readonly sessionIds?: readonly string[]
  attachSession(sessionId: string): Promise<void>
}

export interface DistillHostDeps {
  readonly sessionQuery: {
    observeSession(sessionId: SessionId, options?: SessionObservationOptions): Promise<SessionObservation>
  }
  readonly sessionData: {
    create(
      sessionId: string,
      meta: { readonly cwd: string; readonly agentPreset?: string },
      options?: { readonly seed?: readonly DistilledSeedEvent[] },
    ): Promise<NativeSessionDataHandle>
    getState?(data: unknown, key: string): unknown
    getStates?(data: unknown, keys?: unknown): unknown
  }
  readonly sessions: {
    get?(sessionId: string): unknown
    prepare(data: NativeSessionDataHandle, options: { readonly mode: 'create' }): NativeSessionLike
    enter(session: NativeSessionLike): () => void
    announce(session: NativeSessionLike): void
  }
  readonly workspaceRegistry?: {
    get?(id: string): WorkspaceLike | undefined
    list?(): readonly WorkspaceLike[]
    readonly environments?: {
      mainDirectory?(id: string): string
    }
  }
  readonly sessionController?: {
    resolveAgent?(sessionId: string): Promise<unknown>
  }
  readonly signal: AbortSignal
}

interface EphemeralPreviewHeader {
  readonly version: 4
  readonly id: string
  readonly createdAt: number
  readonly cwd: string
  readonly origin: 'side'
  readonly parentSession: string
  readonly isSeeded: false
  readonly agentPreset?: string
}

interface SourceSessionSnapshot {
  readonly cwd: string
  readonly agentPreset?: string
  readonly events: readonly RawSessionEvent[]
}

const jsonResponse = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: NO_STORE })

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return value
}

/** Materialize contiguous, deeply frozen V4 seed events so `prepare` replays them without publishing `session/event`. */
function buildSeedEvents(
  tuples: readonly DistilledEventTuple[],
  time: number,
): readonly DistilledSeedEvent[] {
  return tuples.map(([type, data, opts], seq) => deepFreeze({
    type,
    seq,
    time,
    data,
    ...(opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }),
  }))
}

/**
 * Self-contained writable in-memory `SessionData` matching DSH v4 `Session.fromData`
 * without introducing any runtime `@deepseek-ai/*` dependency.
 */
function createMemorySessionData(
  header: EphemeralPreviewHeader,
  sessionDataService: DistillHostDeps['sessionData'],
  seed: readonly DistilledSeedEvent[],
): NativeSessionDataHandle {
  const events: unknown[] = [...seed]
  let eventsSnapshot: readonly unknown[] | undefined
  const slice = (fromSeq = 0, toSeqExclusive = events.length): readonly unknown[] => {
    if (fromSeq === 0 && toSeqExclusive === events.length) {
      eventsSnapshot ??= Object.freeze([...events])
      return eventsSnapshot
    }
    return Object.freeze(events.slice(fromSeq, toSeqExclusive))
  }
  const rejectFork = (): Promise<never> =>
    Promise.reject(new Error(`session "${header.id}" in-memory preview data does not implement fork`))

  const view: Record<string, unknown> = {
    get header() { return header },
    get inheritedEventCount() { return 0 },
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
  }
  const sharedMethods = {
    eventAt(seq: number) { return events[seq] },
    snapshotEvents: slice,
    readEvents: (fromSeq?: number, toSeqExclusive?: number) => Promise.resolve(slice(fromSeq, toSeqExclusive)),
    getState(key: string) { return sessionDataService.getState?.(view, key) },
    getStates(keys?: unknown) { return sessionDataService.getStates?.(view, keys) },
    fork: rejectFork,
  }
  Object.assign(view, sharedMethods)

  const data = {
    header,
    inheritedEventCount: 0,
    writable: true,
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
    ...sharedMethods,
    readonlyView() { return view },
    append(batch: readonly unknown[]) {
      events.push(...batch)
      eventsSnapshot = undefined
    },
    flush() { return Promise.resolve() },
    close() { return Promise.resolve() },
  }
  return data
}

interface ActivePreviewEntry {
  readonly sessionId: string
  readonly detach: () => void
}

function createPreviewSessionPool(deps: DistillHostDeps) {
  const active = new Map<string, ActivePreviewEntry>()
  let cursor = 0

  const release = (previewSessionId: string | undefined): void => {
    if (previewSessionId === undefined) return
    const entry = active.get(previewSessionId)
    if (entry === undefined) return
    active.delete(previewSessionId)
    entry.detach()
  }

  const releaseAll = (): void => {
    const entries = [...active.values()]
    active.clear()
    for (const entry of entries) entry.detach()
  }

  const allocateSlotId = (): string => {
    for (let offset = 0; offset < PRIMARY_POOL_SLOTS; offset += 1) {
      const slot = ((cursor + offset) % PRIMARY_POOL_SLOTS) + 1
      const id = formatDistillPreviewSessionId(slot)
      if (!active.has(id) && deps.sessions.get?.(id) === undefined) {
        cursor = (cursor + offset + 1) % PRIMARY_POOL_SLOTS
        return id
      }
    }
    for (let slot = PRIMARY_POOL_SLOTS + 1; slot <= MAX_POOL_SLOT; slot += 1) {
      const id = formatDistillPreviewSessionId(slot)
      if (!active.has(id) && deps.sessions.get?.(id) === undefined) return id
    }
    throw new Error('No free distill preview session slot available')
  }

  const mount = (input: {
    readonly sourceSessionId: string
    readonly cwd: string
    readonly agentPreset?: string
    readonly tuples: readonly DistilledEventTuple[]
  }): string => {
    while (active.size >= MAX_ACTIVE_PREVIEWS) {
      const oldest = active.keys().next().value
      if (oldest === undefined) break
      release(oldest)
    }
    const id = allocateSlotId()
    const createdAt = Date.now()
    const header: EphemeralPreviewHeader = Object.freeze({
      version: 4,
      id,
      createdAt,
      cwd: input.cwd,
      origin: 'side',
      parentSession: input.sourceSessionId,
      isSeeded: false,
      ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
    })
    const memoryData = createMemorySessionData(header, deps.sessionData, buildSeedEvents(input.tuples, createdAt))
    const session = deps.sessions.prepare(memoryData, { mode: 'create' })
    const detach = deps.sessions.enter(session)
    try {
      deps.sessions.announce(session)
    } catch (error) {
      detach()
      throw error
    }
    active.set(id, { sessionId: id, detach })
    return id
  }

  return {
    mount,
    release,
    releaseAll,
    isPreviewSession: (sessionId: string): boolean => active.has(sessionId) || isDistillPreviewSessionId(sessionId),
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

function workspaceMainDirectory(
  registry: DistillHostDeps['workspaceRegistry'],
  workspace: WorkspaceLike,
): string | undefined {
  if (typeof workspace.defaultEnvironmentId !== 'string' || workspace.defaultEnvironmentId === '') return undefined
  try {
    return registry?.environments?.mainDirectory?.(workspace.defaultEnvironmentId)
  } catch {
    return undefined
  }
}

function findWorkspace(
  registry: DistillHostDeps['workspaceRegistry'],
  sessionId: string,
  cwd: string | undefined,
  workspaceId?: string,
): WorkspaceLike | undefined {
  if (registry === undefined) return undefined
  if (workspaceId !== undefined) {
    const byId = registry.get?.(workspaceId)
    if (byId !== undefined) return byId
  }
  const list = registry.list?.() ?? []
  return list.find(item => item.sessionIds?.includes(sessionId))
    ?? (cwd !== undefined ? list.find(item => workspaceMainDirectory(registry, item) === cwd) : undefined)
}

function presetOfObservation(observation: SessionObservation): string | undefined {
  const values = observation.projections?.values as { readonly agentPreset?: unknown } | undefined
  if (typeof values?.agentPreset === 'string' && values.agentPreset.trim() !== '') {
    return values.agentPreset.trim()
  }
  const header = observation.header as { readonly agentPreset?: unknown }
  return typeof header.agentPreset === 'string' && header.agentPreset.trim() !== ''
    ? header.agentPreset.trim()
    : undefined
}

async function parseJsonRequest<T>(
  request: Request,
  validate: (raw: unknown) => ValidationResult<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly response: Response }> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return { ok: false, response: jsonResponse({ error: 'invalid-json' }, 400) }
  }
  const parsed = validate(body)
  return parsed.ok
    ? { ok: true, value: parsed.value }
    : { ok: false, response: jsonResponse({ error: parsed.error }, 400) }
}

function buildRequiredDistilled(
  source: SourceSessionSnapshot,
  options: BuildDistilledOptions,
): { readonly ok: true; readonly built: BuildDistilledResult } | { readonly ok: false; readonly response: Response } {
  if (source.cwd === '') return { ok: false, response: jsonResponse({ error: 'missing-cwd' }, 409) }
  try {
    return { ok: true, built: buildDistilledSessionEvents(source.events, options) }
  } catch (error) {
    const code = errorCodeOf(error) === 'DISTILL_EMPTY_SELECTION' ? 'no-selected-items' : 'no-completed-turns'
    return { ok: false, response: jsonResponse({ error: code }, 409) }
  }
}

/** Build Host route handlers for read-only preview, ephemeral preview pool, and distilled session creation. */
export function createDistillHostHandlers(deps: DistillHostDeps) {
  const pool = createPreviewSessionPool(deps)
  deps.signal.addEventListener('abort', pool.releaseAll, { once: true })

  async function withSourceSession(
    request: Request,
    sessionId: string,
    fallbackError: 'preview-unavailable' | 'create-failed',
    fn: (source: SourceSessionSnapshot) => Promise<Response> | Response,
  ): Promise<Response> {
    const signal = AbortSignal.any([request.signal, deps.signal])
    try {
      const observation = await deps.sessionQuery.observeSession(sessionId as SessionId, {
        signal,
        projectionMode: 'all',
      })
      let source: SourceSessionSnapshot
      try {
        if (observation.header.origin === 'subagent') {
          return jsonResponse({ error: 'subagent-unsupported' }, 403)
        }
        const agentPreset = presetOfObservation(observation)
        source = {
          cwd: observation.header.cwd ?? '',
          ...(agentPreset === undefined ? {} : { agentPreset }),
          events: observation.events as unknown as readonly RawSessionEvent[],
        }
      } finally {
        observation[Symbol.dispose]()
      }
      return await fn(source)
    } catch (error: unknown) {
      if (signal.aborted) return new Response(null, { status: 503, headers: NO_STORE })
      if (errorCodeOf(error) === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        return jsonResponse({ error: 'session-not-found' }, 404)
      }
      return jsonResponse(
        { error: fallbackError, detail: error instanceof Error ? error.message : String(error) },
        500,
      )
    }
  }

  async function handlePreview(request: Request): Promise<Response> {
    const parsed = parsePreviewParams(new URL(request.url))
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400)
    const input = parsed.value
    return withSourceSession(request, input.sessionId, 'preview-unavailable', source => {
      const workspace = findWorkspace(deps.workspaceRegistry, input.sessionId, source.cwd)
      const { preview, built, previewLevel, previewThroughTurn } = previewAndBuildDistilled(source.events, {
        sessionId: input.sessionId,
        cwd: source.cwd,
        ...(workspace?.id === undefined ? {} : { workspaceId: workspace.id }),
        ...(source.agentPreset === undefined ? {} : { agentPreset: source.agentPreset }),
        ...(input.anchorMessageId === undefined ? {} : { anchorMessageId: input.anchorMessageId }),
        ...(input.locale === undefined ? {} : { locale: input.locale }),
        ...(input.level === undefined ? {} : { level: input.level }),
        ...(input.throughTurn === undefined ? {} : { throughTurn: input.throughTurn }),
        ...(input.historyMode === undefined ? {} : { historyMode: input.historyMode }),
      })
      if (built === undefined) return jsonResponse(preview)
      const previewSessionId = pool.mount({
        sourceSessionId: input.sessionId,
        cwd: source.cwd,
        ...(source.agentPreset === undefined ? {} : { agentPreset: source.agentPreset }),
        tuples: built.tuples,
      })
      return jsonResponse({ ...preview, previewSessionId, previewLevel, previewThroughTurn })
    })
  }

  async function handlePreviewSession(request: Request): Promise<Response> {
    const parsed = await parseJsonRequest(request, parsePreviewSessionRequest)
    if (!parsed.ok) return parsed.response
    const input = parsed.value
    if (input.action === 'release') {
      pool.release(input.previewSessionId)
      const response: DistillPreviewSessionResponse = { ok: true }
      return jsonResponse(response)
    }
    return withSourceSession(request, input.sessionId, 'preview-unavailable', source => {
      const distilled = buildRequiredDistilled(source, {
        level: input.level,
        throughTurn: input.throughTurn,
        title: input.title ?? input.sessionId,
        ...(input.locale === undefined ? {} : { locale: input.locale }),
        ...(input.historyMode === undefined ? {} : { historyMode: input.historyMode }),
        ...(input.selection === undefined ? {} : { selection: input.selection }),
      })
      if (!distilled.ok) return distilled.response
      const previewSessionId = pool.mount({
        sourceSessionId: input.sessionId,
        cwd: source.cwd,
        ...(source.agentPreset === undefined ? {} : { agentPreset: source.agentPreset }),
        tuples: distilled.built.tuples,
      })
      if (input.previousPreviewSessionId !== undefined && input.previousPreviewSessionId !== previewSessionId) {
        pool.release(input.previousPreviewSessionId)
      }
      const response: DistillPreviewSessionResponse = { ok: true, previewSessionId }
      return jsonResponse(response)
    })
  }

  async function handleCreate(request: Request): Promise<Response> {
    const parsed = await parseJsonRequest(request, parseCreateRequest)
    if (!parsed.ok) return parsed.response
    const input = parsed.value
    return withSourceSession(request, input.sessionId, 'create-failed', async source => {
      const distilled = buildRequiredDistilled(source, {
        level: input.level,
        throughTurn: input.throughTurn,
        title: input.title,
        ...(input.locale === undefined ? {} : { locale: input.locale }),
        ...(input.historyMode === undefined ? {} : { historyMode: input.historyMode }),
        ...(input.selection === undefined ? {} : { selection: input.selection }),
      })
      if (!distilled.ok) return distilled.response
      const workspace = findWorkspace(deps.workspaceRegistry, input.sessionId, source.cwd, input.workspaceId)
      const newSessionId = `session-${randomUUID()}`
      const meta = {
        cwd: source.cwd,
        ...(source.agentPreset === undefined ? {} : { agentPreset: source.agentPreset }),
      }
      const data = await deps.sessionData.create(newSessionId, meta, {
        seed: buildSeedEvents(distilled.built.tuples, Date.now()),
      })
      try {
        deps.sessions.prepare(data, { mode: 'create' })
        await data.flush()
      } catch (error) {
        await data.close().catch(() => {})
        throw error
      }
      await data.close()

      if (workspace !== undefined) await workspace.attachSession(newSessionId)
      if (typeof deps.sessionController?.resolveAgent === 'function') {
        await deps.sessionController.resolveAgent(newSessionId)
      }
      pool.release(input.previewSessionId)

      const response: DistillCreateResponse = {
        ok: true,
        sessionId: newSessionId,
        sourceSessionId: input.sessionId,
        level: input.level,
        throughTurn: input.throughTurn,
        title: input.title,
        sourceTokens: distilled.built.sourceTokens,
        distilledTokens: distilled.built.distilledTokens,
        keptTools: distilled.built.keptTools,
        foldedTools: distilled.built.foldedTools,
        droppedTools: distilled.built.droppedTools,
      }
      return jsonResponse(response, 201)
    })
  }

  return {
    handlePreview,
    handlePreviewSession,
    handleCreate,
    isPreviewSession: pool.isPreviewSession,
    disposePreviews: pool.releaseAll,
  }
}
