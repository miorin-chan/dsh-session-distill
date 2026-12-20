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
  analyzeSessionForDistill,
  buildDistilledSessionEvents,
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
  readonly path: string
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

  const view = {
    get header() { return header },
    get inheritedEventCount() { return 0 },
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
    eventAt(seq: number) { return events[seq] },
    snapshotEvents: slice,
    readEvents: (fromSeq?: number, toSeqExclusive?: number) => Promise.resolve(slice(fromSeq, toSeqExclusive)),
    getState(key: string) { return sessionDataService.getState?.(view, key) },
    getStates(keys?: unknown) { return sessionDataService.getStates?.(view, keys) },
    fork: rejectFork,
  }

  const data = {
    header,
    inheritedEventCount: 0,
    writable: true,
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
    eventAt(seq: number) { return events[seq] },
    snapshotEvents: slice,
    readEvents: (fromSeq?: number, toSeqExclusive?: number) => Promise.resolve(slice(fromSeq, toSeqExclusive)),
    readonlyView() { return view },
    getState(key: string) { return sessionDataService.getState?.(view, key) },
    getStates(keys?: unknown) { return sessionDataService.getStates?.(view, keys) },
    append(batch: readonly unknown[]) {
      for (const event of batch) events.push(event)
      eventsSnapshot = undefined
    },
    flush() { return Promise.resolve() },
    close() { return Promise.resolve() },
    fork: rejectFork,
  }
  return data
}

interface ActivePreviewEntry {
  readonly sessionId: string
  readonly sourceSessionId: string
  readonly detach: () => void
  readonly createdAt: number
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
      if (!active.has(id) && deps.sessions.get?.(id) === undefined) {
        return id
      }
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
    active.set(id, {
      sessionId: id,
      sourceSessionId: input.sourceSessionId,
      detach,
      createdAt,
    })
    return id
  }

  const isPreviewSession = (sessionId: string): boolean =>
    active.has(sessionId) || isDistillPreviewSessionId(sessionId)

  return { mount, release, releaseAll, isPreviewSession }
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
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
  const byMembership = list.find(item => item.sessionIds?.includes(sessionId))
  if (byMembership !== undefined) return byMembership
  if (cwd !== undefined) return list.find(item => item.path === cwd)
  return undefined
}

function presetOfObservation(observation: SessionObservation): string | undefined {
  const values = observation.projections?.values as { readonly agentPreset?: unknown } | undefined
  if (typeof values?.agentPreset === 'string' && values.agentPreset.trim() !== '') {
    return values.agentPreset.trim()
  }
  const header = observation.header as { readonly agentPreset?: unknown }
  if (typeof header.agentPreset === 'string' && header.agentPreset.trim() !== '') {
    return header.agentPreset.trim()
  }
  return undefined
}

/** Build Host route handlers for read-only preview, ephemeral preview pool, and distilled session creation. */
export function createDistillHostHandlers(deps: DistillHostDeps) {
  const pool = createPreviewSessionPool(deps)
  deps.signal.addEventListener('abort', pool.releaseAll, { once: true })

  async function observe(sessionId: SessionId, signal: AbortSignal): Promise<SessionObservation> {
    return deps.sessionQuery.observeSession(sessionId, { signal, projectionMode: 'all' })
  }

  async function handlePreview(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parsed = parsePreviewParams(url)
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 400, headers: NO_STORE })
    }
    const signal = AbortSignal.any([request.signal, deps.signal])
    try {
      const observation = await observe(parsed.value.sessionId as SessionId, signal)
      try {
        if (observation.header.origin === 'subagent') {
          return Response.json({ error: 'subagent-unsupported' }, { status: 403, headers: NO_STORE })
        }
        const cwd = observation.header.cwd ?? ''
        const workspace = findWorkspace(deps.workspaceRegistry, parsed.value.sessionId, cwd)
        const agentPreset = presetOfObservation(observation)
        const events = observation.events as unknown as readonly RawSessionEvent[]
        const preview = analyzeSessionForDistill(events, {
          sessionId: parsed.value.sessionId,
          cwd,
          ...(workspace?.id === undefined ? {} : { workspaceId: workspace.id }),
          ...(agentPreset === undefined ? {} : { agentPreset }),
          ...(parsed.value.anchorMessageId === undefined ? {} : { anchorMessageId: parsed.value.anchorMessageId }),
          ...(parsed.value.locale === undefined ? {} : { locale: parsed.value.locale }),
        })
        if (preview.totalTurns > 0 && cwd !== '') {
          const previewLevel = parsed.value.level ?? 'summary'
          const previewThroughTurn = Math.min(
            Math.max(1, parsed.value.throughTurn ?? preview.defaultThroughTurn),
            preview.totalTurns,
          )
          const built = buildDistilledSessionEvents(events, {
            level: previewLevel,
            throughTurn: previewThroughTurn,
            title: preview.sourceTitle,
            ...(parsed.value.locale === undefined ? {} : { locale: parsed.value.locale }),
          })
          const previewSessionId = pool.mount({
            sourceSessionId: parsed.value.sessionId,
            cwd,
            ...(agentPreset === undefined ? {} : { agentPreset }),
            tuples: built.tuples,
          })
          return Response.json(
            { ...preview, previewSessionId, previewLevel, previewThroughTurn },
            { status: 200, headers: NO_STORE },
          )
        }
        return Response.json(preview, { status: 200, headers: NO_STORE })
      } finally {
        observation[Symbol.dispose]()
      }
    } catch (error: unknown) {
      if (signal.aborted) return new Response(null, { status: 503, headers: NO_STORE })
      if (errorCodeOf(error) === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        return Response.json({ error: 'session-not-found' }, { status: 404, headers: NO_STORE })
      }
      return Response.json(
        { error: 'preview-unavailable', detail: error instanceof Error ? error.message : String(error) },
        { status: 500, headers: NO_STORE },
      )
    }
  }

  async function handlePreviewSession(request: Request): Promise<Response> {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return Response.json({ error: 'invalid-json' }, { status: 400, headers: NO_STORE })
    }
    const parsed = parsePreviewSessionRequest(body)
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 400, headers: NO_STORE })
    }
    const input = parsed.value
    if (input.action === 'release') {
      pool.release(input.previewSessionId)
      const response: DistillPreviewSessionResponse = { ok: true }
      return Response.json(response, { status: 200, headers: NO_STORE })
    }
    const signal = AbortSignal.any([request.signal, deps.signal])
    try {
      const observation = await observe(input.sessionId as SessionId, signal)
      let cwd: string
      let agentPreset: string | undefined
      let previewTitle: string
      let built: ReturnType<typeof buildDistilledSessionEvents>
      try {
        if (observation.header.origin === 'subagent') {
          return Response.json({ error: 'subagent-unsupported' }, { status: 403, headers: NO_STORE })
        }
        cwd = observation.header.cwd ?? ''
        if (cwd === '') {
          return Response.json({ error: 'missing-cwd' }, { status: 409, headers: NO_STORE })
        }
        agentPreset = presetOfObservation(observation)
        const events = observation.events as unknown as readonly RawSessionEvent[]
        previewTitle = input.title ?? input.sessionId
        try {
          built = buildDistilledSessionEvents(events, {
            level: input.level,
            throughTurn: input.throughTurn,
            title: previewTitle,
            ...(input.locale === undefined ? {} : { locale: input.locale }),
          })
        } catch {
          return Response.json({ error: 'no-completed-turns' }, { status: 409, headers: NO_STORE })
        }
      } finally {
        observation[Symbol.dispose]()
      }
      const previewSessionId = pool.mount({
        sourceSessionId: input.sessionId,
        cwd,
        ...(agentPreset === undefined ? {} : { agentPreset }),
        tuples: built.tuples,
      })
      if (input.previousPreviewSessionId !== undefined && input.previousPreviewSessionId !== previewSessionId) {
        pool.release(input.previousPreviewSessionId)
      }
      const response: DistillPreviewSessionResponse = { ok: true, previewSessionId }
      return Response.json(response, { status: 200, headers: NO_STORE })
    } catch (error: unknown) {
      if (signal.aborted) return new Response(null, { status: 503, headers: NO_STORE })
      if (errorCodeOf(error) === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        return Response.json({ error: 'session-not-found' }, { status: 404, headers: NO_STORE })
      }
      return Response.json(
        { error: 'preview-unavailable', detail: error instanceof Error ? error.message : String(error) },
        { status: 500, headers: NO_STORE },
      )
    }
  }

  async function handleCreate(request: Request): Promise<Response> {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return Response.json({ error: 'invalid-json' }, { status: 400, headers: NO_STORE })
    }
    const parsed = parseCreateRequest(body)
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 400, headers: NO_STORE })
    }
    const input = parsed.value
    const signal = AbortSignal.any([request.signal, deps.signal])
    try {
      const observation = await observe(input.sessionId as SessionId, signal)
      let cwd: string
      let agentPreset: string | undefined
      let workspace: WorkspaceLike | undefined
      let built: ReturnType<typeof buildDistilledSessionEvents>
      try {
        if (observation.header.origin === 'subagent') {
          return Response.json({ error: 'subagent-unsupported' }, { status: 403, headers: NO_STORE })
        }
        cwd = observation.header.cwd ?? ''
        if (cwd === '') {
          return Response.json({ error: 'missing-cwd' }, { status: 409, headers: NO_STORE })
        }
        agentPreset = presetOfObservation(observation)
        workspace = findWorkspace(deps.workspaceRegistry, input.sessionId, cwd, input.workspaceId)
        const events = observation.events as unknown as readonly RawSessionEvent[]
        try {
          built = buildDistilledSessionEvents(events, {
            level: input.level,
            throughTurn: input.throughTurn,
            title: input.title,
            ...(input.locale === undefined ? {} : { locale: input.locale }),
          })
        } catch {
          return Response.json({ error: 'no-completed-turns' }, { status: 409, headers: NO_STORE })
        }
      } finally {
        observation[Symbol.dispose]()
      }

      const newSessionId = `session-${randomUUID()}`
      const meta: { readonly cwd: string; readonly agentPreset?: string } = {
        cwd,
        ...(agentPreset === undefined ? {} : { agentPreset }),
      }
      const data = await deps.sessionData.create(newSessionId, meta, {
        seed: buildSeedEvents(built.tuples, Date.now()),
      })
      try {
        deps.sessions.prepare(data, { mode: 'create' })
        await data.flush()
      } catch (error) {
        await data.close().catch(() => {})
        throw error
      }
      await data.close()

      if (workspace !== undefined) {
        await workspace.attachSession(newSessionId)
      }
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
        sourceTokens: built.sourceTokens,
        distilledTokens: built.distilledTokens,
        keptTools: built.keptTools,
        foldedTools: built.foldedTools,
        droppedTools: built.droppedTools,
      }
      return Response.json(response, { status: 201, headers: NO_STORE })
    } catch (error: unknown) {
      if (signal.aborted) return new Response(null, { status: 503, headers: NO_STORE })
      if (errorCodeOf(error) === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        return Response.json({ error: 'session-not-found' }, { status: 404, headers: NO_STORE })
      }
      return Response.json(
        { error: 'create-failed', detail: error instanceof Error ? error.message : String(error) },
        { status: 500, headers: NO_STORE },
      )
    }
  }

  return {
    handlePreview,
    handlePreviewSession,
    handleCreate,
    isPreviewSession: pool.isPreviewSession,
    disposePreviews: pool.releaseAll,
  }
}
