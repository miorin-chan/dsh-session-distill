/**
 * Read-only guard configuration and stage layer arbitration for
 * `@miorin/dsh-session-distill`.
 *
 * Delegates conversation DOM/CSS guarding to `@miorin/dsh-readonly-conversation`
 * (copy-only, hidden native composer/tabs, no third-party opt-in) while keeping
 * stage-level Escape popup arbitration local.
 *
 * @module @miorin/dsh-session-distill/client/controls
 */

import { createReadonlyConversationGuard } from '@miorin/dsh-readonly-conversation'

export interface SessionCatalogLike<
  TId extends string = string,
  TOptions = unknown,
  TRef extends { release(): void } = { release(): void },
> {
  readonly list: {
    getSnapshot(): { readonly byId: Readonly<Record<string, unknown>> }
    subscribe(listener: () => void): () => void
  }
  refresh(): Promise<unknown>
  retain(id: TId, options: TOptions): TRef
}

export const DISTILL_NATIVE_SELECTOR = '.dsh-distill-native'

export const distillGuard = createReadonlyConversationGuard({
  selfPlugin: '@miorin/dsh-session-distill',
  allowBranch: false,
  composer: 'hidden',
  extraReadingControls: ['[data-distill-toggle]'],
})

/** Open native popups/dialogs inside or above the stage that own Escape before the stage does. */
export const OPEN_LAYER =
  '[aria-haspopup][aria-expanded="true"], [popover], dialog, [role="dialog"]:not([data-distill-stage]), [aria-modal="true"], [data-menu-popup]'

export function inLayer(target: EventTarget | null): boolean {
  const el = typeof (target as Partial<Element> | null)?.closest === 'function' ? target as Element : null
  return el?.closest(OPEN_LAYER) != null
}

function isUnknownSessionError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('unknown session')
}

/**
 * Wait for a newly mounted or created session to enter `sessions.list`,
 * preferring the live `api-session/added` WebSocket push over disk scans and
 * retrying `refresh()` past stale single-flight pulls.
 */
export function waitForSessionCatalogEntry<TId extends string>(
  sessions: Pick<SessionCatalogLike<TId>, 'list' | 'refresh'>,
  id: TId,
  signal?: AbortSignal,
  timeoutMs = 4_000,
): Promise<boolean> {
  if (sessions.list.getSnapshot().byId[id]) return Promise.resolve(true)
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))

  return new Promise<boolean>((resolve, reject) => {
    let settled = false
    let refreshing = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: (() => void) | undefined

    const finish = (found: boolean, err?: unknown): void => {
      if (settled) return
      settled = true
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      unsubscribe?.()
      signal?.removeEventListener('abort', onAbort)
      if (err !== undefined) reject(err)
      else resolve(found)
    }

    const checkNow = (): boolean => {
      if (sessions.list.getSnapshot().byId[id]) {
        finish(true)
        return true
      }
      return false
    }

    const scheduleRefresh = (delayMs: number): void => {
      if (settled) return
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        if (settled || checkNow()) return
        if (refreshing) {
          scheduleRefresh(80)
          return
        }
        triggerRefresh()
      }, delayMs)
    }

    const triggerRefresh = (): void => {
      refreshing = true
      void Promise.resolve()
        .then(() => sessions.refresh())
        .catch(() => {})
        .finally(() => {
          refreshing = false
          if (!settled && !checkNow()) scheduleRefresh(80)
        })
    }

    const onAbort = (): void => {
      finish(false, new DOMException('Aborted', 'AbortError'))
    }

    unsubscribe = sessions.list.subscribe(() => {
      checkNow()
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    timeoutTimer = setTimeout(() => {
      finish(Boolean(sessions.list.getSnapshot().byId[id]))
    }, timeoutMs)
    if (!checkNow()) {
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        if (!settled && !checkNow()) triggerRefresh()
      }, 60)
    }
  })
}

/**
 * Retain a session immediately when already known (or in lightweight mocks),
 * waiting on the session catalog push/refresh loop only on `unknown session`.
 */
export async function retainSessionWhenReady<
  TId extends string,
  TOptions,
  TRef extends { release(): void },
>(
  sessions: SessionCatalogLike<NoInfer<TId>, TOptions, TRef>,
  id: TId,
  options: TOptions,
  signal?: AbortSignal,
): Promise<TRef> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  try {
    return sessions.retain(id, options)
  } catch (error) {
    if (!isUnknownSessionError(error)) throw error
  }
  await waitForSessionCatalogEntry(sessions, id, signal)
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  return sessions.retain(id, options)
}

/**
 * Ensure a newly created session is visible to `SessionManager` before calling
 * `uiWorkspace.openSession`, without forcing an eager cold directory scan.
 */
export async function ensureSessionOpenable<TId extends string, TSource>(
  sessions: SessionCatalogLike<NoInfer<TId>, { source: TSource }> | undefined,
  id: TId,
  source: TSource,
): Promise<void> {
  if (sessions === undefined || sessions.list.getSnapshot().byId[id]) return
  try {
    const ref = sessions.retain(id, { source })
    ref.release()
    return
  } catch (error) {
    if (!isUnknownSessionError(error)) return
  }
  await waitForSessionCatalogEntry(sessions, id, undefined, 4_000)
}
