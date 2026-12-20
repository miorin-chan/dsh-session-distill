/**
 * Host route handlers for `@miorin/dsh-session-distill`.
 *
 * Exposes:
 * - `GET /api/dsh-session-distill/preview` — read-only observation returning
 *   per-turn previews and deterministic token estimates across all 3 tiers.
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
  type RawSessionEvent,
} from './distill-engine.js'
import {
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  parseCreateRequest,
  parsePreviewParams,
  type DistillCreateResponse,
} from './distill-protocol.js'

export { DISTILL_CREATE_PATH, DISTILL_PREVIEW_PATH }

const NO_STORE = { 'Cache-Control': 'private, no-store' } as const

export interface NativeSessionDataHandle {
  flush(): Promise<void>
  close(): Promise<void>
}

export interface NativeSessionLike {
  readonly id: string
  append(events: readonly unknown[]): readonly unknown[]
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
    create(sessionId: string, meta: { readonly cwd: string; readonly agentPreset?: string }): Promise<NativeSessionDataHandle>
  }
  readonly sessions: {
    prepare(data: NativeSessionDataHandle, options: { readonly mode: 'create' }): NativeSessionLike
    enter(session: NativeSessionLike): () => void
    announce(session: NativeSessionLike): void
    flush(session: NativeSessionLike): Promise<void>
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

/** Build Host route handlers for read-only preview and distilled session creation. */
export function createDistillHostHandlers(deps: DistillHostDeps) {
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
      const data = await deps.sessionData.create(newSessionId, meta)
      let detach: (() => void) | undefined
      let closed = false
      try {
        const session = deps.sessions.prepare(data, { mode: 'create' })
        await data.flush()
        detach = deps.sessions.enter(session)
        deps.sessions.announce(session)
        session.append(built.tuples)
        await deps.sessions.flush(session)
        await data.close()
        closed = true
        detach()
        detach = undefined
      } finally {
        if (!closed) {
          await data.close().catch(() => {})
        }
        detach?.()
      }

      if (workspace !== undefined) {
        await workspace.attachSession(newSessionId)
      }
      if (typeof deps.sessionController?.resolveAgent === 'function') {
        await deps.sessionController.resolveAgent(newSessionId)
      }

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

  return { handlePreview, handleCreate }
}
