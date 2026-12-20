/**
 * Client half of `@miorin/dsh-session-distill`.
 *
 * Contributes:
 * 1. `conversation.chat.assistant-actions` list button (beside Fork and
 *    `dsh-session-mention`) opening the preview modal pre-selected to that turn.
 * 2. Localized `/distill` client action command via `commandUi`.
 * 3. Shared `shell.overlay` modal host so both triggers reuse the same dialog
 *    (including inside ACP-owned conversations and read-only archived views).
 *
 * @module @miorin/dsh-session-distill/client
 */

import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { CommandUiContract } from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { registerDistillCommand } from './commands.js'
import { DistillModal, type DistillModalRequest } from './distill-modal.js'
import { DISTILL_NS, distillLabels } from './locales.js'

const ASSISTANT_ACTIONS_SLOT = 'conversation.chat.assistant-actions'
const OVERLAY_SLOT = 'shell.overlay'

function DistillIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 3.25h11L9.25 7.9v3.6l-2.5 1.25V7.9L2.5 3.25Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <path d="M5 5.25h6" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
    </svg>
  )
}

const DISTILL_STYLES = `
.dsh-session-distill-btn {
  --size: calc(28px + var(--dsh-content-font-delta, 0px));
  position: relative;
  display: inline-grid;
  place-items: center;
  width: var(--size);
  height: var(--size);
  padding: 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  cursor: pointer;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-session-distill-btn svg {
  width: calc(var(--size) - 12px);
  height: calc(var(--size) - 12px);
}
@media (hover: hover) {
  .dsh-session-distill-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh-session-distill-btn:active {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh-session-distill-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

.dsh-distill-modal {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  width: min(640px, calc(100vw - 64px));
  container-type: inline-size;
}
.dsh-distill-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
}
.dsh-distill-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-distill-turn-field {
  align-items: flex-end;
}
.dsh-distill-label {
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh-distill-tier-desc {
  margin: -4px 0 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-distill-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, transparent);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
}
.dsh-distill-stat-primary {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-distill-stat-pill {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-distill-stat-pill[data-saved='true'] {
  color: var(--dsw-alias-state-business-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
}
.dsh-distill-stat-muted {
  color: var(--dsw-alias-label-tertiary);
}
.dsh-distill-stat-warn {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh-distill-preview-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-distill-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dsh-distill-muted {
  color: var(--dsw-alias-label-tertiary);
  font-weight: 400;
}
.dsh-distill-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: min(44vh, 320px);
  overflow-y: auto;
  padding: 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-base);
}
.dsh-distill-turn {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-distill-turn + .dsh-distill-turn {
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l1);
}
.dsh-distill-turn-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-distill-items {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.dsh-distill-item {
  display: grid;
  grid-template-columns: minmax(96px, auto) minmax(0, 1fr);
  gap: 8px;
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-distill-item-badge {
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-distill-item[data-role='problem'] .dsh-distill-item-badge {
  color: var(--dsw-alias-state-warn-primary);
}
.dsh-distill-item[data-role='user'] .dsh-distill-item-badge {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.dsh-distill-item-text {
  overflow-wrap: anywhere;
  min-width: 0;
}
.dsh-distill-state,
.dsh-distill-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 18px 8px;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-distill-empty {
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.dsh-distill-empty p {
  margin: 0;
}
.dsh-distill-error {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 6px);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220, 38, 38, 0.08));
}
.dsh-distill-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
}
.dsh-distill-source-note {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-distill-footer-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
@container (max-width: 480px) {
  .dsh-distill-turn-field {
    align-items: flex-start;
  }
  .dsh-distill-item {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
}
`

interface ModalController {
  open(request: DistillModalRequest): void
  close(): void
  subscribe(listener: () => void): () => void
  current(): DistillModalRequest | undefined
}

function createModalController(): ModalController {
  let active: DistillModalRequest | undefined
  const listeners = new Set<() => void>()
  const emit = (): void => {
    for (const listener of listeners) listener()
  }
  return {
    open(request) {
      active = request
      emit()
    },
    close() {
      if (active === undefined) return
      active = undefined
      emit()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    current() {
      return active
    },
  }
}

export const inject = ['locale', 'slots']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(DISTILL_NS, distillLabels), 'dsh-session-distill: translations')

  const controller = createModalController()
  const readOptional = <T,>(name: string): T | undefined =>
    (ctx as { get?: (key: string) => unknown }).get?.(name) as T | undefined

  const getLocale = (): string => {
    const snap = (ctx.locale as { getSnapshot?: () => { readonly current?: string; readonly locale?: string } }).getSnapshot?.()
    return snap?.current ?? snap?.locale ?? (typeof document !== 'undefined' ? document.documentElement.lang || 'en' : 'en')
  }

  const isSubagent = (sessionId: SessionId): boolean => {
    const sessions = readOptional<{ subagentAddress?: (id: SessionId) => unknown }>('sessions')
    return Boolean(sessions?.subagentAddress?.(sessionId))
  }

  const openCreatedSession = async (newSessionId: string): Promise<void> => {
    controller.close()
    const sessions = readOptional<ISessions>('sessions')
    if (sessions !== undefined) {
      await sessions.refresh().catch(() => {})
      if (!sessions.list.getSnapshot().byId[newSessionId as SessionId]) {
        await sessions.refresh().catch(() => {})
      }
    }
    const workspace = readOptional<{ openSession?: (id: SessionId) => void }>('uiWorkspace')
    workspace?.openSession?.(newSessionId as SessionId)
    const layout = readOptional<{ selectPanel?: (panel: null) => void }>('layout')
    layout?.selectPanel?.(null)
  }

  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.head) return () => {}
    const style = document.createElement('style')
    style.dataset.dshSessionDistill = 'true'
    style.textContent = DISTILL_STYLES
    document.head.appendChild(style)
    return () => {
      controller.close()
      style.remove()
    }
  }, 'dsh-session-distill: styles')

  type ActionProps = PropsRuntime<typeof ASSISTANT_ACTIONS_SLOT> & PropsLocale<typeof DISTILL_NS>
  function DistillActionButton(props: ActionProps) {
    const workspace = props.useWorkspaces?.(s => s.items.find(item => item.sessionIds.includes(props.sessionId))?.workspaceId)
    if (isSubagent(props.sessionId)) return null
    return (
      <button
        type="button"
        className="dsh-session-distill-btn"
        data-session-distill-trigger=""
        aria-label={props.t('actionLabel')}
        title={props.t('actionTooltip')}
        onClick={() => {
          controller.open({
            sessionId: props.sessionId,
            ...(props.messageId === undefined ? {} : { anchorMessageId: props.messageId }),
            ...(workspace === undefined ? {} : { workspaceId: workspace }),
          })
        }}
      >
        <DistillIcon />
      </button>
    )
  }

  function DistillOverlayHost({ t }: PropsLocale<typeof DISTILL_NS>) {
    const [request, setRequest] = useState<DistillModalRequest | undefined>(() => controller.current())
    useEffect(() => controller.subscribe(() => setRequest(controller.current())), [])
    if (request === undefined) return null
    return (
      <DistillModal
        request={request}
        locale={getLocale()}
        t={t}
        onClose={() => controller.close()}
        onCreated={result => openCreatedSession(result.sessionId)}
      />
    )
  }

  ctx.effect(() => ctx.slots.inject(ASSISTANT_ACTIONS_SLOT, () => ctx.slots.register({
    name: ASSISTANT_ACTIONS_SLOT,
    id: DISTILL_NS,
    order: 35,
    locale: DISTILL_NS,
  }, DistillActionButton)), 'dsh-session-distill: reply toolbar action')

  ctx.effect(() => ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
    name: OVERLAY_SLOT,
    id: `${DISTILL_NS}-modal`,
    locale: DISTILL_NS,
  }, DistillOverlayHost)), 'dsh-session-distill: modal overlay host')

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commandUi'], scope => {
      const commandUi = (scope as { commandUi?: CommandUiContract }).commandUi
      const t = ctx.locale.bind?.(DISTILL_NS)
      if (commandUi === undefined || t === undefined) return
      scope.effect(() => registerDistillCommand({
        commandUi,
        t,
        icon: DistillIcon,
        isAvailable: sessionId => !isSubagent(sessionId),
        onOpen: sessionId => controller.open({ sessionId }),
      }), 'dsh-session-distill: /distill slash command')
    })
  }
}
