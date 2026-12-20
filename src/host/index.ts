/**
 * Host half of `@miorin/dsh-session-distill`.
 *
 * Registers authenticated preview and distilled-session creation HTTP routes
 * backed by `sessionQuery`, `sessionData`, and `sessions`.
 *
 * @module @miorin/dsh-session-distill
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-session-query'
import {
  createDistillHostHandlers,
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  type DistillHostDeps,
} from '../lib/distill-host.js'

export const inject = ['connection', 'sessionQuery', 'sessionData', 'sessions']

function readOptional<T>(ctx: Context, name: string): T | undefined {
  return (ctx as { get?: (key: string) => unknown }).get?.(name) as T | undefined
}

/** Mount preview and create endpoints on the Host connection router. */
export function apply(ctx: Context): void {
  const lifetime = new AbortController()
  const { handlePreview, handleCreate } = createDistillHostHandlers({
    sessionQuery: ctx.sessionQuery,
    sessionData: readOptional(ctx, 'sessionData') as DistillHostDeps['sessionData'],
    sessions: readOptional(ctx, 'sessions') as DistillHostDeps['sessions'],
    workspaceRegistry: readOptional(ctx, 'workspaceRegistry'),
    sessionController: readOptional(ctx, 'sessionController'),
    signal: lifetime.signal,
  })

  ctx.effect(() => {
    const offPreview = ctx.connection.fetch.register({
      path: DISTILL_PREVIEW_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: handlePreview,
    })
    const offCreate = ctx.connection.fetch.register({
      path: DISTILL_CREATE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: handleCreate,
    })
    return () => {
      lifetime.abort()
      offCreate()
      offPreview()
    }
  }, 'dsh-session-distill: host routes')
}
