/**
 * Full-session-window preview stage and native `ChatView` host for
 * `@miorin/dsh-session-distill`.
 *
 * Mounts over `mainPanel` (leaving the left sidebar and rightbar uncovered),
 * smoothly scales from and back to the triggering button or composer center
 * with a single GPU-composited `transform: scale(...)` transition, and renders
 * an ephemeral in-memory `Session` (`origin: 'side'`) through DSH's real
 * `SessionProvider` + `conversation.content` (`embedded`) factory.
 *
 * @module @miorin/dsh-session-distill/client/distill-stage
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { prefersReducedMotion } from '@miorin/dsh-client-micro-ui/media'
import { createPortal } from '@miorin/dsh-client-micro-ui/portal'
import type { ISessions, SessionReference, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { UseChat } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
  SessionProviderComponent,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  Button,
  Checkbox,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconEyeOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  SegmentedControl,
  StateDot,
  Tag,
  Toast,
  Tooltip,
  focusWithoutRing,
  isBehindModal,
  modalSelector,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import { DISTILL_NATIVE_SELECTOR, distillGuard, inLayer, retainSessionWhenReady } from './controls.js'
import {
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  DISTILL_PREVIEW_SESSION_PATH,
  effectiveItemDisposition,
  isTurnEffectivelyIncluded,
  turnOfItemId,
  type DistillCreateResponse,
  type DistillHistoryMode,
  type DistillItemDisposition,
  type DistillItemMeta,
  type DistillLevel,
  type DistillOverrideDisposition,
  type DistillPreviewResponse,
  type DistillPreviewSessionResponse,
  type DistillSelection,
  type DistillTurnPreview,
} from '../lib/distill-protocol.js'
import { DISTILL_NS, type DistillT } from './locales.js'

export const DISTILL_CONVERSATION_SLOT = 'dshSessionDistill.conversation'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { [DISTILL_NS]: unknown }
}

export interface DistillNodeTargets {
  readonly itemId?: string
  readonly inlineThinkId?: string
}

export interface DistillInlineBindings {
  readonly showOmitted: boolean
  readonly previewTurns: readonly number[]
  readonly isTurnIncluded: (sourceTurn: number) => boolean
  readonly itemDisposition: (sourceTurn: number, itemId: string) => DistillItemDisposition | undefined
  readonly resolveNodeItemId: (
    sourceTurn: number,
    flowKind: string,
    groupPart: string | undefined,
    node: { readonly id?: string; readonly data?: unknown } | undefined,
  ) => DistillNodeTargets
  readonly onToggleTurn: (sourceTurn: number) => void
  readonly onToggleItem: (sourceTurn: number, itemId: string) => void
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    [DISTILL_CONVERSATION_SLOT]: {
      kind: 'single'
      scope: 'session'
      owner: { target: SessionId; failure: ReactNode; bindings?: DistillInlineBindings }
    }
  }
}

export interface DistillOriginRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface DistillStageRequest {
  readonly sessionId: string
  readonly anchorMessageId?: string
  readonly workspaceId?: string
  readonly originRect?: DistillOriginRect
}

interface ComposerBlockLike {
  readonly reason: string
}

interface ComposerBlocksLike {
  storeFor(id: SessionId): { getSnapshot(): unknown }
  set(id: SessionId, block: ComposerBlockLike | undefined): void
}

interface LayoutLike {
  readonly panelInfo?: {
    getSnapshot(): { readonly activePanelId: string | null }
    subscribe(listener: () => void): () => void
  }
}

export interface DistillStageProps {
  readonly request: DistillStageRequest
  readonly locale: string
  readonly t: DistillT
  readonly SessionProvider: SessionProviderComponent
  readonly renderSlot: PropsRenderSlots<typeof DISTILL_CONVERSATION_SLOT>['renderSlot']
  readonly getSessions: () => ISessions | undefined
  readonly getComposerBlocks: () => ComposerBlocksLike | undefined
  readonly getLayout: () => LayoutLike | undefined
  readonly onClose: () => void
  readonly onCreated: (result: DistillCreateResponse) => Promise<void> | void
}

interface StageRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly viewportLeft: number
  readonly viewportTop: number
  readonly userWidth?: string
}

interface SubmitErrorToast {
  readonly seq: number
  readonly text: string
}

interface DisplayedPreview {
  readonly id: SessionId
  readonly reference: SessionReference
  readonly block: ComposerBlockLike | undefined
}

function Chat({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', { view: 'chat' })
}

interface RowPortalDescriptor {
  readonly key: string
  readonly target: Element
  readonly sourceTurn: number
  readonly turnIncluded: boolean
  readonly isTurnLead: boolean
  readonly itemId?: string
  readonly disp?: DistillItemDisposition
}

const TOOL_ITEM_ID_PREFIX_RE = /^(t[1-9]\d*:tool:[1-9]\d*)/
const NON_ITEM_FLOW_KINDS = new Set(['turn-process', 'turn-tail'])

/** Map a rendered ChatView node back to its deterministic distill item ID(s). */
export function resolveDistillNodeTargets(
  turn: DistillTurnPreview | undefined,
  flowKind: string,
  groupPart: string | undefined,
  node: { readonly id?: string; readonly data?: unknown } | undefined,
): DistillNodeTargets {
  const items = turn?.items
  if (turn === undefined || items === undefined || items.length === 0) return {}
  const sourceTurn = turn.turn
  const hasItem = (id: string): boolean => items.some(item => item.id === id)

  if (flowKind === 'user' || flowKind === 'steering' || flowKind === 'context' || flowKind === 'turn-trigger') {
    return typeof node?.id === 'string' && hasItem(node.id) ? { itemId: node.id } : {}
  }
  if (flowKind === 'compaction') {
    const id = `t${sourceTurn}:in:1`
    return hasItem(id) ? { itemId: id } : {}
  }
  if (flowKind === 'tool-call') {
    const root = (node?.data as { readonly root?: { readonly callId?: string } } | undefined)?.root
    const callId = typeof root?.callId === 'string' ? root.callId : node?.id
    if (typeof callId !== 'string') return {}
    const exact = items.find(item => item.id.startsWith(`t${sourceTurn}:tool:`) && (item.ref === callId || item.id === callId))
    if (exact !== undefined) return { itemId: exact.id }
    const prefixed = callId.match(TOOL_ITEM_ID_PREFIX_RE)
    return prefixed !== null && hasItem(prefixed[1]!) ? { itemId: prefixed[1]! } : {}
  }
  if (flowKind === 'assistant-step') {
    const thinkId = `t${sourceTurn}:think`
    const hasThink = hasItem(thinkId)
    const data = node?.data as {
      readonly blocks?: readonly { readonly kind?: string; readonly text?: string }[]
      readonly finalNode?: { readonly messageId?: string }
    } | undefined
    const blocks = Array.isArray(data?.blocks) ? data.blocks : []
    const hasReasoningBlock = blocks.some(block => block.kind === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '')
    const hasContentBlock = blocks.some(block => block.kind !== 'reasoning' && block.kind !== 'tool-call')
    if (groupPart === 'reasoning' || (!hasContentBlock && hasReasoningBlock)) {
      return hasThink ? { itemId: thinkId } : {}
    }
    const messageId = data?.finalNode?.messageId ?? node?.id
    const outItem = typeof messageId === 'string'
      ? items.find(item => item.id.startsWith(`t${sourceTurn}:out:`) && (item.ref === messageId || item.id === messageId))
      : undefined
    const inlineThinkId = groupPart === undefined && hasThink && hasReasoningBlock ? thinkId : undefined
    return {
      ...(outItem === undefined ? {} : { itemId: outItem.id }),
      ...(inlineThinkId === undefined ? {} : { inlineThinkId }),
    }
  }
  return {}
}

function samePortals(left: readonly RowPortalDescriptor[], right: readonly RowPortalDescriptor[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!
    const b = right[i]!
    if (
      a.key !== b.key
      || a.target !== b.target
      || a.sourceTurn !== b.sourceTurn
      || a.turnIncluded !== b.turnIncluded
      || a.isTurnLead !== b.isTurnLead
      || a.itemId !== b.itemId
      || a.disp !== b.disp
    ) return false
  }
  return true
}

function isDistillControlNode(node: Node): boolean {
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement
  return el !== null && typeof el.closest === 'function' && el.closest('.dsh-distill-row-controls') !== null
}

function DistillInlineControls({
  root,
  useChat,
  bindings,
  t,
}: {
  readonly root: HTMLDivElement
  readonly useChat: UseChat
  readonly bindings: DistillInlineBindings
  readonly t: DistillT
}) {
  const chatSnapshot = useChat(snapshot => snapshot)
  const nodeStore = chatSnapshot?.nodes
  const [portals, setPortals] = useState<readonly RowPortalDescriptor[]>([])

  useLayoutEffect(() => {
    if (typeof root.querySelectorAll !== 'function') return
    const markedRows = new Set<Element>()
    const markedThink = new Set<Element>()

    const scan = (): void => {
      const next: RowPortalDescriptor[] = []
      const seenTurns = new Set<number>()
      const stillMarkedRows = new Set<Element>()
      const stillMarkedThink = new Set<Element>()

      for (const el of root.querySelectorAll<HTMLElement>('[data-chat-turn]')) {
        const emittedTurn = Number(el.dataset.chatTurn)
        const sourceTurn = Number.isSafeInteger(emittedTurn) && emittedTurn >= 1
          ? bindings.previewTurns[emittedTurn - 1]
          : undefined
        if (sourceTurn === undefined) continue

        const turnIncluded = bindings.isTurnIncluded(sourceTurn)
        if (turnIncluded) el.removeAttribute('data-distill-turn-off')
        else {
          el.setAttribute('data-distill-turn-off', '')
          stillMarkedRows.add(el)
          markedRows.add(el)
        }

        const nodeKey = el.dataset.chatNodeKey
        if (!nodeKey) continue
        const flowKind = el.dataset.chatFlowKind ?? ''
        if (NON_ITEM_FLOW_KINDS.has(flowKind)) {
          el.removeAttribute('data-distill-disp')
          el.removeAttribute('data-distill-row')
          continue
        }
        const groupPart = el.dataset.chatGroupPart || undefined
        const node = nodeStore?.get(nodeKey) as { readonly id?: string; readonly data?: unknown } | undefined
        const { itemId, inlineThinkId } = bindings.resolveNodeItemId(sourceTurn, flowKind, groupPart, node)
        const isTurnLead = !seenTurns.has(sourceTurn) && (itemId !== undefined || flowKind === 'user' || flowKind === 'steering')
        if (isTurnLead) seenTurns.add(sourceTurn)

        const rawDisp = itemId !== undefined ? bindings.itemDisposition(sourceTurn, itemId) : undefined
        const disp = rawDisp === undefined ? undefined : (turnIncluded ? rawDisp : 'drop')
        if (disp !== undefined) {
          el.setAttribute('data-distill-disp', disp)
          stillMarkedRows.add(el)
          markedRows.add(el)
        } else el.removeAttribute('data-distill-disp')

        const hasRowPortal = isTurnLead || itemId !== undefined
        if (hasRowPortal) {
          el.setAttribute('data-distill-row', '')
          stillMarkedRows.add(el)
          markedRows.add(el)
          next.push({
            key: `${nodeKey}:${groupPart ?? ''}`,
            target: el,
            sourceTurn,
            turnIncluded,
            isTurnLead,
            ...(itemId === undefined ? {} : { itemId }),
            ...(disp === undefined ? {} : { disp }),
          })
        } else el.removeAttribute('data-distill-row')

        if (inlineThinkId !== undefined) {
          const thinkWrapper = el.querySelector('[data-disclosure-row]')?.parentElement
          if (thinkWrapper !== null && thinkWrapper !== undefined) {
            const thinkRaw = bindings.itemDisposition(sourceTurn, inlineThinkId)
            const thinkDisp = thinkRaw === undefined ? undefined : (turnIncluded ? thinkRaw : 'drop')
            thinkWrapper.setAttribute('data-distill-think-inline', '')
            if (thinkDisp !== undefined) thinkWrapper.setAttribute('data-distill-disp', thinkDisp)
            stillMarkedThink.add(thinkWrapper)
            markedThink.add(thinkWrapper)
            next.push({
              key: `${nodeKey}:think-inline`,
              target: thinkWrapper,
              sourceTurn,
              turnIncluded,
              isTurnLead: false,
              itemId: inlineThinkId,
              ...(thinkDisp === undefined ? {} : { disp: thinkDisp }),
            })
          }
        }
      }

      for (const stale of markedRows) {
        if (!stillMarkedRows.has(stale)) {
          stale.removeAttribute('data-distill-row')
          stale.removeAttribute('data-distill-disp')
          stale.removeAttribute('data-distill-turn-off')
          markedRows.delete(stale)
        }
      }

      for (const stale of markedThink) {
        if (!stillMarkedThink.has(stale)) {
          stale.removeAttribute('data-distill-think-inline')
          stale.removeAttribute('data-distill-disp')
          markedThink.delete(stale)
        }
      }

      setPortals(prev => (samePortals(prev, next) ? prev : next))
    }

    scan()
    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(records => {
      const onlyControls = records.every(record => {
        const touched = [...record.addedNodes, ...record.removedNodes]
        return touched.length > 0 && touched.every(isDistillControlNode)
      })
      if (!onlyControls) scan()
    })
    observer.observe(root, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      for (const stale of markedRows) {
        stale.removeAttribute('data-distill-row')
        stale.removeAttribute('data-distill-disp')
        stale.removeAttribute('data-distill-turn-off')
      }
      for (const stale of markedThink) {
        stale.removeAttribute('data-distill-think-inline')
        stale.removeAttribute('data-distill-disp')
      }
    }
  }, [bindings, chatSnapshot, root])

  return (
    <>
      {portals.map(portal => {
        const state = portal.disp ?? (portal.turnIncluded ? 'keep' : 'drop')
        return createPortal(
          <span className="dsh-distill-row-controls">
            {portal.isTurnLead ? (
              <button
                type="button"
                className="dsh-distill-pill"
                data-distill-toggle="turn"
                data-distill-state={portal.turnIncluded ? 'keep' : 'drop'}
                aria-pressed={portal.turnIncluded}
                onClick={event => {
                  event.stopPropagation()
                  bindings.onToggleTurn(portal.sourceTurn)
                }}
              >
                {portal.turnIncluded ? <IconCheckOutlineRegular size={11} /> : null}
                <span>{t('turnShort', { turn: portal.sourceTurn })}</span>
              </button>
            ) : null}
            {portal.itemId !== undefined ? (
              <button
                type="button"
                className="dsh-distill-pill"
                data-distill-toggle="item"
                data-distill-item={portal.itemId}
                data-distill-state={state}
                aria-pressed={state === 'keep'}
                aria-label={t('toggleItem')}
                onClick={event => {
                  event.stopPropagation()
                  bindings.onToggleItem(portal.sourceTurn, portal.itemId!)
                }}
              >
                {state === 'keep'
                  ? <IconCheckOutlineRegular size={11} />
                  : state === 'fold'
                    ? <span>{t('foldedBadge')}</span>
                    : <span className="dsh-distill-dot" aria-hidden="true" />}
              </button>
            ) : null}
          </span>,
          portal.target,
          portal.key,
        )
      })}
    </>
  )
}

export function NativeDistillConversation({
  sessionId,
  target,
  failure,
  bindings,
  useSession,
  useChat,
  renderFactorySlot,
  t,
}: PropsRuntime<typeof DISTILL_CONVERSATION_SLOT> & PropsRenderFactories & PropsLocale<typeof DISTILL_NS>) {
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null)
  const state = useSession((snapshot: SessionSnapshot) => snapshot.openState)
  if (sessionId !== target || state === 'error') return failure
  if (state !== 'open') {
    return (
      <div className="dsh-distill-note" role="status">
        <StateDot state="ongoing" />
        <span>{t('loading')}</span>
      </div>
    )
  }
  return (
    <div
      ref={setRootEl}
      className="dsh-distill-native"
      data-show-omitted={bindings?.showOmitted ? '' : undefined}
    >
      {renderFactorySlot('conversation.content', {
        variant: 'embedded',
        phase: 'active',
        hero: false,
        onWorkspaceSelected: async () => {},
      }, { slots: { views: Chat }, fallback: failure })}
      {rootEl !== null && bindings !== undefined && typeof useChat === 'function' ? (
        <DistillInlineControls root={rootEl} useChat={useChat} bindings={bindings} t={t} />
      ) : null}
    </div>
  )
}

const TIER_TEXT_KEYS: Readonly<Record<DistillLevel, {
  readonly label: 'tierOutline' | 'tierSummary' | 'tierDetailed'
  readonly desc: 'tierDescOutline' | 'tierDescSummary' | 'tierDescDetailed'
}>> = {
  outline: { label: 'tierOutline', desc: 'tierDescOutline' },
  summary: { label: 'tierSummary', desc: 'tierDescSummary' },
  detailed: { label: 'tierDetailed', desc: 'tierDescDetailed' },
}

function defaultTitle(sourceTitle: string, level: DistillLevel, t: DistillT): string {
  const base = sourceTitle.trim()
  const suffix = t(TIER_TEXT_KEYS[level].label)
  const combined = base === '' ? suffix : `${base} · ${suffix}`
  return combined.length > 120 ? `${combined.slice(0, 119)}…` : combined
}

function errorKeyOf(code: string | undefined, fallback: 'loadFailed' | 'createFailed'):
  | 'subagentUnsupported'
  | 'emptyTurns'
  | 'emptySelection'
  | 'invalidSelection'
  | 'loadFailed'
  | 'createFailed' {
  if (code === 'subagent-unsupported') return 'subagentUnsupported'
  if (code === 'no-completed-turns') return 'emptyTurns'
  if (code === 'no-selected-items') return 'emptySelection'
  if (code === 'invalid-selection') return 'invalidSelection'
  return fallback
}

function formatHostError(
  t: DistillT,
  payload: { readonly error?: string; readonly detail?: unknown } | undefined,
  fallback: 'loadFailed' | 'createFailed',
): string {
  const base = t(errorKeyOf(payload?.error, fallback))
  const detail = typeof payload?.detail === 'string' ? payload.detail.trim() : ''
  return detail === '' ? base : `${base} (${detail})`
}

function makeTurnPrefixSet(count: number): Set<number> {
  const next = new Set<number>()
  for (let turn = 1; turn <= count; turn += 1) next.add(turn)
  return next
}

function dropTurnOverrides(
  overrides: Readonly<Record<string, DistillOverrideDisposition>>,
  turnNumber: number,
  onlyValue?: DistillOverrideDisposition,
): Record<string, DistillOverrideDisposition> {
  const prefix = `t${turnNumber}:`
  const next: Record<string, DistillOverrideDisposition> = {}
  for (const [key, value] of Object.entries(overrides)) {
    if (key.startsWith(prefix) && (onlyValue === undefined || value === onlyValue)) continue
    next[key] = value
  }
  return next
}

function contiguousPrefixLength(turns: ReadonlySet<number>, totalTurns: number): number | undefined {
  const sorted = [...turns].sort((a, b) => a - b)
  if (sorted.length === 0 || sorted.length > totalTurns) return undefined
  return sorted.every((turn, idx) => turn === idx + 1) ? sorted.length : undefined
}

function serializeSelection(selection: DistillSelection | undefined): string {
  if (selection === undefined) return ''
  const turnsPart = selection.turns === undefined ? '' : selection.turns.join(',')
  const itemsPart = selection.items === undefined
    ? ''
    : Object.entries(selection.items)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, disp]) => `${id}=${disp}`)
      .join(',')
  return `${turnsPart}|${itemsPart}`
}

function readMainUserWidth(): string | undefined {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return undefined
  const mainContent = document.querySelector<HTMLElement>('[data-conversation-variant="main"] [data-conversation-content]')
  const raw = mainContent?.style?.getPropertyValue?.('--dsh-chat-user-width').trim() ?? ''
  return /^\d+(?:\.\d+)?px$/.test(raw) ? raw : undefined
}

function measureStageRect(): StageRect {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { left: 0, top: 0, width: 960, height: 720, viewportLeft: 0, viewportTop: 0 }
  }
  const userWidth = readMainUserWidth()
  const overlay = document.querySelector('[data-shell-overlay]')
  const mainSlot = document.querySelector('[data-slot="main"]')
  const mainPanel = mainSlot?.parentElement ?? mainSlot
  const overlayRect = overlay?.getBoundingClientRect()
  const panelRect = mainPanel?.getBoundingClientRect()
  if (panelRect && panelRect.width > 0 && panelRect.height > 0) {
    const originLeft = overlayRect?.left ?? 0
    const originTop = overlayRect?.top ?? 0
    return {
      left: Math.round(panelRect.left - originLeft),
      top: Math.round(panelRect.top - originTop),
      width: Math.round(panelRect.width),
      height: Math.round(panelRect.height),
      viewportLeft: panelRect.left,
      viewportTop: panelRect.top,
      ...(userWidth === undefined ? {} : { userWidth }),
    }
  }
  return {
    left: 0,
    top: 0,
    width: Math.max(320, window.innerWidth),
    height: Math.max(320, window.innerHeight),
    viewportLeft: 0,
    viewportTop: 0,
    ...(userWidth === undefined ? {} : { userWidth }),
  }
}

function computeScaleOrigin(stage: StageRect, origin: DistillOriginRect | undefined): string {
  if (
    origin === undefined
    || !Number.isFinite(origin.left)
    || !Number.isFinite(origin.top)
    || !Number.isFinite(origin.width)
    || !Number.isFinite(origin.height)
    || origin.width <= 0
    || origin.height <= 0
  ) {
    return '50% 50%'
  }
  const x = Math.round(Math.max(0, Math.min(stage.width, origin.left - stage.viewportLeft + origin.width / 2)))
  const y = Math.round(Math.max(0, Math.min(stage.height, origin.top - stage.viewportTop + origin.height / 2)))
  return `${x}px ${y}px`
}

function mainRetainedSessionId(sessions: ISessions | undefined): string | undefined {
  if (sessions === undefined) return undefined
  const byId = sessions.list.getSnapshot().byId
  return Object.values(byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
}

function releasePreviewOnHost(previewSessionId: string): void {
  void fetchBridge(DISTILL_PREVIEW_SESSION_PATH, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    json: { action: 'release', previewSessionId },
    keepalive: true,
  }).catch(() => {})
}

export function DistillStage({
  request,
  locale,
  t,
  SessionProvider,
  renderSlot,
  getSessions,
  getComposerBlocks,
  getLayout,
  onClose,
  onCreated,
}: DistillStageProps) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errorText, setErrorText] = useState<string | undefined>()
  const [preview, setPreview] = useState<DistillPreviewResponse | undefined>()
  const [level, setLevel] = useState<DistillLevel>('summary')
  const [historyMode, setHistoryMode] = useState<DistillHistoryMode>('transcript')
  const [throughTurn, setThroughTurn] = useState(1)
  const [showOmitted, setShowOmitted] = useState(false)
  const [includedTurns, setIncludedTurns] = useState<ReadonlySet<number>>(() => new Set())
  const [itemOverrides, setItemOverrides] = useState<Readonly<Record<string, DistillOverrideDisposition>>>({})
  const [title, setTitle] = useState('')
  const [titleEdited, setTitleEdited] = useState(false)
  const [turnMenuOpen, setTurnMenuOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [switchingPreview, setSwitchingPreview] = useState(false)
  const [submitError, setSubmitError] = useState<SubmitErrorToast | undefined>()
  const [retryToken, setRetryToken] = useState(0)
  const [displayed, setDisplayed] = useState<DisplayedPreview | undefined>()
  const [stageRect, setStageRect] = useState<StageRect>(() => measureStageRect())
  const [closing, setClosing] = useState(false)

  const stageRef = useRef<HTMLElement>(null)
  const dockCardRef = useRef<HTMLDivElement>(null)
  const aliveRef = useRef(true)
  const creatingRef = useRef(false)
  const closingRef = useRef(false)
  const displayedRef = useRef<DisplayedPreview | undefined>(undefined)
  const updateAbortRef = useRef<AbortController | undefined>(undefined)
  const updateSeqRef = useRef(0)
  const submitErrorSeqRef = useRef(0)
  const mountedKeyRef = useRef<string | undefined>(undefined)
  const initialPanelRef = useRef<string | null>(getLayout()?.panelInfo?.getSnapshot().activePanelId ?? null)
  const initialMainSessionRef = useRef<string | undefined>(mainRetainedSessionId(getSessions()))
  const titleRef = useRef(title)
  titleRef.current = title
  creatingRef.current = creating

  const showSubmitError = useCallback((text: string): void => {
    setSubmitError({ seq: ++submitErrorSeqRef.current, text })
  }, [])

  const clearComposerBlock = useCallback((id: SessionId, block: ComposerBlockLike | undefined): void => {
    if (block === undefined) return
    const blocks = getComposerBlocks()
    if (blocks?.storeFor(id).getSnapshot() === block) {
      blocks.set(id, undefined)
    }
  }, [getComposerBlocks])

  const holdComposerBlock = useCallback((id: SessionId): ComposerBlockLike | undefined => {
    const blocks = getComposerBlocks()
    if (blocks === undefined) return undefined
    if (blocks.storeFor(id).getSnapshot() !== undefined) return undefined
    const block: ComposerBlockLike = { reason: t('sourceNote') }
    blocks.set(id, block)
    return block
  }, [getComposerBlocks, t])

  const disposeDisplayed = useCallback((entry: DisplayedPreview | undefined, releaseHost: boolean): void => {
    if (entry === undefined) return
    clearComposerBlock(entry.id, entry.block)
    entry.reference.release()
    if (releaseHost) releasePreviewOnHost(entry.id)
  }, [clearComposerBlock])

  const swapDisplayed = useCallback((next: DisplayedPreview | undefined, releaseOldHost: boolean): void => {
    const prev = displayedRef.current
    displayedRef.current = next
    setDisplayed(next)
    if (prev !== undefined && prev.id !== next?.id) {
      // Allow React one tick to mount the incoming SessionProvider before
      // withdrawing the previous reference and host session.
      setTimeout(() => {
        disposeDisplayed(prev, releaseOldHost)
      }, 0)
    }
  }, [disposeDisplayed])

  const retainPreviewSession = useCallback(async (
    previewSessionId: string,
    signal: AbortSignal,
  ): Promise<SessionReference> => {
    const sessions = getSessions()
    if (sessions === undefined) {
      throw new Error('sessions service unavailable')
    }
    const id = previewSessionId as SessionId
    const reference = await retainSessionWhenReady(sessions, id, {
      source: DISTILL_NS,
      facets: { conversation: true },
    }, signal)
    try {
      const { session } = await reference.ready
      if (signal.aborted) {
        reference.release()
        throw new DOMException('Aborted', 'AbortError')
      }
      if (session.getSnapshot().openState !== 'open') {
        reference.release()
        throw new Error('preview session failed to open')
      }
      return reference
    } catch (error) {
      reference.release()
      throw error
    }
  }, [getSessions])

  const activatePreviewSession = useCallback(async (
    previewSessionId: string,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ): Promise<DisplayedPreview | undefined> => {
    try {
      const reference = await retainPreviewSession(previewSessionId, signal)
      if (!isCurrent()) {
        reference.release()
        releasePreviewOnHost(previewSessionId)
        return undefined
      }
      return {
        id: previewSessionId as SessionId,
        reference,
        block: holdComposerBlock(previewSessionId as SessionId),
      }
    } catch (error) {
      releasePreviewOnHost(previewSessionId)
      throw error
    }
  }, [holdComposerBlock, retainPreviewSession])

  const finishCloseImmediate = useCallback((): void => {
    if (closingRef.current) return
    closingRef.current = true
    updateAbortRef.current?.abort()
    onClose()
  }, [onClose])

  const requestClose = useCallback((): void => {
    if (creatingRef.current || closingRef.current) return
    if (prefersReducedMotion()) {
      finishCloseImmediate()
      return
    }
    closingRef.current = true
    updateAbortRef.current?.abort()
    setClosing(true)
  }, [finishCloseImmediate])

  // Track exact mainPanel bounds relative to [data-shell-overlay].
  useLayoutEffect(() => {
    const updateRect = () => {
      const next = measureStageRect()
      setStageRect(prev => (
        prev.left === next.left
          && prev.top === next.top
          && prev.width === next.width
          && prev.height === next.height
          && prev.viewportLeft === next.viewportLeft
          && prev.viewportTop === next.viewportTop
          && prev.userWidth === next.userWidth
          ? prev
          : next
      ))
    }
    updateRect()
    const mainSlot = document.querySelector('[data-slot="main"]')
    const mainPanel = mainSlot?.parentElement ?? mainSlot
    const overlay = document.querySelector('[data-shell-overlay]')
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(updateRect) : undefined
    if (mainPanel) observer?.observe(mainPanel)
    if (overlay) observer?.observe(overlay)
    window.addEventListener('resize', updateRect)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateRect)
    }
  }, [])

  // Bounded fallback in case transform transitionend is skipped (e.g. hidden tab).
  useEffect(() => {
    if (!closing) return
    const timer = setTimeout(onClose, 260)
    return () => { clearTimeout(timer) }
  }, [closing, onClose])

  // Move focus into the stage on entry without a pointer ring, and restore the opener on exit.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (stage === null || typeof document === 'undefined') return
    const previous = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    if (!stage.contains(document.activeElement)) {
      focusWithoutRing(stage, { preventScroll: true })
    }
    return () => {
      const active = document.activeElement
      const insideStageOrBody = active === null || active === document.body || stage.contains(active)
      if (
        insideStageOrBody
        && previous !== null
        && previous.isConnected
        && !previous.closest('[inert], [hidden]')
        && !isBehindModal(previous)
      ) {
        focusWithoutRing(previous, { preventScroll: true })
      }
    }
  }, [])

  // Install native document capture-phase read-only guards while the stage is mounted.
  useEffect(() => distillGuard.mountDocument(DISTILL_NATIVE_SELECTOR), [])

  // Close on Escape (unless creating, composing, or a foreground modal/menu/popover owns Escape).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (turnMenuOpen || creatingRef.current) return
      if (inLayer(event.target)) return
      if (isBehindModal(stageRef.current)) return
      if (
        typeof document !== 'undefined'
        && typeof document.querySelector === 'function'
        && document.querySelector(modalSelector) !== null
      ) {
        return
      }
      event.preventDefault()
      requestClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [requestClose, turnMenuOpen])

  // Close immediately if the user navigates to another panel or main session.
  useEffect(() => {
    const layout = getLayout()
    const sessions = getSessions()
    const unsubs: (() => void)[] = []
    if (layout?.panelInfo) {
      unsubs.push(layout.panelInfo.subscribe(() => {
        if (creatingRef.current || closingRef.current) return
        if (layout.panelInfo!.getSnapshot().activePanelId !== initialPanelRef.current) {
          finishCloseImmediate()
        }
      }))
    }
    if (sessions) {
      unsubs.push(sessions.list.subscribe(() => {
        if (creatingRef.current || closingRef.current) return
        const currentMain = mainRetainedSessionId(sessions)
        if (currentMain !== initialMainSessionRef.current) {
          finishCloseImmediate()
        }
      }))
    }
    return () => {
      for (const off of unsubs) off()
    }
  }, [finishCloseImmediate, getLayout, getSessions])

  // Lifecycle cleanup for any remaining preview session on unmount.
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      updateAbortRef.current?.abort()
      const current = displayedRef.current
      displayedRef.current = undefined
      disposeDisplayed(current, true)
    }
  }, [disposeDisplayed])

  const beginRequest = useCallback(() => {
    updateAbortRef.current?.abort()
    const controller = new AbortController()
    updateAbortRef.current = controller
    const seq = ++updateSeqRef.current
    return {
      controller,
      isCurrent: () => aliveRef.current && !controller.signal.aborted && seq === updateSeqRef.current,
    }
  }, [])

  const fetchPreviewSnapshot = useCallback(async (
    nextLevel: DistillLevel,
    nextMode: DistillHistoryMode,
    signal: AbortSignal,
    isCurrent: () => boolean,
    includeNetworkDetail = false,
  ): Promise<
    | { readonly ok: true; readonly preview: DistillPreviewResponse; readonly entry: DisplayedPreview | undefined }
    | { readonly ok: false; readonly errorText: string }
    | undefined
  > => {
    try {
      const response = await fetchBridge(DISTILL_PREVIEW_PATH, {
        method: 'GET',
        query: {
          sessionId: request.sessionId,
          locale,
          level: nextLevel,
          historyMode: nextMode,
          ...(request.anchorMessageId !== undefined && request.anchorMessageId !== ''
            ? { anchorMessageId: request.anchorMessageId }
            : {}),
        },
        headers: { Accept: 'application/json' },
        signal,
      })
      const payload = await response.json().catch(() => undefined) as Partial<DistillPreviewResponse> & { error?: string; detail?: string } | undefined
      if (!isCurrent()) {
        if (payload?.previewSessionId) releasePreviewOnHost(payload.previewSessionId)
        return undefined
      }
      if (!response.ok || payload === undefined || !Array.isArray(payload.turns)) {
        return { ok: false, errorText: formatHostError(t, payload, 'loadFailed') }
      }
      const next = { ...payload, historyMode: payload.historyMode ?? nextMode } as DistillPreviewResponse
      let entry: DisplayedPreview | undefined
      if (next.totalTurns > 0 && typeof next.previewSessionId === 'string') {
        entry = await activatePreviewSession(next.previewSessionId, signal, isCurrent)
        if (entry === undefined) return undefined
      }
      return { ok: true, preview: next, entry }
    } catch (error) {
      if (!isCurrent()) return undefined
      return {
        ok: false,
        errorText: includeNetworkDetail && error instanceof Error ? `${t('loadFailed')} (${error.message})` : t('loadFailed'),
      }
    }
  }, [activatePreviewSession, locale, request.anchorMessageId, request.sessionId, t])

  // Initial load: fetch preview metadata and mount initial ephemeral native session.
  useEffect(() => {
    const { controller, isCurrent } = beginRequest()
    setPhase('loading')
    setErrorText(undefined)
    setSubmitError(undefined)
    setTitleEdited(false)
    setHistoryMode('transcript')
    setSwitchingPreview(false)
    mountedKeyRef.current = undefined
    void fetchPreviewSnapshot('summary', 'transcript', controller.signal, isCurrent, true).then(result => {
      if (result === undefined) return
      if (!result.ok) {
        setErrorText(result.errorText)
        setPhase('error')
        return
      }
      const { preview: next, entry } = result
      const initialTurn = next.previewThroughTurn ?? (next.defaultThroughTurn || next.totalTurns || 1)
      const initialLevel = next.previewLevel ?? 'summary'
      mountedKeyRef.current = `${next.historyMode}:${initialLevel}:${initialTurn}:`
      setPreview(next)
      setLevel(initialLevel)
      setHistoryMode(next.historyMode)
      setThroughTurn(initialTurn)
      setShowOmitted(false)
      setIncludedTurns(next.totalTurns > 0 ? makeTurnPrefixSet(initialTurn) : new Set())
      setItemOverrides({})
      setTitle(defaultTitle(next.sourceTitle, initialLevel, t))
      if (entry !== undefined) swapDisplayed(entry, true)
      setPhase('ready')
    })
    return () => { controller.abort() }
  }, [beginRequest, fetchPreviewSnapshot, retryToken, swapDisplayed, t])

  // Switch between full transcript distillation and compacted-history folding.
  const handleHistoryModeChange = (nextMode: DistillHistoryMode): void => {
    if (creatingRef.current || nextMode === historyMode) return
    const { controller, isCurrent } = beginRequest()
    setTurnMenuOpen(false)
    setSwitchingPreview(true)
    setSubmitError(undefined)
    void fetchPreviewSnapshot(level, nextMode, controller.signal, isCurrent).then(result => {
      if (result === undefined) return
      if (!result.ok) {
        showSubmitError(result.errorText)
        setSwitchingPreview(false)
        return
      }
      const { preview: next, entry } = result
      const nextTurn = next.previewThroughTurn ?? (next.defaultThroughTurn || next.totalTurns || 1)
      mountedKeyRef.current = `${nextMode}:${level}:${nextTurn}:`
      setPreview(next)
      setHistoryMode(nextMode)
      setThroughTurn(nextTurn)
      setShowOmitted(false)
      setIncludedTurns(next.totalTurns > 0 ? makeTurnPrefixSet(nextTurn) : new Set())
      setItemOverrides({})
      swapDisplayed(entry, true)
      setSwitchingPreview(false)
    })
  }

  // Keep default title synced until manually edited.
  useEffect(() => {
    if (preview !== undefined && !titleEdited) {
      setTitle(defaultTitle(preview.sourceTitle, level, t))
    }
  }, [level, preview, t, titleEdited])

  const tierOptions = useMemo<readonly SegmentedControlOption<DistillLevel>[]>(() => (
    (['outline', 'summary', 'detailed'] as const).map(value => ({ value, label: t(TIER_TEXT_KEYS[value].label) }))
  ), [t])

  const defaultCutTurn = preview === undefined
    ? 1
    : (preview.defaultThroughTurn || preview.totalTurns || 1)

  const selectionState = useMemo(() => {
    if (preview === undefined || preview.totalTurns === 0) {
      return {
        effectiveTurns: [] as number[],
        effectiveTurnSet: new Set<number>(),
        activeOverrides: {} as Record<string, DistillOverrideDisposition>,
        isDefaultPrefix: true,
        selectionPayload: undefined as DistillSelection | undefined,
        selectionKey: '',
        effectiveThroughTurn: 1,
        manualChangeCount: 0,
      }
    }
    const effectiveTurns: number[] = []
    const itemById = new Map<string, DistillItemMeta>()
    for (const turn of preview.turns) {
      for (const item of turn.items ?? []) itemById.set(item.id, item)
      if (isTurnEffectivelyIncluded(turn, includedTurns, level, itemOverrides)) {
        effectiveTurns.push(turn.turn)
      }
    }
    const effectiveTurnSet = new Set(effectiveTurns)
    const activeOverrides: Record<string, DistillOverrideDisposition> = {}
    for (const [id, disp] of Object.entries(itemOverrides)) {
      const turnNum = turnOfItemId(id)
      const item = itemById.get(id)
      if (turnNum === undefined || item === undefined || !effectiveTurnSet.has(turnNum)) continue
      if (disp !== item.defaults[level]) activeOverrides[id] = disp
    }
    const activeOverrideKeys = Object.keys(activeOverrides)
    const isDefaultPrefix = effectiveTurns.length === throughTurn
      && effectiveTurns.every((turn, idx) => turn === idx + 1)
    const selectionPayload: DistillSelection | undefined =
      effectiveTurns.length === 0 || (isDefaultPrefix && activeOverrideKeys.length === 0)
        ? undefined
        : {
          ...(isDefaultPrefix ? {} : { turns: effectiveTurns }),
          ...(activeOverrideKeys.length === 0 ? {} : { items: activeOverrides }),
        }
    let skippedOrAddedTurns = 0
    for (const turn of preview.turns) {
      const expected = turn.turn <= throughTurn
      const actual = effectiveTurnSet.has(turn.turn)
      if (expected !== actual) skippedOrAddedTurns += 1
    }
    const effectiveThroughTurn = effectiveTurns.length > 0
      ? Math.max(throughTurn, effectiveTurns.at(-1)!)
      : throughTurn
    return {
      effectiveTurns,
      effectiveTurnSet,
      activeOverrides,
      isDefaultPrefix,
      selectionPayload,
      selectionKey: serializeSelection(selectionPayload),
      effectiveThroughTurn,
      manualChangeCount: skippedOrAddedTurns + activeOverrideKeys.length,
    }
  }, [includedTurns, itemOverrides, level, preview, throughTurn])

  // Mount candidate (all turns, detailed) once while showOmitted is active,
  // or the exact distilled session when viewing the clean final result.
  useEffect(() => {
    if (phase !== 'ready' || preview === undefined || preview.totalTurns === 0) return
    if (!showOmitted && selectionState.effectiveTurns.length === 0) {
      updateAbortRef.current?.abort()
      mountedKeyRef.current = undefined
      swapDisplayed(undefined, true)
      setSwitchingPreview(false)
      return
    }
    const conditionKey = showOmitted
      ? `${historyMode}:candidate`
      : `${historyMode}:${level}:${selectionState.effectiveThroughTurn}:${selectionState.selectionKey}`
    if (mountedKeyRef.current === conditionKey && displayedRef.current !== undefined) return
    mountedKeyRef.current = undefined
    const { controller, isCurrent } = beginRequest()
    setSwitchingPreview(true)
    setSubmitError(undefined)

    void fetchBridge(DISTILL_PREVIEW_SESSION_PATH, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
      json: showOmitted
        ? {
          action: 'update',
          sessionId: request.sessionId,
          level: 'detailed',
          throughTurn: preview.totalTurns,
          historyMode,
          ...(titleRef.current.trim() === '' ? {} : { title: titleRef.current.trim() }),
          locale,
        }
        : {
          action: 'update',
          sessionId: request.sessionId,
          level,
          throughTurn: selectionState.effectiveThroughTurn,
          historyMode,
          ...(selectionState.selectionPayload === undefined ? {} : { selection: selectionState.selectionPayload }),
          ...(titleRef.current.trim() === '' ? {} : { title: titleRef.current.trim() }),
          locale,
        },
    }).then(async response => {
      const payload = await response.json().catch(() => undefined) as Partial<DistillPreviewSessionResponse> & { error?: string; detail?: string } | undefined
      if (!isCurrent()) {
        if (payload?.previewSessionId) releasePreviewOnHost(payload.previewSessionId)
        return
      }
      if (!response.ok || payload?.ok !== true || typeof payload.previewSessionId !== 'string') {
        showSubmitError(formatHostError(t, payload, 'loadFailed'))
        setSwitchingPreview(false)
        return
      }
      try {
        const nextEntry = await activatePreviewSession(payload.previewSessionId, controller.signal, isCurrent)
        if (nextEntry === undefined) return
        mountedKeyRef.current = conditionKey
        swapDisplayed(nextEntry, true)
        setSwitchingPreview(false)
      } catch (error) {
        if (!isCurrent()) return
        showSubmitError(error instanceof Error && error.message !== '' ? `${t('loadFailed')} (${error.message})` : t('loadFailed'))
        setSwitchingPreview(false)
      }
    }).catch((error: unknown) => {
      if (!isCurrent()) return
      showSubmitError(error instanceof Error && error.message !== '' ? `${t('loadFailed')} (${error.message})` : t('loadFailed'))
      setSwitchingPreview(false)
    })
  }, [
    activatePreviewSession,
    beginRequest,
    historyMode,
    level,
    locale,
    phase,
    preview,
    request.sessionId,
    selectionState,
    showOmitted,
    showSubmitError,
    swapDisplayed,
    t,
  ])

  const stats = useMemo(() => {
    if (preview === undefined || preview.totalTurns === 0) {
      return { sourceTokens: 0, afterTokens: 0, savedPct: 0, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 }
    }
    const scopeThrough = Math.min(Math.max(1, selectionState.effectiveThroughTurn), preview.totalTurns)
    let sourceTokens = 0
    let afterTokens = 0
    let keptTools = 0
    let foldedTools = 0
    let droppedTools = 0
    let keptProblems = 0
    for (const turn of preview.turns) {
      if (turn.turn > scopeThrough) break
      sourceTokens += turn.sourceTokens
      if (!selectionState.effectiveTurnSet.has(turn.turn)) {
        droppedTools += turn.toolCount
        continue
      }
      const items = turn.items ?? []
      const hasActiveTurnOverride = items.some(item => selectionState.activeOverrides[item.id] !== undefined)
      if (!hasActiveTurnOverride) {
        const tier = turn.tiers[level]
        afterTokens += tier.tokens
        keptTools += tier.keptTools
        foldedTools += tier.foldedTools
        droppedTools += tier.droppedTools
        keptProblems += tier.keptProblems
        continue
      }
      let turnTokens = 0
      let foldedCount = 0
      for (const item of items) {
        const disp = effectiveItemDisposition(item, level, selectionState.activeOverrides)
        if (disp === 'keep') {
          turnTokens += item.tokens
          if (item.id.includes(':tool:')) {
            keptTools += 1
            if (item.problem === true) keptProblems += 1
          }
        } else if (disp === 'fold') {
          foldedCount += 1
          if (item.id.includes(':tool:')) foldedTools += 1
        } else if (item.id.includes(':tool:')) {
          droppedTools += 1
        }
      }
      if (foldedCount > 0) turnTokens += 6 + foldedCount * 4
      afterTokens += Math.min(turn.sourceTokens, turnTokens)
    }
    const savedPct = sourceTokens > 0
      ? Math.max(0, Math.min(100, Math.round((1 - afterTokens / sourceTokens) * 100)))
      : 0
    return { sourceTokens, afterTokens, savedPct, keptTools, foldedTools, droppedTools, keptProblems }
  }, [level, preview, selectionState])

  const handleToggleTurn = useCallback((sourceTurn: number): void => {
    if (creatingRef.current || preview === undefined) return
    const nextIncluded = new Set(includedTurns)
    if (selectionState.effectiveTurnSet.has(sourceTurn)) nextIncluded.delete(sourceTurn)
    else nextIncluded.add(sourceTurn)
    setIncludedTurns(nextIncluded)
    setItemOverrides(dropTurnOverrides(itemOverrides, sourceTurn, 'drop'))
    const prefix = contiguousPrefixLength(nextIncluded, preview.totalTurns)
    if (prefix !== undefined) setThroughTurn(prefix)
  }, [includedTurns, itemOverrides, preview, selectionState.effectiveTurnSet])

  const handleToggleItem = useCallback((sourceTurn: number, itemId: string): void => {
    if (creatingRef.current || preview === undefined) return
    const turn = preview.turns.find(entry => entry.turn === sourceTurn)
    const items = turn?.items ?? []
    const item = items.find(entry => entry.id === itemId)
    if (turn === undefined || item === undefined) return
    if (!selectionState.effectiveTurnSet.has(sourceTurn)) {
      const nextIncluded = new Set(includedTurns)
      nextIncluded.add(sourceTurn)
      const nextOverrides = dropTurnOverrides(itemOverrides, sourceTurn)
      if (item.defaults[level] !== 'keep') nextOverrides[item.id] = 'keep'
      for (const sibling of items) {
        if (sibling.id !== item.id && sibling.defaults[level] !== 'drop') nextOverrides[sibling.id] = 'drop'
      }
      setIncludedTurns(nextIncluded)
      setItemOverrides(nextOverrides)
      return
    }
    const currentDisp = effectiveItemDisposition(item, level, itemOverrides)
    const nextOverrides: Record<string, DistillOverrideDisposition> = { ...itemOverrides }
    if (currentDisp === 'keep') {
      if (item.defaults[level] === 'keep') nextOverrides[item.id] = 'drop'
      else delete nextOverrides[item.id]
    } else if (item.defaults[level] === 'keep') {
      delete nextOverrides[item.id]
    } else {
      nextOverrides[item.id] = 'keep'
    }
    const anyLeft = items.some(entry => effectiveItemDisposition(entry, level, nextOverrides) !== 'drop')
    if (!anyLeft) {
      const nextIncluded = new Set(includedTurns)
      nextIncluded.delete(sourceTurn)
      setIncludedTurns(nextIncluded)
      setItemOverrides(dropTurnOverrides(nextOverrides, sourceTurn, 'drop'))
      return
    }
    setItemOverrides(nextOverrides)
  }, [includedTurns, itemOverrides, level, preview, selectionState.effectiveTurnSet])

  const handleResetSelection = useCallback((): void => {
    if (creatingRef.current || preview === undefined) return
    setThroughTurn(defaultCutTurn)
    setIncludedTurns(makeTurnPrefixSet(defaultCutTurn))
    setItemOverrides({})
  }, [defaultCutTurn, preview])

  const inlineBindings = useMemo<DistillInlineBindings | undefined>(() => {
    if (preview === undefined || preview.totalTurns === 0) return undefined
    const turnByNumber = new Map(preview.turns.map(turn => [turn.turn, turn]))
    const previewTurns = showOmitted
      ? preview.turns.map(turn => turn.turn)
      : selectionState.effectiveTurns
    return {
      showOmitted,
      previewTurns,
      isTurnIncluded: sourceTurn => selectionState.effectiveTurnSet.has(sourceTurn),
      itemDisposition: (sourceTurn, itemId) => {
        const item = turnByNumber.get(sourceTurn)?.items?.find(entry => entry.id === itemId)
        return item === undefined ? undefined : effectiveItemDisposition(item, level, itemOverrides)
      },
      resolveNodeItemId: (sourceTurn, flowKind, groupPart, node) =>
        resolveDistillNodeTargets(turnByNumber.get(sourceTurn), flowKind, groupPart, node),
      onToggleTurn: handleToggleTurn,
      onToggleItem: handleToggleItem,
    }
  }, [handleToggleItem, handleToggleTurn, itemOverrides, level, preview, selectionState, showOmitted])

  const scaleOrigin = useMemo(
    () => computeScaleOrigin(stageRect, request.originRect),
    [request.originRect, stageRect],
  )

  const canCreate = phase === 'ready'
    && preview !== undefined
    && preview.totalTurns > 0
    && selectionState.effectiveTurns.length > 0
    && title.trim() !== ''
    && !creating
    && !switchingPreview

  const handleConfirm = async (): Promise<void> => {
    if (!canCreate || preview === undefined) return
    setCreating(true)
    creatingRef.current = true
    setSubmitError(undefined)
    const activePreviewId = displayedRef.current?.id
    try {
      const response = await fetchBridge(DISTILL_CREATE_PATH, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        json: {
          sessionId: request.sessionId,
          level,
          throughTurn: selectionState.effectiveThroughTurn,
          historyMode,
          ...(selectionState.selectionPayload === undefined ? {} : { selection: selectionState.selectionPayload }),
          title: title.trim(),
          locale,
          ...(request.workspaceId ?? preview.workspaceId
            ? { workspaceId: request.workspaceId ?? preview.workspaceId }
            : {}),
          ...(activePreviewId === undefined ? {} : { previewSessionId: activePreviewId }),
        },
      })
      const payload = await response.json().catch(() => undefined) as Partial<DistillCreateResponse> & { error?: string; detail?: string } | undefined
      if (!aliveRef.current) return
      if (!response.ok || payload?.ok !== true || typeof payload.sessionId !== 'string') {
        showSubmitError(formatHostError(t, payload, 'createFailed'))
        setCreating(false)
        creatingRef.current = false
        return
      }
      const current = displayedRef.current
      displayedRef.current = undefined
      // Host already detached previewSessionId during create; only release client ref here.
      disposeDisplayed(current, false)
      await onCreated(payload as DistillCreateResponse)
    } catch (error) {
      if (!aliveRef.current) return
      showSubmitError(error instanceof Error ? `${t('createFailed')} (${error.message})` : t('createFailed'))
      setCreating(false)
      creatingRef.current = false
    }
  }

  const failureView = (
    <div className="dsh-distill-note" role="alert">
      <span>{errorText ?? t('loadFailed')}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={creating}
        onClick={() => setRetryToken(token => token + 1)}
      >
        {t('retry')}
      </Button>
    </div>
  )

  return (
    <section
      ref={stageRef}
      tabIndex={-1}
      className="dsh-distill-stage"
      data-distill-stage=""
      data-distill-closing={closing ? '' : undefined}
      role="dialog"
      aria-modal="false"
      aria-label={t('modalTitle')}
      style={{
        left: `${stageRect.left}px`,
        top: `${stageRect.top}px`,
        width: `${stageRect.width}px`,
        height: `${stageRect.height}px`,
        transformOrigin: scaleOrigin,
        ...(stageRect.userWidth === undefined ? {} : { '--dsh-chat-user-width': stageRect.userWidth }),
      } as CSSProperties}
      onTransitionEnd={event => {
        if (closing && event.target === event.currentTarget && event.propertyName === 'transform') {
          onClose()
        }
      }}
    >
      <header className="dsh-distill-header" data-window-drag="">
        <Tooltip label={t('back')} side="bottom">
          <Button
            className="dsh-distill-back"
            size="sm"
            data-distill-back=""
            aria-label={t('back')}
            disabled={creating}
            onClick={requestClose}
          >
            <IconChevronLeftOutlineRegular size={16} />
          </Button>
        </Tooltip>
        <input
          id="dsh-distill-title-input"
          className="dsh-distill-title-input"
          type="text"
          value={title}
          maxLength={120}
          disabled={phase !== 'ready' || creating || preview === undefined || preview.totalTurns === 0}
          placeholder={t('titlePlaceholder')}
          aria-label={t('titleLabel')}
          onChange={event => {
            setTitleEdited(true)
            setTitle(event.target.value)
          }}
          onKeyDown={event => {
            if (event.nativeEvent?.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.blur()
            }
          }}
        />
        <div className="dsh-distill-header-trail">
          {switchingPreview ? (
            <span className="dsh-distill-updating" role="status" aria-label={t('updatingPreview')}>
              <StateDot state="ongoing" size={12} />
            </span>
          ) : null}
          <Tag>{t('previewBadge')}</Tag>
        </div>
      </header>

      <div className="dsh-distill-transcript" data-distill-preview="">
        {phase === 'loading' ? (
          <div className="dsh-distill-note" role="status">
            <StateDot state="ongoing" />
            <span>{t('loading')}</span>
          </div>
        ) : phase === 'error' ? (
          failureView
        ) : preview === undefined || preview.totalTurns === 0 ? (
          <div className="dsh-distill-empty" role="status">
            <p>{t('emptyTurns')}</p>
            <p className="dsh-distill-muted">{t('noTurnsHint')}</p>
          </div>
        ) : !showOmitted && selectionState.effectiveTurns.length === 0 ? (
          <div className="dsh-distill-empty" role="status" data-distill-empty-selection="">
            <p>{t('emptySelection')}</p>
            <div className="dsh-distill-empty-actions">
              <Button size="sm" variant="outline" disabled={creating} onClick={() => setShowOmitted(true)}>
                {t('showOmitted')}
              </Button>
              <Button size="sm" variant="outline" disabled={creating} onClick={handleResetSelection}>
                {t('resetSelection')}
              </Button>
            </div>
          </div>
        ) : displayed === undefined ? (
          <div className="dsh-distill-note" role="status">
            <StateDot state="ongoing" />
            <span>{t('loading')}</span>
          </div>
        ) : (
          <SessionProvider key={displayed.id} session={displayed.reference} empty={() => failureView}>
            {renderSlot(
              DISTILL_CONVERSATION_SLOT,
              { target: displayed.id, failure: failureView, ...(inlineBindings === undefined ? {} : { bindings: inlineBindings }) },
              { fallback: failureView },
            )}
          </SessionProvider>
        )}
      </div>

      <div className="dsh-distill-dock-seat">
        <div ref={dockCardRef} className="dsh-distill-dock-card" data-distill-dock="">
          {submitError !== undefined ? (
            <Toast
              key={submitError.seq}
              text={submitError.text}
              icon={<IconWarningOutlineRegular />}
              anchor={dockCardRef.current}
              holdMs={6000}
              onDone={() => {
                setSubmitError(current => (current?.seq === submitError.seq ? undefined : current))
              }}
            />
          ) : null}
          <div className="dsh-distill-dock-controls">
            <div className="dsh-distill-dock-left">
              <SegmentedControl
                id="dsh-distill-tier"
                label={t('tierLabel')}
                value={level}
                options={tierOptions}
                disabled={phase !== 'ready' || preview === undefined || preview.totalTurns === 0 || creating}
                onChange={next => setLevel(next)}
              />
              {preview !== undefined && preview.totalTurns > 0 ? (
                <Menu
                  open={turnMenuOpen}
                  onClose={() => setTurnMenuOpen(false)}
                  side="top"
                  portal
                  autoFocus
                  maxVisibleRows={8}
                  align="start"
                  selectedId={selectionState.isDefaultPrefix && selectionState.effectiveTurns.length > 0 ? String(throughTurn) : undefined}
                  items={preview.turns.map(turn => ({
                    id: String(turn.turn),
                    label: `${t('cutpointOption', { turn: turn.turn, total: preview.totalTurns })} · ${turn.promptExcerpt}`,
                  }))}
                  onSelect={id => {
                    setTurnMenuOpen(false)
                    const parsed = Number(id)
                    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= preview.totalTurns) {
                      setThroughTurn(parsed)
                      setIncludedTurns(makeTurnPrefixSet(parsed))
                    }
                  }}
                  anchor={(
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={creating}
                      aria-haspopup="menu"
                      aria-expanded={turnMenuOpen}
                      data-distill-cutpoint=""
                      onClick={() => setTurnMenuOpen(open => !open)}
                    >
                      <span>
                        {selectionState.isDefaultPrefix && selectionState.effectiveTurns.length > 0
                          ? t('cutpointOption', { turn: throughTurn, total: preview.totalTurns })
                          : t('cutpointCustom', { turns: selectionState.effectiveTurns.length, total: preview.totalTurns })}
                      </span>
                      <IconChevronDownOutlineRegular size={12} />
                    </Button>
                  )}
                />
              ) : null}
              {preview !== undefined && preview.totalTurns > 0 ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={creating || phase !== 'ready'}
                  aria-pressed={showOmitted}
                  data-distill-show-omitted=""
                  data-active={showOmitted ? '' : undefined}
                  onClick={() => setShowOmitted(open => !open)}
                >
                  <IconEyeOutlineRegular size={14} />
                  <span>{t('showOmitted')}</span>
                </Button>
              ) : null}
              {preview !== undefined && preview.totalTurns > 0 && (selectionState.manualChangeCount > 0 || throughTurn !== defaultCutTurn) ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={creating}
                  data-distill-reset=""
                  onClick={handleResetSelection}
                >
                  {t('resetSelection')}
                </Button>
              ) : null}
              {preview?.hasCompaction === true ? (
                <Tooltip label={t('useCompactedHistoryTooltip')} side="top">
                  <span className="dsh-distill-compaction-option" data-distill-compaction-option="">
                    <Checkbox
                      checked={historyMode === 'compacted'}
                      disabled={creating || switchingPreview}
                      label={t('useCompactedHistory')}
                      onChange={checked => {
                        handleHistoryModeChange(checked ? 'compacted' : 'transcript')
                      }}
                    />
                  </span>
                </Tooltip>
              ) : null}
            </div>
            <div className="dsh-distill-dock-actions">
              <Button variant="outline" size="sm" disabled={creating} onClick={requestClose}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-distill-confirm=""
                disabled={!canCreate}
                onClick={() => { void handleConfirm() }}
              >
                {creating ? t('creating') : t('create')}
              </Button>
            </div>
          </div>

          {preview !== undefined && preview.totalTurns > 0 ? (
            <div className="dsh-distill-dock-meta">
              <div className="dsh-distill-stats" data-distill-stats="" data-distill-tier={level}>
                <span className="dsh-distill-stat-primary">
                  {t('statsTokens', { after: stats.afterTokens, before: stats.sourceTokens })}
                </span>
                <Tag tone={stats.savedPct > 0 ? 'info' : 'neutral'}>
                  {t('statsSaved', { percent: stats.savedPct })}
                </Tag>
                <span className="dsh-distill-stat-muted">
                  {t('statsTools', { kept: stats.keptTools, folded: stats.foldedTools, dropped: stats.droppedTools })}
                </span>
                {stats.keptProblems > 0 ? (
                  <span className="dsh-distill-stat-problems">
                    {t('statsProblems', { count: stats.keptProblems })}
                  </span>
                ) : null}
              </div>
              <span className="dsh-distill-tier-desc">{t(TIER_TEXT_KEYS[level].desc)}</span>
            </div>
          ) : (
            <div className="dsh-distill-dock-meta">
              <span className="dsh-distill-tier-desc">{t('sourceNote')}</span>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
