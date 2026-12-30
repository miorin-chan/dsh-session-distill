/**
 * Host half of `@miorin/dsh-session-distill`.
 *
 * Registers authenticated preview and distilled-session creation HTTP routes
 * backed by `sessionQuery`, `sessionData`, and `sessions`.
 *
 * @module @miorin/dsh-session-distill
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-session-query'
import { registerFetchRoutes } from '@miorin/dsh-http-bridge/host'
import {
  createDistillHostHandlers,
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  DISTILL_PREVIEW_SESSION_PATH,
  type DistillHostDeps,
} from '../lib/distill-host.js'

export const inject = [
  'connection',
  'sessionQuery',
  'sessionData',
  'sessions',
  'workspaceRegistry',
  'sessionController',
] satisfies (keyof Context | 'workspaceRegistry')[]

type Injected = (typeof inject)[number]
type PluginContext = Pick<Context, (Injected & keyof Context) | 'effect' | 'get' | 'on'>

function readOptional<K extends Injected & keyof DistillHostDeps>(ctx: PluginContext, name: K) {
  return ctx.get?.(name) as DistillHostDeps[K] | undefined
}

/** Mount preview, ephemeral preview pool, and create endpoints on the Host connection router. */
export function apply(ctx: PluginContext): void {
  const lifetime = new AbortController()
  const {
    handlePreview,
    handlePreviewSession,
    handleCreate,
    isPreviewSession,
    disposePreviews,
  } = createDistillHostHandlers({
    sessionQuery: ctx.sessionQuery,
    sessionData: readOptional(ctx, 'sessionData') as DistillHostDeps['sessionData'],
    sessions: readOptional(ctx, 'sessions') as DistillHostDeps['sessions'],
    workspaceRegistry: readOptional(ctx, 'workspaceRegistry'),
    sessionController: readOptional(ctx, 'sessionController'),
    signal: lifetime.signal,
  })

  ctx.effect(() => {
    const offRoutes = registerFetchRoutes(ctx.connection, [
      {
        path: DISTILL_PREVIEW_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        handle: request => handlePreview(request),
      },
      {
        path: DISTILL_PREVIEW_SESSION_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        handle: request => handlePreviewSession(request),
      },
      {
        path: DISTILL_CREATE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        handle: request => handleCreate(request),
      },
    ], {
      signal: lifetime.signal,
      description: 'dsh-session-distill: host routes',
    })
    const on = (ctx as { on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void }).on
    const offPreStep = typeof on === 'function'
      ? on.call(ctx, 'agent/pre-step', (payload: unknown, next: unknown) => {
        const sessionId = (payload as { agent?: { session?: { id?: string } } })?.agent?.session?.id
        if (typeof sessionId === 'string' && isPreviewSession(sessionId)) {
          return Promise.resolve({ kind: 'reject' })
        }
        return typeof next === 'function' ? (next as () => unknown)() : undefined
      })
      : undefined
    return () => {
      offPreStep?.()
      lifetime.abort()
      disposePreviews()
      return offRoutes()
    }
  }, 'dsh-session-distill: host routes')
}
