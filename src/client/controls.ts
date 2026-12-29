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

interface SessionListSource {
  readonly list: {
    getSnapshot(): { readonly byId: Readonly<Record<string, unknown>> }
    subscribe(listener: () => void): () => void
  }
  refresh(): Promise<unknown>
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

/**
 * Wait for `id` to appear in `sessions.list`, resolving immediately on the
 * `api-session/added` push and polling `refresh()` only after a 60ms grace window.
 */
export async function waitForCatalogSession(
  sessions: SessionListSource,
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  if (sessions.list.getSnapshot().byId[id]) return
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const stop = new AbortController()
  const combined = AbortSignal.any([stop.signal, AbortSignal.timeout(4_000), ...(signal ? [signal] : [])])
  let timer: ReturnType<typeof setTimeout> | undefined
  let off: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const check = () => { if (sessions.list.getSnapshot().byId[id]) resolve() }
      const onAbort = () => {
        if (signal?.aborted) reject(new DOMException('Aborted', 'AbortError'))
        else resolve()
      }
      off = sessions.list.subscribe(check)
      combined.addEventListener('abort', onAbort, { once: true })
      const poll = async (): Promise<void> => {
        await sessions.refresh().catch(() => {})
        check()
        if (!combined.aborted) timer = setTimeout(() => { void poll() }, 80)
      }
      timer = setTimeout(() => { void poll() }, 60)
      check()
    })
  } finally {
    stop.abort()
    if (timer !== undefined) clearTimeout(timer)
    off?.()
  }
}

export async function retainWhenCataloged<TId extends string, TOptions, TRef>(
  sessions: SessionListSource & { retain(id: NoInfer<TId>, options: TOptions): TRef },
  id: TId,
  options: TOptions,
  signal?: AbortSignal,
): Promise<TRef> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  try {
    return sessions.retain(id, options)
  } catch (error) {
    if (!(error instanceof Error && error.message.includes('unknown session'))) throw error
  }
  await waitForCatalogSession(sessions, id, signal)
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  return sessions.retain(id, options)
}
