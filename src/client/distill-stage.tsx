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
import type { ISessions, SessionReference, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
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
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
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
import { DISTILL_SAFE_ATTR, distillPreviewEvents, inLayer } from './controls.js'
import {
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  DISTILL_PREVIEW_SESSION_PATH,
  type DistillCreateResponse,
  type DistillHistoryMode,
  type DistillLevel,
  type DistillPreviewResponse,
  type DistillPreviewSessionResponse,
} from '../lib/distill-protocol.js'
import { DISTILL_NS, type DistillT } from './locales.js'

export const DISTILL_CONVERSATION_SLOT = 'dshSessionDistill.conversation'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { [DISTILL_NS]: unknown }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    [DISTILL_CONVERSATION_SLOT]: {
      kind: 'single'
      scope: 'session'
      owner: { target: SessionId; failure: ReactNode }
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

export function NativeDistillConversation({
  sessionId,
  target,
  failure,
  useSession,
  renderFactorySlot,
  t,
}: PropsRuntime<typeof DISTILL_CONVERSATION_SLOT> & PropsRenderFactories & PropsLocale<typeof DISTILL_NS>) {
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
    <div className="dsh-distill-native" {...distillPreviewEvents}>
      {renderFactorySlot('conversation.content', {
        variant: 'embedded',
        phase: 'active',
        hero: false,
        onWorkspaceSelected: async () => {},
      }, { slots: { views: Chat }, fallback: failure })}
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
  | 'loadFailed'
  | 'createFailed' {
  if (code === 'subagent-unsupported') return 'subagentUnsupported'
  if (code === 'no-completed-turns') return 'emptyTurns'
  return fallback
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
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
  void fetch(DISTILL_PREVIEW_SESSION_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ action: 'release', previewSessionId }),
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
  const mountedConditionRef = useRef<{ level: DistillLevel; throughTurn: number; historyMode: DistillHistoryMode } | undefined>(undefined)
  const initialPanelRef = useRef<string | null>(getLayout()?.panelInfo?.getSnapshot().activePanelId ?? null)
  const initialMainSessionRef = useRef<string | undefined>(mainRetainedSessionId(getSessions()))
  const titleRef = useRef(title)
  const levelRef = useRef(level)
  const historyModeRef = useRef(historyMode)
  titleRef.current = title
  levelRef.current = level
  historyModeRef.current = historyMode
  creatingRef.current = creating

  const showSubmitError = useCallback((text: string): void => {
    setSubmitError({ seq: ++submitErrorSeqRef.current, text })
  }, [])

  const safeAttrs = useMemo(() => ({ [DISTILL_SAFE_ATTR]: '' }), [])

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
    if (!sessions.list.getSnapshot().byId[id]) {
      await sessions.refresh().catch(() => {})
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    if (!sessions.list.getSnapshot().byId[id]) {
      await sessions.refresh().catch(() => {})
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const reference = sessions.retain(id, {
      source: DISTILL_NS,
      facets: { conversation: true },
    })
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

  // Initial load: fetch preview metadata and mount initial ephemeral native session.
  useEffect(() => {
    const controller = new AbortController()
    setPhase('loading')
    setErrorText(undefined)
    setSubmitError(undefined)
    setTitleEdited(false)
    setHistoryMode('transcript')
    setSwitchingPreview(false)
    mountedConditionRef.current = undefined
    const isCurrent = () => aliveRef.current && !controller.signal.aborted
    const params = new URLSearchParams({
      sessionId: request.sessionId,
      locale,
      level: 'summary',
      historyMode: 'transcript',
    })
    if (request.anchorMessageId !== undefined && request.anchorMessageId !== '') {
      params.set('anchorMessageId', request.anchorMessageId)
    }
    void fetch(`${DISTILL_PREVIEW_PATH}?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    }).then(async response => {
      const payload = await response.json().catch(() => undefined) as Partial<DistillPreviewResponse> & { error?: string } | undefined
      if (!isCurrent()) {
        if (payload?.previewSessionId) releasePreviewOnHost(payload.previewSessionId)
        return
      }
      if (!response.ok || payload === undefined || !Array.isArray(payload.turns)) {
        setErrorText(t(errorKeyOf(payload?.error, 'loadFailed')))
        setPhase('error')
        return
      }
      const next = payload as DistillPreviewResponse
      const initialTurn = next.previewThroughTurn ?? (next.defaultThroughTurn || next.totalTurns || 1)
      const initialLevel = next.previewLevel ?? 'summary'
      const initialMode = next.historyMode ?? 'transcript'
      const initialTitle = defaultTitle(next.sourceTitle, initialLevel, t)
      let mounted: DisplayedPreview | undefined
      if (next.totalTurns > 0 && typeof next.previewSessionId === 'string') {
        try {
          mounted = await activatePreviewSession(next.previewSessionId, controller.signal, isCurrent)
          if (mounted === undefined) return
        } catch {
          if (!isCurrent()) return
          setErrorText(t('loadFailed'))
          setPhase('error')
          return
        }
      }
      mountedConditionRef.current = { level: initialLevel, throughTurn: initialTurn, historyMode: initialMode }
      setPreview(next)
      setLevel(initialLevel)
      setHistoryMode(initialMode)
      setThroughTurn(initialTurn)
      setTitle(initialTitle)
      if (mounted !== undefined) swapDisplayed(mounted, true)
      setPhase('ready')
    }).catch(error => {
      if (!isCurrent()) return
      setErrorText(error instanceof Error ? `${t('loadFailed')} (${error.message})` : t('loadFailed'))
      setPhase('error')
    })
    return () => {
      controller.abort()
    }
  }, [activatePreviewSession, locale, request.anchorMessageId, request.sessionId, retryToken, swapDisplayed, t])

  // Switch between full transcript distillation and compacted-history folding.
  const handleHistoryModeChange = useCallback((nextMode: DistillHistoryMode): void => {
    if (creatingRef.current || nextMode === historyModeRef.current) return
    const prevMode = historyModeRef.current
    setHistoryMode(nextMode)
    setTurnMenuOpen(false)
    setSwitchingPreview(true)
    setSubmitError(undefined)
    updateAbortRef.current?.abort()
    const controller = new AbortController()
    updateAbortRef.current = controller
    const seq = ++updateSeqRef.current
    const isCurrent = () => aliveRef.current && !controller.signal.aborted && seq === updateSeqRef.current
    const activeLevel = levelRef.current
    const params = new URLSearchParams({
      sessionId: request.sessionId,
      locale,
      level: activeLevel,
      historyMode: nextMode,
    })
    if (request.anchorMessageId !== undefined && request.anchorMessageId !== '') {
      params.set('anchorMessageId', request.anchorMessageId)
    }
    void fetch(`${DISTILL_PREVIEW_PATH}?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    }).then(async response => {
      const payload = await response.json().catch(() => undefined) as Partial<DistillPreviewResponse> & { error?: string } | undefined
      if (!isCurrent()) {
        if (payload?.previewSessionId) releasePreviewOnHost(payload.previewSessionId)
        return
      }
      if (!response.ok || payload === undefined || !Array.isArray(payload.turns)) {
        setHistoryMode(prevMode)
        showSubmitError(t(errorKeyOf(payload?.error, 'loadFailed')))
        setSwitchingPreview(false)
        return
      }
      const next = { ...payload, historyMode: payload.historyMode ?? nextMode } as DistillPreviewResponse
      const nextTurn = next.previewThroughTurn ?? (next.defaultThroughTurn || next.totalTurns || 1)
      let nextEntry: DisplayedPreview | undefined
      if (next.totalTurns > 0 && typeof next.previewSessionId === 'string') {
        try {
          nextEntry = await activatePreviewSession(next.previewSessionId, controller.signal, isCurrent)
          if (nextEntry === undefined) return
        } catch {
          if (!isCurrent()) return
          setHistoryMode(prevMode)
          showSubmitError(t('loadFailed'))
          setSwitchingPreview(false)
          return
        }
      }
      mountedConditionRef.current = { level: activeLevel, throughTurn: nextTurn, historyMode: nextMode }
      setPreview(next)
      setThroughTurn(nextTurn)
      if (nextEntry !== undefined) swapDisplayed(nextEntry, true)
      else swapDisplayed(undefined, true)
      setSwitchingPreview(false)
    }).catch(() => {
      if (!isCurrent()) return
      setHistoryMode(prevMode)
      showSubmitError(t('loadFailed'))
      setSwitchingPreview(false)
    })
  }, [activatePreviewSession, locale, request.anchorMessageId, request.sessionId, showSubmitError, swapDisplayed, t])

  // Keep default title synced until manually edited.
  useEffect(() => {
    if (preview !== undefined && !titleEdited) {
      setTitle(defaultTitle(preview.sourceTitle, level, t))
    }
  }, [level, preview, t, titleEdited])

  // Swap the ephemeral preview Session whenever tier or turn cutpoint changes.
  useEffect(() => {
    if (
      phase !== 'ready'
      || preview === undefined
      || preview.totalTurns === 0
      || (preview.historyMode ?? 'transcript') !== historyMode
    ) return
    const mounted = mountedConditionRef.current
    if (
      mounted !== undefined
      && mounted.level === level
      && mounted.throughTurn === throughTurn
      && mounted.historyMode === historyMode
      && displayedRef.current !== undefined
    ) {
      return
    }
    mountedConditionRef.current = undefined
    updateAbortRef.current?.abort()
    const controller = new AbortController()
    updateAbortRef.current = controller
    const seq = ++updateSeqRef.current
    const isCurrent = () => aliveRef.current && !controller.signal.aborted && seq === updateSeqRef.current
    setSwitchingPreview(true)
    setSubmitError(undefined)

    void fetch(DISTILL_PREVIEW_SESSION_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        action: 'update',
        sessionId: request.sessionId,
        level,
        throughTurn,
        historyMode,
        ...(titleRef.current.trim() === '' ? {} : { title: titleRef.current.trim() }),
        locale,
      }),
    }).then(async response => {
      const payload = await response.json().catch(() => undefined) as Partial<DistillPreviewSessionResponse> & { error?: string } | undefined
      if (!isCurrent()) {
        if (payload?.previewSessionId) releasePreviewOnHost(payload.previewSessionId)
        return
      }
      if (!response.ok || payload?.ok !== true || typeof payload.previewSessionId !== 'string') {
        showSubmitError(t(errorKeyOf(payload?.error, 'loadFailed')))
        setSwitchingPreview(false)
        return
      }
      try {
        const nextEntry = await activatePreviewSession(payload.previewSessionId, controller.signal, isCurrent)
        if (nextEntry === undefined) return
        mountedConditionRef.current = { level, throughTurn, historyMode }
        swapDisplayed(nextEntry, true)
        setSwitchingPreview(false)
      } catch {
        if (!isCurrent()) return
        showSubmitError(t('loadFailed'))
        setSwitchingPreview(false)
      }
    }).catch(() => {
      if (!isCurrent()) return
      showSubmitError(t('loadFailed'))
      setSwitchingPreview(false)
    })
  }, [activatePreviewSession, historyMode, level, locale, phase, preview, request.sessionId, showSubmitError, swapDisplayed, throughTurn, t])

  const tierOptions = useMemo<readonly SegmentedControlOption<DistillLevel>[]>(() => (
    (['outline', 'summary', 'detailed'] as const).map(value => ({ value, label: t(TIER_TEXT_KEYS[value].label) }))
  ), [t])

  const selectedTurns = useMemo(() => {
    if (preview === undefined) return []
    return preview.turns.slice(0, Math.min(Math.max(1, throughTurn), preview.totalTurns))
  }, [preview, throughTurn])

  const stats = useMemo(() => {
    let sourceTokens = 0
    let afterTokens = 0
    let keptTools = 0
    let foldedTools = 0
    let droppedTools = 0
    let keptProblems = 0
    for (const turn of selectedTurns) {
      sourceTokens += turn.sourceTokens
      const tier = turn.tiers[level]
      afterTokens += tier.tokens
      keptTools += tier.keptTools
      foldedTools += tier.foldedTools
      droppedTools += tier.droppedTools
      keptProblems += tier.keptProblems
    }
    const savedPct = sourceTokens > 0
      ? Math.max(0, Math.min(100, Math.round((1 - afterTokens / sourceTokens) * 100)))
      : 0
    return { sourceTokens, afterTokens, savedPct, keptTools, foldedTools, droppedTools, keptProblems }
  }, [level, selectedTurns])

  const scaleOrigin = useMemo(
    () => computeScaleOrigin(stageRect, request.originRect),
    [request.originRect, stageRect],
  )

  const canCreate = phase === 'ready'
    && preview !== undefined
    && preview.totalTurns > 0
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
      const response = await fetch(DISTILL_CREATE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sessionId: request.sessionId,
          level,
          throughTurn,
          historyMode,
          title: title.trim(),
          locale,
          ...(request.workspaceId ?? preview.workspaceId
            ? { workspaceId: request.workspaceId ?? preview.workspaceId }
            : {}),
          ...(activePreviewId === undefined ? {} : { previewSessionId: activePreviewId }),
        }),
      })
      const payload = await response.json().catch(() => undefined) as Partial<DistillCreateResponse> & { error?: string } | undefined
      if (!aliveRef.current) return
      if (!response.ok || payload?.ok !== true || typeof payload.sessionId !== 'string') {
        showSubmitError(t(errorKeyOf(payload?.error, 'createFailed')))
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
        ) : displayed === undefined ? (
          <div className="dsh-distill-note" role="status">
            <StateDot state="ongoing" />
            <span>{t('loading')}</span>
          </div>
        ) : (
          <SessionProvider key={displayed.id} session={displayed.reference} empty={() => failureView}>
            {renderSlot(DISTILL_CONVERSATION_SLOT, { target: displayed.id, failure: failureView }, { fallback: failureView })}
          </SessionProvider>
        )}
      </div>

      <div className="dsh-distill-dock-seat">
        <div ref={dockCardRef} className="dsh-distill-dock-card" data-distill-dock="" {...safeAttrs}>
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
                  selectedId={String(throughTurn)}
                  items={preview.turns.map(turn => ({
                    id: String(turn.turn),
                    label: `${t('cutpointOption', { turn: turn.turn, total: preview.totalTurns })} · ${turn.promptExcerpt}`,
                  }))}
                  onSelect={id => {
                    setTurnMenuOpen(false)
                    const parsed = Number(id)
                    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= preview.totalTurns) {
                      setThroughTurn(parsed)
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
                      <span>{t('cutpointOption', { turn: throughTurn, total: preview.totalTurns })}</span>
                      <IconChevronDownOutlineRegular size={12} />
                    </Button>
                  )}
                />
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
                  <span className="dsh-distill-stat-warn">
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
