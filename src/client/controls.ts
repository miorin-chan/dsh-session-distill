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
