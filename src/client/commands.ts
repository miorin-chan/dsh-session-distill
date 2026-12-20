/**
 * Registers the localized `/distill` client action command via `commandUi`.
 *
 * @module @miorin/dsh-session-distill/client/commands
 */

import type { CommandUiContract } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DistillT } from './locales.js'

export const DISTILL_COMMAND_NAME = 'distill'

export interface DistillCommandDeps {
  readonly commandUi: Pick<CommandUiContract, 'register' | 'dismiss'>
  readonly t: DistillT
  readonly icon: () => unknown
  readonly isAvailable: (sessionId: SessionId) => boolean
  readonly onOpen: (sessionId: SessionId) => void
}

/**
 * Register `/distill` as a client action command and return its disposer.
 * Dismisses any open popup state when unloaded.
 */
export function registerDistillCommand(deps: DistillCommandDeps): () => void {
  const dispose = deps.commandUi.register({
    name: DISTILL_COMMAND_NAME,
    icon: deps.icon as Parameters<CommandUiContract['register']>[0]['icon'],
    label: () => deps.t('commandLabel'),
    description: () => deps.t('commandDescription'),
    available: ({ sessionId }) => deps.isAvailable(sessionId),
    ui: {
      kind: 'action',
      run: ({ sessionId }) => {
        deps.onOpen(sessionId)
      },
    },
  })
  return () => {
    deps.commandUi.dismiss?.(DISTILL_COMMAND_NAME)
    dispose()
  }
}
