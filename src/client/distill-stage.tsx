/**
 * Full-session-window container-morph stage and native `ChatView` preview for
 * `@miorin/dsh-session-distill`.
 *
 * Mounts over `mainPanel` (leaving the left sidebar and rightbar uncovered),
 * expands from the triggering button or composer rect with a distortion-free
 * `clip-path` + subtle uniform inner scale transition, and renders an ephemeral
 * in-memory `Session` (`origin: 'side'`) through DSH's real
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
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  Menu,
  SegmentedControl,
  StateDot,
  Tag,
  Tooltip,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { DISTILL_SAFE_ATTR, distillPreviewEvents } from './controls.js'
import {
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  DISTILL_PREVIEW_SESSION_PATH,
  type DistillCreateResponse,
  type DistillLevel,
  type DistillPreviewSessionResponse,
} from './modal-helpers.js'
import type { DistillPreviewResponse } from '../lib/distill-protocol.js'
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
}

interface DisplayedPreview {
  readonly id: SessionId
  readonly reference: SessionReference
  readonly block: ComposerBlockLike | undefined
}

type MotionPhase = 'entering' | 'expanding' | 'open' | 'closing'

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
  if (state !== 'open') return <div className="dsh-distill-note" role="status">{t('loading')}</div>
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

function tierLabelOf(level: DistillLevel, t: DistillT): string {
  if (level === 'outline') return t('tierOutline')
  if (level === 'summary') return t('tierSummary')
  return t('tierDetailed')
}

function tierDescOf(level: DistillLevel, t: DistillT): string {
  if (level === 'outline') return t('tierDescOutline')
  if (level === 'summary') return t('tierDescSummary')
  return t('tierDescDetailed')
}

function defaultTitle(sourceTitle: string, level: DistillLevel, t: DistillT): string {
  const base = sourceTitle.trim()
  const suffix = tierLabelOf(level, t)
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

function measureStageRect(): StageRect {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { left: 0, top: 0, width: 960, height: 720 }
  }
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
    }
  }
  return {
    left: 0,
    top: 0,
    width: Math.max(320, window.innerWidth),
    height: Math.max(320, window.innerHeight),
  }
}

function computeMorphVars(stage: StageRect, origin: DistillOriginRect | undefined): {
  readonly clip: string
  readonly dx: number
  readonly dy: number
} {
  const overlayRect = typeof document !== 'undefined'
    ? document.querySelector('[data-shell-overlay]')?.getBoundingClientRect()
    : undefined
  const stageLeft = (overlayRect?.left ?? 0) + stage.left
  const stageTop = (overlayRect?.top ?? 0) + stage.top
  if (origin === undefined || origin.width <= 0 || origin.height <= 0) {
    const w = Math.min(360, stage.width * 0.6)
    const h = Math.min(120, stage.height * 0.25)
    const leftInset = Math.max(0, (stage.width - w) / 2)
    const topInset = Math.max(0, stage.height - h - 24)
    const rightInset = Math.max(0, stage.width - leftInset - w)
    const bottomInset = Math.max(0, stage.height - topInset - h)
    return {
      clip: `inset(${Math.round(topInset)}px ${Math.round(rightInset)}px ${Math.round(bottomInset)}px ${Math.round(leftInset)}px round 12px)`,
      dx: 0,
      dy: 24,
    }
  }
  const relLeft = origin.left - stageLeft
  const relTop = origin.top - stageTop
  const relRight = relLeft + origin.width
  const relBottom = relTop + origin.height
  const leftInset = Math.max(0, Math.min(stage.width - 1, relLeft))
  const topInset = Math.max(0, Math.min(stage.height - 1, relTop))
  const rightInset = Math.max(0, Math.min(stage.width - leftInset - 1, stage.width - relRight))
  const bottomInset = Math.max(0, Math.min(stage.height - topInset - 1, stage.height - relBottom))
  const originCx = relLeft + origin.width / 2
  const originCy = relTop + origin.height / 2
  const dx = Math.max(-160, Math.min(160, (originCx - stage.width / 2) * 0.22))
  const dy = Math.max(-120, Math.min(120, (originCy - stage.height / 2) * 0.16))
  return {
    clip: `inset(${Math.round(topInset)}px ${Math.round(rightInset)}px ${Math.round(bottomInset)}px ${Math.round(leftInset)}px round 10px)`,
    dx: Math.round(dx),
    dy: Math.round(dy),
  }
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
  const [throughTurn, setThroughTurn] = useState(1)
  const [title, setTitle] = useState('')
  const [titleEdited, setTitleEdited] = useState(false)
  const [turnMenuOpen, setTurnMenuOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [switchingPreview, setSwitchingPreview] = useState(false)
  const [submitError, setSubmitError] = useState<string | undefined>()
  const [retryToken, setRetryToken] = useState(0)
  const [displayed, setDisplayed] = useState<DisplayedPreview | undefined>()
  const [stageRect, setStageRect] = useState<StageRect>(() => measureStageRect())
  const [motionPhase, setMotionPhase] = useState<MotionPhase>(() => (prefersReducedMotion() ? 'open' : 'entering'))

  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const aliveRef = useRef(true)
  const creatingRef = useRef(false)
  const closingRef = useRef(false)
  const displayedRef = useRef<DisplayedPreview | undefined>(undefined)
  const updateAbortRef = useRef<AbortController | undefined>(undefined)
  const updateSeqRef = useRef(0)
  const initialPreviewRef = useRef<{ level: DistillLevel; throughTurn: number } | undefined>(undefined)
  const skipNextUpdateRef = useRef(false)
  const initialPanelRef = useRef<string | null>(getLayout()?.panelInfo?.getSnapshot().activePanelId ?? null)
  const initialMainSessionRef = useRef<string | undefined>(mainRetainedSessionId(getSessions()))
  const titleRef = useRef(title)
  titleRef.current = title
  creatingRef.current = creating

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

  const finishCloseImmediate = useCallback((): void => {
    if (closingRef.current) return
    closingRef.current = true
    updateAbortRef.current?.abort()
    const current = displayedRef.current
    displayedRef.current = undefined
    disposeDisplayed(current, true)
    onClose()
  }, [disposeDisplayed, onClose])

  const requestClose = useCallback((): void => {
    if (creatingRef.current || closingRef.current) return
    if (prefersReducedMotion()) {
      finishCloseImmediate()
      return
    }
    closingRef.current = true
    updateAbortRef.current?.abort()
    setMotionPhase('closing')
  }, [finishCloseImmediate])

  // Track exact mainPanel bounds relative to [data-shell-overlay].
  useLayoutEffect(() => {
    const updateRect = () => {
      const next = measureStageRect()
      setStageRect(prev => (
        prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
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

  // Enter container-morph expansion once frame 0 has committed.
  useEffect(() => {
    if (motionPhase !== 'entering') return
    let raf1 = 0
    let raf2 = 0
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (aliveRef.current && !closingRef.current) setMotionPhase('expanding')
      })
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [motionPhase])

  // Settle expanding/closing phases via transitionend plus bounded timeout fallback.
  useEffect(() => {
    if (motionPhase !== 'expanding' && motionPhase !== 'closing') return
    const node = surfaceRef.current
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      if (!aliveRef.current) return
      if (motionPhase === 'expanding') {
        if (!closingRef.current) setMotionPhase('open')
      } else {
        const current = displayedRef.current
        displayedRef.current = undefined
        disposeDisplayed(current, true)
        onClose()
      }
    }
    const onEnd = (event: TransitionEvent) => {
      if (event.target === node && event.propertyName === 'clip-path') settle()
    }
    node?.addEventListener('transitionend', onEnd)
    const timer = setTimeout(settle, motionPhase === 'expanding' ? 340 : 240)
    return () => {
      node?.removeEventListener('transitionend', onEnd)
      clearTimeout(timer)
    }
  }, [disposeDisplayed, motionPhase, onClose])

  // Close on Escape (unless creating, composing, or dismissing an open Menu first).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (turnMenuOpen || creatingRef.current) return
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
      if (current !== undefined) {
        clearComposerBlock(current.id, current.block)
        current.reference.release()
        releasePreviewOnHost(current.id)
      }
    }
  }, [clearComposerBlock])

  // Initial load: fetch preview metadata and mount initial ephemeral native session.
  useEffect(() => {
    const controller = new AbortController()
    setPhase('loading')
    setErrorText(undefined)
    setSubmitError(undefined)
    setTitleEdited(false)
    setSwitchingPreview(false)
    initialPreviewRef.current = undefined
    const params = new URLSearchParams({
      sessionId: request.sessionId,
      locale,
      level: 'summary',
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
      if (!aliveRef.current || controller.signal.aborted) {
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
      const initialTitle = defaultTitle(next.sourceTitle, initialLevel, t)
      let mounted: DisplayedPreview | undefined
      if (next.totalTurns > 0 && typeof next.previewSessionId === 'string') {
        try {
          const reference = await retainPreviewSession(next.previewSessionId, controller.signal)
          if (!aliveRef.current || controller.signal.aborted) {
            reference.release()
            releasePreviewOnHost(next.previewSessionId)
            return
          }
          const block = holdComposerBlock(next.previewSessionId as SessionId)
          mounted = { id: next.previewSessionId as SessionId, reference, block }
        } catch {
          releasePreviewOnHost(next.previewSessionId)
          if (!aliveRef.current || controller.signal.aborted) return
          setErrorText(t('loadFailed'))
          setPhase('error')
          return
        }
      }
      initialPreviewRef.current = { level: initialLevel, throughTurn: initialTurn }
      skipNextUpdateRef.current = true
      setPreview(next)
      setLevel(initialLevel)
      setThroughTurn(initialTurn)
      setTitle(initialTitle)
      if (mounted !== undefined) swapDisplayed(mounted, true)
      setPhase('ready')
    }).catch(error => {
      if (controller.signal.aborted || !aliveRef.current) return
      setErrorText(error instanceof Error ? `${t('loadFailed')} (${error.message})` : t('loadFailed'))
      setPhase('error')
    })
    return () => {
      controller.abort()
    }
  }, [holdComposerBlock, locale, request.anchorMessageId, request.sessionId, retainPreviewSession, retryToken, swapDisplayed, t])

  // Keep default title synced until manually edited.
  useEffect(() => {
    if (preview !== undefined && !titleEdited) {
      setTitle(defaultTitle(preview.sourceTitle, level, t))
    }
  }, [level, preview, t, titleEdited])

  // Swap the ephemeral preview Session whenever tier or turn cutpoint changes.
  useEffect(() => {
    if (phase !== 'ready' || preview === undefined || preview.totalTurns === 0) return
    if (skipNextUpdateRef.current) {
      skipNextUpdateRef.current = false
      return
    }
    const init = initialPreviewRef.current
    if (init !== undefined && init.level === level && init.throughTurn === throughTurn && displayedRef.current !== undefined) {
      return
    }
    initialPreviewRef.current = undefined
    updateAbortRef.current?.abort()
    const controller = new AbortController()
    updateAbortRef.current = controller
    const seq = ++updateSeqRef.current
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
        ...(titleRef.current.trim() === '' ? {} : { title: titleRef.current.trim() }),
        locale,
      }),
    }).then(async response => {
      const payload = await response.json().catch(() => undefined) as Partial<DistillPreviewSessionResponse> & { error?: string } | undefined
      if (!aliveRef.current || controller.signal.aborted || seq !== updateSeqRef.current) {
        if (payload?.previewSessionId) releasePreviewOnHost(payload.previewSessionId)
        return
      }
      if (!response.ok || payload?.ok !== true || typeof payload.previewSessionId !== 'string') {
        setSubmitError(t(errorKeyOf(payload?.error, 'loadFailed')))
        setSwitchingPreview(false)
        return
      }
      const nextId = payload.previewSessionId
      try {
        const reference = await retainPreviewSession(nextId, controller.signal)
        if (!aliveRef.current || controller.signal.aborted || seq !== updateSeqRef.current) {
          reference.release()
          releasePreviewOnHost(nextId)
          return
        }
        const block = holdComposerBlock(nextId as SessionId)
        swapDisplayed({ id: nextId as SessionId, reference, block }, true)
        setSwitchingPreview(false)
      } catch {
        releasePreviewOnHost(nextId)
        if (!aliveRef.current || controller.signal.aborted || seq !== updateSeqRef.current) return
        setSubmitError(t('loadFailed'))
        setSwitchingPreview(false)
      }
    }).catch(() => {
      if (controller.signal.aborted || !aliveRef.current || seq !== updateSeqRef.current) return
      setSubmitError(t('loadFailed'))
      setSwitchingPreview(false)
    })
  }, [holdComposerBlock, level, locale, phase, preview, request.sessionId, retainPreviewSession, swapDisplayed, throughTurn, t])

  const tierOptions = useMemo<readonly SegmentedControlOption<DistillLevel>[]>(() => [
    { value: 'outline', label: t('tierOutline') },
    { value: 'summary', label: t('tierSummary') },
    { value: 'detailed', label: t('tierDetailed') },
  ], [t])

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

  const morph = useMemo(() => computeMorphVars(stageRect, request.originRect), [request.originRect, stageRect])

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
        setSubmitError(t(errorKeyOf(payload?.error, 'createFailed')))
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
      setSubmitError(error instanceof Error ? `${t('createFailed')} (${error.message})` : t('createFailed'))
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

  const surfaceStyle = motionPhase === 'entering' || motionPhase === 'closing'
    ? { clipPath: morph.clip, opacity: motionPhase === 'closing' ? 0.35 : 0.65 }
    : motionPhase === 'expanding'
      ? { clipPath: 'inset(0px 0px 0px 0px round 0px)', opacity: 1 }
      : undefined

  const innerStyle = motionPhase === 'entering' || motionPhase === 'closing'
    ? { transform: `translate3d(${morph.dx}px, ${morph.dy}px, 0) scale(0.965)` }
    : motionPhase === 'expanding'
      ? { transform: 'translate3d(0px, 0px, 0) scale(1)' }
      : undefined

  return (
    <section
      className="dsh-distill-stage"
      data-distill-stage=""
      data-distill-motion={motionPhase}
      role="dialog"
      aria-modal="false"
      aria-label={t('modalTitle')}
      style={{
        left: `${stageRect.left}px`,
        top: `${stageRect.top}px`,
        width: `${stageRect.width}px`,
        height: `${stageRect.height}px`,
      }}
    >
      <div
        ref={surfaceRef}
        className="dsh-distill-surface"
        style={surfaceStyle}
      >
        <div className="dsh-distill-inner" style={innerStyle}>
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
                if (event.key === 'Enter' && canCreate) {
                  event.preventDefault()
                  void handleConfirm()
                }
              }}
            />
            <div className="dsh-distill-header-trail">
              {switchingPreview ? (
                <span className="dsh-distill-updating" role="status" aria-label={t('updatingPreview')}>
                  <StateDot state="ongoing" size={10} />
                </span>
              ) : null}
              <Tag>{t('previewBadge')}</Tag>
            </div>
          </header>

          <div className="dsh-distill-transcript" data-distill-preview="">
            {phase === 'loading' ? (
              <div className="dsh-distill-note" role="status">
                <StateDot state="ongoing" size={12} />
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
                <StateDot state="ongoing" size={12} />
                <span>{t('loading')}</span>
              </div>
            ) : (
              <SessionProvider key={displayed.id} session={displayed.reference} empty={() => failureView}>
                {renderSlot(DISTILL_CONVERSATION_SLOT, { target: displayed.id, failure: failureView }, { fallback: failureView })}
              </SessionProvider>
            )}
          </div>

          <div className="dsh-distill-dock-seat">
            <div className="dsh-distill-dock-card" data-distill-dock="" {...safeAttrs}>
              {submitError !== undefined ? (
                <div className="dsh-distill-error" role="alert">{submitError}</div>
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
                      portal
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
                    <span className="dsh-distill-stat-pill" data-saved={stats.savedPct > 0 ? 'true' : undefined}>
                      {t('statsSaved', { percent: stats.savedPct })}
                    </span>
                    <span className="dsh-distill-stat-muted">
                      {t('statsTools', { kept: stats.keptTools, folded: stats.foldedTools, dropped: stats.droppedTools })}
                    </span>
                    {stats.keptProblems > 0 ? (
                      <span className="dsh-distill-stat-warn">
                        {t('statsProblems', { count: stats.keptProblems })}
                      </span>
                    ) : null}
                  </div>
                  <span className="dsh-distill-tier-desc">{tierDescOf(level, t)}</span>
                </div>
              ) : (
                <div className="dsh-distill-dock-meta">
                  <span className="dsh-distill-tier-desc">{t('sourceNote')}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
