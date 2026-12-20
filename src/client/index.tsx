/**
 * Client half of `@miorin/dsh-session-distill`.
 *
 * Contributes:
 * 1. `conversation.chat.assistant-actions` list button (beside Fork and
 *    `dsh-session-mention`) expanding a full-session-window preview from that turn.
 * 2. Localized `/distill` client action command via `commandUi`.
 * 3. Shared `shell.overlay` stage host rendering an ephemeral in-memory `Session`
 *    through DSH's native `SessionProvider` and `conversation.content` (`embedded`).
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
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { registerDistillCommand } from './commands.js'
import { disallowedControls, SAFE } from './controls.js'
import {
  DISTILL_CONVERSATION_SLOT,
  DistillStage,
  NativeDistillConversation,
  type DistillOriginRect,
  type DistillStageRequest,
} from './distill-stage.js'
import { DISTILL_NS, distillLabels } from './locales.js'
import { isDistillPreviewSessionId } from './modal-helpers.js'

const ASSISTANT_ACTIONS_SLOT = 'conversation.chat.assistant-actions'
const OVERLAY_SLOT = 'shell.overlay'

/**
 * Distill session icon.
 * Shares its lower-right shrunk Fork geometry and >= 2px upper-left clearance
 * with `@miorin/dsh-session-mention`, replacing the opening quotes with a
 * solid beveled funnel so both "start a new session" actions read as a pair.
 */
function DistillIcon({ size, className }: { readonly size?: number; readonly className?: string } = {}) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={className}
      fill="none"
      aria-hidden="true"
    >
      <path
        fill="currentColor"
        d="M.7 1.25c0-.25.2-.45.45-.45h6.3c.25 0 .45.2.45.45 0 .12-.05.24-.14.32L5.05 4.2v2.05a.3.3 0 0 1-.18.27l-.95.43a.25.25 0 0 1-.37-.23V4.2L.84 1.57A.45.45 0 0 1 .7 1.25Z"
      />
      <g stroke="currentColor" strokeLinecap="round">
        <path d="M3.5 9.5H8q1.1 0 2.1-1l2.2-2.1M8 9.5q1.1 0 2.1 1l2.2 2.1" />
        <circle cx="13.25" cy="5.5" r="1.35" />
        <circle cx="13.25" cy="13.5" r="1.35" />
      </g>
    </svg>
  )
}

const vouched = `${SAFE}, ${SAFE} *`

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

/* Keep the macOS collapsed-sidebar expand control clickable above the stage. */
[data-shell-overlay]:has([data-distill-stage]) + [data-shell-leading] {
  z-index: 21;
}

.dsh-distill-stage {
  position: absolute;
  box-sizing: border-box;
  pointer-events: auto;
  overflow: hidden;
  container-type: inline-size;
  color: var(--dsw-alias-label-primary);
}
.dsh-distill-surface {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
  will-change: clip-path, opacity;
  transition:
    clip-path 280ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 220ms ease;
}
.dsh-distill-stage[data-distill-motion='closing'] .dsh-distill-surface {
  transition:
    clip-path 200ms cubic-bezier(0.4, 0, 0.2, 1),
    opacity 180ms ease;
}
.dsh-distill-stage[data-distill-motion='open'] .dsh-distill-surface,
.dsh-distill-stage[data-distill-motion='open'] .dsh-distill-inner {
  will-change: auto;
  transition: none;
}
.dsh-distill-inner {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  height: 100%;
  transform-origin: center center;
  transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1);
}
.dsh-distill-stage[data-distill-motion='closing'] .dsh-distill-inner {
  transition: transform 200ms cubic-bezier(0.4, 0, 0.2, 1);
}
@media (prefers-reduced-motion: reduce) {
  .dsh-distill-surface,
  .dsh-distill-inner {
    transition: none !important;
  }
}

.dsh-distill-header {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
  min-height: 50px;
  box-sizing: border-box;
  padding: 10px 28px 10px 20px;
  padding-inline-start: max(20px, var(--dsh-frame-leading-clearance, 0px));
  border-bottom: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-base);
}
.dsh-distill-back {
  width: 28px;
  padding: 0;
  flex: none;
  -webkit-app-region: no-drag;
}
.dsh-distill-title-input {
  flex: 1;
  min-width: 0;
  max-width: 560px;
  height: 30px;
  margin: 0;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 15px;
  font-weight: 500;
  line-height: 28px;
  text-overflow: ellipsis;
  -webkit-app-region: no-drag;
  transition: background 120ms ease, border-color 120ms ease;
}
@media (hover: hover) {
  .dsh-distill-title-input:hover:enabled {
    background: var(--dsw-alias-interactive-bg-hover);
    border-color: var(--dsw-alias-border-l2);
  }
}
.dsh-distill-title-input:focus-visible {
  outline: none;
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-base));
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh-distill-title-input:disabled {
  color: var(--dsw-alias-label-tertiary);
}
.dsh-distill-header-trail {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  white-space: nowrap;
  -webkit-app-region: no-drag;
}
.dsh-distill-updating {
  display: inline-flex;
  align-items: center;
}

.dsh-distill-transcript {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.dsh-distill-note,
.dsh-distill-empty {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: auto;
  padding: 24px;
  text-align: center;
  font-size: 14px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-distill-empty {
  flex-direction: column;
  gap: 6px;
}
.dsh-distill-empty p {
  margin: 0;
}
.dsh-distill-muted {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}

/* Embedded native ChatView styling & read-only guard. */
.dsh-distill-native {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  user-select: text;
  -webkit-user-select: text;
}
.dsh-distill-native [data-conversation-content] {
  --dsh-conversation-column-width: 100cqi;
  --dsh-chat-content-width: min(calc(100% - 32px), var(--dsh-chat-content-width-resolved, 880px));
}
.dsh-distill-native [data-conversation-scroll] {
  overscroll-behavior: contain;
  padding-bottom: 12px;
}
.dsh-distill-native [data-text-interaction-surface],
.dsh-distill-native [data-conversation-tabs],
.dsh-distill-native [data-composer-card],
.dsh-distill-native [data-composer-dock],
.dsh-distill-native :is(form, textarea, input:not([type="checkbox"]), [contenteditable="true"]):not(${vouched}) {
  display: none !important;
}
.dsh-distill-native [data-slot="conversation.composer"] > [data-chain-overlay-fallback] {
  display: contents !important;
}
.dsh-distill-native [data-slot="conversation.composer"] > :not([data-chain-overlay-fallback]) {
  display: none !important;
}
.dsh-distill-native [data-clock] :is(button, [role="button"]):not(${vouched}) {
  display: none !important;
}
:is(${disallowedControls}) {
  cursor: default;
  interactivity: inert;
}
:is(${disallowedControls}):is(button, [role="button"]) {
  opacity: 0.55;
}

/* Native bottom Distill Control Card matching InputBar width, surface, and elevation. */
.dsh-distill-dock-seat {
  display: flex;
  flex: none;
  flex-direction: column;
  align-items: center;
  padding: 6px 16px 14px;
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--dsw-alias-bg-base) 0%, transparent) 0px,
    var(--dsw-alias-bg-base) 16px
  );
  container-type: inline-size;
}
.dsh-distill-dock-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: min(100%, calc(clamp(680px, 64cqi, 880px) + 32px));
  padding: 10px 14px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-panel, 16px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-base));
  box-shadow: var(--dsw-elevation-soft);
}
.dsh-distill-dock-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.dsh-distill-dock-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dsh-distill-dock-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex: none;
}
.dsh-distill-dock-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  font-size: 12px;
  line-height: 18px;
}
.dsh-distill-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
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
.dsh-distill-tier-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-distill-error {
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm, 6px);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220, 38, 38, 0.08));
}

@container (max-width: 600px) {
  .dsh-distill-header {
    padding-inline-end: 12px;
    gap: 6px;
  }
  .dsh-distill-header-trail {
    display: none;
  }
  .dsh-distill-dock-seat {
    padding: 4px 8px 10px;
  }
  .dsh-distill-dock-card {
    padding: 8px 10px;
    gap: 6px;
  }
  .dsh-distill-dock-controls {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }
  .dsh-distill-dock-left {
    justify-content: space-between;
  }
  .dsh-distill-dock-actions {
    margin-left: 0;
    justify-content: flex-end;
  }
}
`

interface StageController {
  open(request: DistillStageRequest): void
  close(): void
  subscribe(listener: () => void): () => void
  current(): DistillStageRequest | undefined
}

function createStageController(): StageController {
  let active: DistillStageRequest | undefined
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

function rectFromElement(el: Element | null | undefined): DistillOriginRect | undefined {
  if (!el || typeof el.getBoundingClientRect !== 'function') return undefined
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return undefined
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  }
}

export const inject = ['locale', 'slots']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(DISTILL_NS, distillLabels), 'dsh-session-distill: translations')

  const controller = createStageController()
  const readOptional = <T,>(name: string): T | undefined =>
    (ctx as { get?: (key: string) => unknown }).get?.(name) as T | undefined

  const getLocale = (): string => {
    const snap = (ctx.locale as { getSnapshot?: () => { readonly current?: string; readonly locale?: string } }).getSnapshot?.()
    return snap?.current ?? snap?.locale ?? (typeof document !== 'undefined' ? document.documentElement.lang || 'en' : 'en')
  }

  const isUnavailable = (sessionId: SessionId): boolean => {
    if (isDistillPreviewSessionId(sessionId)) return true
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
    if (isUnavailable(props.sessionId)) return null
    return (
      <button
        type="button"
        className="dsh-session-distill-btn"
        data-session-distill-trigger=""
        aria-label={props.t('actionLabel')}
        title={props.t('actionTooltip')}
        onClick={event => {
          const originRect = rectFromElement(event.currentTarget)
          controller.open({
            sessionId: props.sessionId,
            ...(props.messageId === undefined ? {} : { anchorMessageId: props.messageId }),
            ...(workspace === undefined ? {} : { workspaceId: workspace }),
            ...(originRect === undefined ? {} : { originRect }),
          })
        }}
      >
        <DistillIcon />
      </button>
    )
  }

  type OverlayHostProps = PropsLocale<typeof DISTILL_NS> & PropsRenderSlots<typeof DISTILL_CONVERSATION_SLOT>
  function DistillOverlayHost({ t, SessionProvider, renderSlot }: OverlayHostProps) {
    const [request, setRequest] = useState<DistillStageRequest | undefined>(() => controller.current())
    useEffect(() => controller.subscribe(() => setRequest(controller.current())), [])
    if (request === undefined) return null
    return (
      <DistillStage
        request={request}
        locale={getLocale()}
        t={t}
        SessionProvider={SessionProvider}
        renderSlot={renderSlot}
        getSessions={() => readOptional<ISessions>('sessions')}
        getComposerBlocks={() => readOptional<{ blocks?: { storeFor(id: SessionId): { getSnapshot(): unknown }; set(id: SessionId, block: { readonly reason: string } | undefined): void } }>('conversation')?.blocks}
        getLayout={() => readOptional('layout')}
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

  ctx.effect(() => ctx.slots.inject(OVERLAY_SLOT, () => {
    const removeHost = ctx.slots.register({
      name: OVERLAY_SLOT,
      id: `${DISTILL_NS}-modal`,
      locale: DISTILL_NS,
      children: {
        [DISTILL_CONVERSATION_SLOT]: { kind: 'single', scope: 'session' },
      },
    }, DistillOverlayHost)
    const removeConversation = ctx.slots.inject(DISTILL_CONVERSATION_SLOT, () => ctx.slots.register({
      name: DISTILL_CONVERSATION_SLOT,
      locale: DISTILL_NS,
    }, NativeDistillConversation))
    return () => {
      removeConversation()
      removeHost()
    }
  }), 'dsh-session-distill: full-window stage overlay host')

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commandUi'], scope => {
      const commandUi = (scope as { commandUi?: CommandUiContract }).commandUi
      const t = ctx.locale.bind?.(DISTILL_NS)
      if (commandUi === undefined || t === undefined) return
      scope.effect(() => registerDistillCommand({
        commandUi,
        t,
        icon: DistillIcon,
        isAvailable: sessionId => !isUnavailable(sessionId),
        onOpen: sessionId => {
          const originRect = typeof document !== 'undefined' && typeof document.querySelector === 'function'
            ? rectFromElement(document.querySelector('[data-conversation-variant="main"] [data-composer-card], [data-composer-card]'))
            : undefined
          controller.open({
            sessionId,
            ...(originRect === undefined ? {} : { originRect }),
          })
        },
      }), 'dsh-session-distill: /distill slash command')
    })
  }
}
