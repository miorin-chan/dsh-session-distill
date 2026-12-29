import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { createTestContext, loadClientBundle } from '@miorin/dsh-plugin-test-kit'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { formatDistillPreviewSessionId } from '../lib/distill-protocol.js'

const require = createRequire(import.meta.url)
const TestRenderer = require('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => Promise<void>
  create: (
    element: React.ReactElement,
    options?: { createNodeMock?: (element: { type: unknown; props: Record<string, unknown> }) => unknown },
  ) => {
    root: {
      find: (predicate: (node: { type: unknown; props: Record<string, unknown> | null }) => boolean) => {
        props: Record<string, unknown>
      }
      findAll: (predicate: (node: { type: unknown; props: Record<string, unknown> | null }) => boolean) => {
        props: Record<string, unknown>
      }[]
    }
    unmount: () => void
  }
}

const root = new URL('../', import.meta.url)

interface HarnessOptions {
  reducedMotion?: boolean
  panelRect?: { left: number; top: number; width: number; height: number }
  overlayRect?: { left: number; top: number; width: number; height: number }
  userWidth?: string
  hasForegroundModal?: boolean
  behindModal?: boolean
  services?: Record<string, unknown>
  modules?: Record<string, unknown>
  fetch?: (url: string, init?: RequestInit) => Promise<Partial<Response>>
}

const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [data-menu-popup]'

function setGlobalValue(key: string, value: unknown): PropertyDescriptor | undefined {
  const prev = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  return prev
}

function restoreGlobalValue(key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor !== undefined) Object.defineProperty(globalThis, key, descriptor)
  else Reflect.deleteProperty(globalThis, key)
}

async function mountClientHarness(options: HarnessOptions = {}) {
  const styles: { dataset: Record<string, string>; textContent: string; removed: boolean; remove: () => void }[] = []
  const windowListeners = new Map<string, Set<(event: Record<string, unknown>) => void>>()
  const documentListeners = new Map<string, Set<(event: Record<string, unknown>) => void>>()
  let overlayQueries = 0
  let foregroundModal = Boolean(options.hasForegroundModal)
  let behindModal = Boolean(options.behindModal)

  const overlayRect = options.overlayRect ?? { left: 0, top: 0, width: 1280, height: 900 }
  const panelRect = options.panelRect ?? { left: 240, top: 0, width: 1040, height: 900 }

  const mockDocument = {
    documentElement: { lang: 'en' },
    activeElement: null as unknown,
    body: {},
    head: {
      appendChild(node: (typeof styles)[number]) {
        styles.push(node)
      },
    },
    addEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
      let set = documentListeners.get(type)
      if (!set) {
        set = new Set()
        documentListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
      const set = documentListeners.get(type)
      set?.delete(fn)
      if (set && set.size === 0) documentListeners.delete(type)
    },
    createElement(tag: string) {
      if (tag !== 'style') throw new Error(`unexpected createElement(${tag})`)
      const entry = {
        dataset: {} as Record<string, string>,
        textContent: '',
        removed: false,
        remove() { entry.removed = true },
      }
      return entry
    },
    querySelector(selector: string) {
      if (selector === '[data-shell-overlay]') {
        overlayQueries++
        return { getBoundingClientRect: () => overlayRect }
      }
      if (selector === '[data-slot="main"]') {
        return { parentElement: { getBoundingClientRect: () => panelRect }, getBoundingClientRect: () => panelRect }
      }
      if (selector === '[data-conversation-variant="main"] [data-conversation-content]' && options.userWidth !== undefined) {
        return {
          style: {
            getPropertyValue(name: string) {
              return name === '--dsh-chat-user-width' ? options.userWidth! : ''
            },
          },
        }
      }
      if (selector === MODAL_SELECTOR) {
        return foregroundModal ? {} : null
      }
      return null
    },
  }

  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 900,
    matchMedia(query: string) {
      return { matches: query === '(prefers-reduced-motion: reduce)' ? Boolean(options.reducedMotion) : false }
    },
    addEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
      let set = windowListeners.get(type)
      if (!set) {
        set = new Set()
        windowListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
      windowListeners.get(type)?.delete(fn)
    },
  }

  const savedGlobals = [
    ['window', setGlobalValue('window', mockWindow)],
    ['document', setGlobalValue('document', mockDocument)],
    ['fetch', setGlobalValue('fetch', options.fetch ?? (() => new Promise<Response>(() => {})))],
    ['IS_REACT_ACT_ENVIRONMENT', setGlobalValue('IS_REACT_ACT_ENVIRONMENT', true)],
  ] as const

  const Button = (props: Record<string, unknown>) => React.createElement('button', props, props.children as React.ReactNode)
  const Checkbox = (props: Record<string, unknown>) => React.createElement('input', { type: 'checkbox', ...props })
  const Tooltip = (props: Record<string, unknown>) => React.createElement(React.Fragment, null, props.children as React.ReactNode)
  const Tag = (props: Record<string, unknown>) => React.createElement('span', props, props.children as React.ReactNode)
  const Toast = (props: Record<string, unknown>) => React.createElement('div', { 'data-toast': '', ...props })
  const StateDot = (props: Record<string, unknown>) => React.createElement('span', { 'data-state-dot': '', ...props })
  const SegmentedControl = () => React.createElement('div', { 'data-segmented': '' })
  const Menu = (props: Record<string, unknown>) => React.createElement('div', null, props.anchor as React.ReactNode)
  const Icon = () => React.createElement('svg')
  const IconWarningOutlineRegular = () => React.createElement('svg', { 'data-warning-icon': '' })

  const bundle = loadClientBundle(new URL('client.js', root), {
    expectedId: '@miorin/dsh-session-distill',
    react: React,
    jsxRuntime,
    ...(options.modules === undefined ? {} : { modules: options.modules }),
    primitiveOverrides: {
      Button,
      Checkbox,
      IconCheckOutlineRegular: Icon,
      IconChevronDownOutlineRegular: Icon,
      IconChevronLeftOutlineRegular: Icon,
      IconEyeOutlineRegular: Icon,
      IconWarningOutlineRegular,
      Menu,
      SegmentedControl,
      StateDot,
      Tag,
      Toast,
      Tooltip,
      focusWithoutRing: () => {},
      isBehindModal: () => behindModal,
      modalSelector: MODAL_SELECTOR,
    },
  })

  const ctx = createTestContext({
    activeLocale: 'en',
    ...(options.services === undefined ? {} : { services: options.services }),
  })
  bundle.plugin.apply(ctx)

  return {
    styles,
    documentListeners,
    Checkbox,
    Tooltip,
    Tag,
    Toast,
    Menu,
    StateDot,
    get overlayQueries() { return overlayQueries },
    setForegroundModal(next: boolean) { foregroundModal = next },
    setBehindModal(next: boolean) { behindModal = next },
    ActionButton: ctx.slots.require('conversation.chat.assistant-actions').component as React.ComponentType<Record<string, unknown>>,
    OverlayHost: ctx.slots.require('shell.overlay').component as React.ComponentType<Record<string, unknown>>,
    NativeConversation: ctx.slots.require('dshSessionDistill.conversation').component as React.ComponentType<Record<string, unknown>>,
    dispatchWindowKey(key: string, target: unknown = null) {
      const event = {
        key,
        target,
        defaultPrevented: false,
        isComposing: false,
        keyCode: key === 'Escape' ? 27 : 0,
        preventDefault() { this.defaultPrevented = true },
      }
      for (const fn of [...(windowListeners.get('keydown') ?? [])]) fn(event)
      return event
    },
    async dispose() {
      try {
        await ctx.dispose()
        ctx.assertClean()
      } finally {
        for (let i = savedGlobals.length - 1; i >= 0; i--) {
          const [key, descriptor] = savedGlobals[i]!
          restoreGlobalValue(key, descriptor)
        }
      }
    },
  }
}

test('injected stylesheet uses @starting-style non-linear transform scale with no extra layers or effects', async t => {
  const harness = await mountClientHarness()
  t.after(() => harness.dispose())

  assert.equal(harness.styles.length, 1)
  const css = harness.styles[0]!.textContent

  assert.match(css, /\.dsh-distill-stage\s*\{[^}]*transform:\s*none;\s*transition:\s*transform 280ms cubic-bezier\(0\.32, 0\.72, 0, 1\);/s)
  assert.match(css, /@starting-style\s*\{\s*\.dsh-distill-stage\s*\{\s*transform:\s*scale\(0\);\s*\}\s*\}/s)
  assert.match(css, /\.dsh-distill-stage\[data-distill-closing\]\s*\{\s*pointer-events:\s*none;\s*transform:\s*scale\(0\);\s*transition:\s*transform 200ms cubic-bezier\(0\.4, 0, 1, 1\);\s*\}/s)
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.dsh-distill-stage\s*\{[^}]*transition:\s*none !important;/s)

  assert.equal(css.includes('clip-path'), false, 'clip-path animation must be removed')
  assert.equal(css.includes('dsh-distill-surface'), false, 'redundant surface wrapper must be removed')
  assert.equal(css.includes('dsh-distill-inner'), false, 'extra inner parallax layer must be removed')
  assert.equal(/transition:[^;]*opacity/.test(css), false, 'opacity transition must be removed')
})

test('stage mounts directly on .dsh-distill-stage with origin and unmounts on closing transform transitionend', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const harness = await mountClientHarness({
    overlayRect: { left: 0, top: 0, width: 1280, height: 900 },
    panelRect: { left: 240, top: 0, width: 1040, height: 900 },
  })

  const translate = (key: string) => key
  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  assert.equal(harness.documentListeners.size, 0, 'ordinary sessions must incur zero document listeners')
  await TestRenderer.act(async () => {
    const onClick = trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void
    onClick({
      currentTarget: {
        // Center is (500, 360) in viewport -> (260, 360) relative to panelRect.left=240.
        getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }),
      },
    })
  })

  const findStages = () => renderer.root.findAll(node => node.props?.['data-distill-stage'] === '')
  assert.equal(findStages().length, 1)
  assert.equal(harness.documentListeners.size, 14, 'open distill stage attaches all 14 capture-phase document guards')
  assert.equal(renderer.root.findAll(node => node.props?.className === 'dsh-distill-surface').length, 0)
  assert.equal(renderer.root.findAll(node => node.props?.className === 'dsh-distill-inner').length, 0)

  const stage = findStages()[0]!
  assert.equal(stage.props['data-distill-closing'], undefined)
  assert.deepEqual({ ...(stage.props.style as Record<string, unknown>) }, {
    left: '240px',
    top: '0px',
    width: '1040px',
    height: '900px',
    transformOrigin: '260px 360px',
  })

  // Open transitionend must NOT unmount the stage.
  const selfTarget = {}
  const childTarget = {}
  await TestRenderer.act(async () => {
    const onTransitionEnd = stage.props.onTransitionEnd as (e: Record<string, unknown>) => void
    onTransitionEnd({ target: selfTarget, currentTarget: selfTarget, propertyName: 'transform' })
  })
  assert.equal(findStages().length, 1)

  // Press Escape -> sets data-distill-closing without unmounting prematurely or re-querying overlay DOM.
  const queriesBeforeClose = harness.overlayQueries
  await TestRenderer.act(async () => {
    harness.dispatchWindowKey('Escape')
  })
  assert.equal(harness.overlayQueries, queriesBeforeClose)
  assert.equal(findStages().length, 1)
  const closingStage = findStages()[0]!
  assert.equal(closingStage.props['data-distill-closing'], '')

  // Non-matching transitionend events (child element or non-transform property) must be ignored.
  await TestRenderer.act(async () => {
    const onTransitionEnd = closingStage.props.onTransitionEnd as (e: Record<string, unknown>) => void
    onTransitionEnd({ target: childTarget, currentTarget: selfTarget, propertyName: 'transform' })
    onTransitionEnd({ target: selfTarget, currentTarget: selfTarget, propertyName: 'opacity' })
  })
  assert.equal(findStages().length, 1)

  // Matching transform transitionend on the stage itself unmounts immediately.
  await TestRenderer.act(async () => {
    const onTransitionEnd = closingStage.props.onTransitionEnd as (e: Record<string, unknown>) => void
    onTransitionEnd({ target: selfTarget, currentTarget: selfTarget, propertyName: 'transform' })
  })
  assert.equal(findStages().length, 0)
  assert.equal(harness.documentListeners.size, 0, 'closing distill stage detaches all capture-phase document guards')
})

test('invalid or out-of-bounds originRect falls back or clamps, and reduced motion closes immediately', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const harness = await mountClientHarness({
    overlayRect: { left: 0, top: 0, width: 1280, height: 900 },
    panelRect: { left: 240, top: 0, width: 1040, height: 900 },
  })

  const translate = (key: string) => key
  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const findStages = () => renderer.root.findAll(node => node.props?.['data-distill-stage'] === '')
  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  const clickWithRect = (rect: DOMRectInit) => TestRenderer.act(async () => {
    const onClick = trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void
    onClick({ currentTarget: { getBoundingClientRect: () => rect } })
  })
  const closeViaEnd = async () => {
    await TestRenderer.act(async () => { harness.dispatchWindowKey('Escape') })
    const selfTarget = {}
    await TestRenderer.act(async () => {
      const onTransitionEnd = findStages()[0]!.props.onTransitionEnd as (e: Record<string, unknown>) => void
      onTransitionEnd({ target: selfTarget, currentTarget: selfTarget, propertyName: 'transform' })
    })
  }

  // Zero-sized rect is rejected -> falls back to stage center ('50% 50%').
  await clickWithRect({ left: 300, top: 300, width: 0, height: 0 })
  assert.equal((findStages()[0]!.props.style as Record<string, unknown>).transformOrigin, '50% 50%')
  await closeViaEnd()
  assert.equal(findStages().length, 0)

  // Out-of-bounds rect clamps within [0, panel.width] x [0, panel.height] so scaling never crosses the sidebar.
  await clickWithRect({ left: 10, top: 2000, width: 20, height: 20 })
  assert.equal((findStages()[0]!.props.style as Record<string, unknown>).transformOrigin, '0px 900px')
  await closeViaEnd()
  assert.equal(findStages().length, 0)

  // Reduced motion closes immediately on Escape without waiting for transitionend.
  const reduced = await mountClientHarness({ reducedMotion: true })
  let reducedRenderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    reducedRenderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(reduced.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(reduced.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { reducedRenderer.unmount() })
    reduced.dispose()
  })

  const reducedTrigger = reducedRenderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  await TestRenderer.act(async () => {
    const onClick = reducedTrigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void
    onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 400, top: 400, width: 28, height: 28 }) } })
  })
  assert.equal(reducedRenderer.root.findAll(node => node.props?.['data-distill-stage'] === '').length, 1)

  await TestRenderer.act(async () => { reduced.dispatchWindowKey('Escape') })
  assert.equal(reducedRenderer.root.findAll(node => node.props?.['data-distill-stage'] === '').length, 0)
})

test('assistant action button uses native bottom Tooltip without raw title attribute', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const harness = await mountClientHarness()

  const translate = (key: string) => `t:${key}`
  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const tooltips = renderer.root.findAll(node => node.type === harness.Tooltip)
  assert.equal(tooltips.length, 1)
  assert.equal(tooltips[0]!.props.label, 't:actionTooltip')
  assert.equal(tooltips[0]!.props.side, 'bottom')

  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  assert.equal(trigger.props['aria-label'], 't:actionLabel')
  assert.equal(trigger.props['data-archive-safe'], '')
  assert.equal(trigger.props.title, undefined)

  // Unavailable preview sessions render neither the Tooltip nor the button.
  let previewRenderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    previewRenderer = TestRenderer.create(
      React.createElement(harness.ActionButton, {
        sessionId: formatDistillPreviewSessionId(1),
        messageId: 'msg-1',
        t: translate,
      }),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { previewRenderer.unmount() })
  })
  assert.equal(previewRenderer.root.findAll(node => node.type === harness.Tooltip).length, 0)
  assert.equal(previewRenderer.root.findAll(node => node.props?.['data-session-distill-trigger'] === '').length, 0)
})

test('injected stylesheet aligns dock card elevation stroke, width axis, title input, and drops custom pill/error chrome', async t => {
  const harness = await mountClientHarness()
  t.after(() => harness.dispose())

  const css = harness.styles[0]!.textContent
  assert.match(css, /\.dsh-distill-dock-card\s*\{[^}]*border:\s*0;\s*--dsw-elevation-stroke-color:\s*var\(--dsw-alias-border-l2\);\s*border-radius:\s*var\(--dsw-radius-lg\);/s)
  assert.match(css, /\.dsh-distill-stage > \*\s*\{[^}]*--dsh-distill-content-width:[^}]*--dsh-chat-user-width/s)
  assert.match(css, /\.dsh-distill-title-input\s*\{[^}]*border:\s*0\.5px solid transparent;[^}]*font:\s*var\(--dsw-font-s-strong-14\);/s)
  assert.match(css, /\.dsh-distill-title-input:focus\s*\{/)
  // One class ties with the host button's own padding, and the host stylesheet loads later.
  assert.match(css, /\.dsh-distill-header \.dsh-distill-back\s*\{[^}]*padding:\s*0;/s)
  assert.equal(css.includes('.dsh-distill-title-input:focus-visible'), false)
  assert.equal(css.includes('.dsh-distill-stat-pill'), false)
  assert.equal(css.includes('.dsh-distill-error'), false)
  assert.equal(css.includes('rgba(220, 38, 38'), false)
  assert.equal(css.includes('.dsh-session-distill-btn:focus-visible'), false)
  // Third-party plugin scoping stops at host HOC/factory re-entry so TurnNavigator and native reading controls remain live.
  assert.match(css, /@scope\s*\(\.dsh-distill-native\s+\[data-plugin\]:not\(\[data-plugin\^="@deepseek-ai\/"\],\s*\[data-plugin="@miorin\/dsh-session-distill"\]\)\)\s+to\s+\(:is\(\[data-slot-children\],\s*\[data-slot-factory-children\]\)\[data-plugin\^="@deepseek-ai\/"\]\)/)
  assert.ok(css.includes('[data-clock] > button:first-of-type'), 'native Copy button must remain allowed')
  assert.ok(css.includes('[data-question-reply] button'), 'QuestionReplyBubble copy button must remain allowed')
  assert.ok(css.includes('button[data-plan-card]'), 'PlanCard button must remain allowed')
  assert.equal(css.includes(':not()'), false, 'omitted safeAttr must not emit empty :not() clauses')
  assert.match(css, /:is\(\[data-clock\] \*\):is\(button, \[role="button"\]\)\s*\{\s*display:\s*none !important;?\s*\}/)
})

test('read-only guard respects host HOC re-entry for TurnNavigator and reading controls while blocking third-party and mutating actions', async () => {
  const { HOST_REENTRY } = await import('@miorin/dsh-readonly-conversation')
  const { distillGuard } = await import('../src/client/controls.ts')
  const { allowed, handleEvent, selectors } = distillGuard
  const { pluginAnchor: PLUGIN_ANCHOR, readingControls } = selectors
  interface FakeNode {
    readonly parentElement: FakeNode | null
    readonly selectors: ReadonlySet<string>
    contains(other: FakeNode | null): boolean
    matches(selector: string): boolean
    closest(selector: string): FakeNode | null
  }
  const makeNode = (parentElement: FakeNode | null, matchedSelectors: readonly string[]): FakeNode => {
    const set = new Set(matchedSelectors)
    const node: FakeNode = {
      parentElement,
      selectors: set,
      contains(other) {
        for (let cur = other; cur !== null; cur = cur.parentElement) {
          if (cur === node) return true
        }
        return false
      },
      matches(selector) {
        if (set.has(selector)) return true
        // Split top-level comma-separated selectors without breaking commas inside :not(...)/:is(...).
        let depth = 0
        let start = 0
        for (let i = 0; i <= selector.length; i += 1) {
          const ch = selector[i]
          if (ch === '(') depth += 1
          else if (ch === ')') depth -= 1
          else if ((ch === ',' && depth === 0) || i === selector.length) {
            if (set.has(selector.slice(start, i).trim())) return true
            start = i + 1
          }
        }
        return false
      },
      closest(selector) {
        for (let cur: FakeNode | null = node; cur !== null; cur = cur.parentElement) {
          if (cur.matches(selector)) return cur
        }
        return null
      },
    }
    return node
  }

  const root = makeNode(null, ['.dsh-distill-native'])
  const caesuraWrap = makeNode(root, [PLUGIN_ANCHOR])
  const hostReentry = makeNode(caesuraWrap, [HOST_REENTRY])
  const navBtn = makeNode(hostReentry, ['button', 'nav button[data-index]', readingControls])
  const copyBtn = makeNode(hostReentry, ['button', '[data-clock] > button:first-of-type', readingControls])
  const questionCopyBtn = makeNode(hostReentry, ['button', '[data-question-reply] button', readingControls])
  const planCardBtn = makeNode(hostReentry, ['button', 'button[data-plan-card]', readingControls])
  const inlineToggleBtn = makeNode(hostReentry, ['button', '[data-distill-toggle]', readingControls])
  const forkBtn = makeNode(hostReentry, ['button'])
  const caesuraOwnBtn = makeNode(caesuraWrap, ['button', readingControls])
  const archiveSafePluginBtn = makeNode(caesuraWrap, ['button', '[data-archive-safe]', readingControls])

  assert.equal(selectors.safe, null, 'ephemeral distill preview must not expose a third-party opt-in safeAttr')
  assert.equal(allowed(navBtn as unknown as Element, root as unknown as Element), true, 'TurnNavigator inside host re-entry must be clickable')
  assert.equal(allowed(copyBtn as unknown as Element, root as unknown as Element), true, 'native Copy button inside host re-entry must be clickable')
  assert.equal(allowed(questionCopyBtn as unknown as Element, root as unknown as Element), true, 'QuestionReplyBubble copy must be clickable')
  assert.equal(allowed(planCardBtn as unknown as Element, root as unknown as Element), true, 'PlanCard must be clickable')
  assert.equal(allowed(inlineToggleBtn as unknown as Element, root as unknown as Element), true, 'inline distill toggle must be clickable')
  assert.equal(allowed(forkBtn as unknown as Element, root as unknown as Element), false, 'Fork button must stay blocked')
  assert.equal(allowed(caesuraOwnBtn as unknown as Element, root as unknown as Element), false, 'third-party button outside host re-entry must stay blocked')
  assert.equal(allowed(archiveSafePluginBtn as unknown as Element, root as unknown as Element), false, 'data-archive-safe must not bypass distill preview guard')

  // Capture-phase DOM event handler allows TurnNavigator and blocks Fork.
  let navBlocked = false
  handleEvent({
    type: 'click',
    target: navBtn,
    preventDefault() { navBlocked = true },
    stopPropagation() { navBlocked = true },
  } as never, root as unknown as Element)
  assert.equal(navBlocked, false)

  let forkBlocked = false
  handleEvent({
    type: 'click',
    target: forkBtn,
    preventDefault() { forkBlocked = true },
    stopPropagation() { forkBlocked = true },
  } as never, root as unknown as Element)
  assert.equal(forkBlocked, true)
})

test('compaction history option appears only when hasCompaction is true and toggles between transcript and compacted modes', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const previewUrls: string[] = []
  const createBodies: Record<string, unknown>[] = []
  const harness = await mountClientHarness({
    fetch: async (url, init) => {
      if (url.startsWith('/api/dsh-session-distill/preview?')) {
        previewUrls.push(url)
        const mode = new URL(`http://localhost${url}`).searchParams.get('historyMode') === 'compacted' ? 'compacted' : 'transcript'
        return {
          ok: true,
          json: async () => ({
            sourceTitle: 'Compacted Chat',
            totalTurns: mode === 'compacted' ? 1 : 2,
            defaultThroughTurn: mode === 'compacted' ? 1 : 2,
            hasCompaction: true,
            historyMode: mode,
            previewLevel: 'summary',
            previewThroughTurn: mode === 'compacted' ? 1 : 2,
            turns: mode === 'compacted'
              ? [{
                turn: 1, promptExcerpt: 'Rescued Turn 2', sourceTokens: 500,
                tiers: {
                  outline: { tokens: 120, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  summary: { tokens: 200, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  detailed: { tokens: 300, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                },
              }]
              : [
                {
                  turn: 1, promptExcerpt: 'Original Turn 1', sourceTokens: 1000,
                  tiers: {
                    outline: { tokens: 200, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                    summary: { tokens: 400, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                    detailed: { tokens: 800, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  },
                },
                {
                  turn: 2, promptExcerpt: 'Original Turn 2', sourceTokens: 500,
                  tiers: {
                    outline: { tokens: 120, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                    summary: { tokens: 200, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                    detailed: { tokens: 300, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  },
                },
              ],
          }),
        }
      }
      if (url === '/api/dsh-session-distill/create') {
        createBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return { ok: true, json: async () => ({ ok: true, sessionId: 'session-new' }) }
      }
      return { ok: false, json: async () => ({}) }
    },
  })

  const translate = (key: string) => key
  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  await TestRenderer.act(async () => {
    ;(trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void)({
      currentTarget: { getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }) },
    })
  })

  // Initial load requests transcript mode and renders unchecked Checkbox.
  assert.equal(previewUrls.length, 1)
  assert.ok(previewUrls[0]!.includes('historyMode=transcript'))
  const checkbox = renderer.root.find(node => node.type === harness.Checkbox)
  assert.equal(checkbox.props.checked, false)
  assert.equal(checkbox.props.label, 'useCompactedHistory')

  // Checking the Checkbox switches to compacted mode via GET /preview and propagates historyMode to /create.
  await TestRenderer.act(async () => {
    ;(checkbox.props.onChange as (next: boolean) => void)(true)
  })
  assert.equal(previewUrls.length, 2)
  assert.ok(previewUrls[1]!.includes('historyMode=compacted'))
  assert.equal(renderer.root.find(node => node.type === harness.Checkbox).props.checked, true)

  const confirmBtn = renderer.root.find(node => node.props?.['data-distill-confirm'] === '')
  await TestRenderer.act(async () => {
    ;(confirmBtn.props.onClick as () => void)()
  })
  assert.equal(createBodies.length, 1)
  assert.equal(createBodies[0]!.historyMode, 'compacted')
  assert.equal(createBodies[0]!.throughTurn, 1)
})

test('failed historyMode switch keeps checkbox aligned with displayed preview and surfaces Toast error', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  let calls = 0
  const harness = await mountClientHarness({
    fetch: async url => {
      if (url.startsWith('/api/dsh-session-distill/preview?')) {
        calls += 1
        if (calls === 2) return { ok: false, json: async () => ({ error: 'preview-unavailable' }) }
        return {
          ok: true,
          json: async () => ({
            sourceTitle: 'Compacted Chat',
            totalTurns: 2,
            defaultThroughTurn: 2,
            hasCompaction: true,
            historyMode: 'transcript',
            previewLevel: 'summary',
            previewThroughTurn: 2,
            turns: [
              {
                turn: 1, promptExcerpt: 'Turn 1', sourceTokens: 500,
                tiers: {
                  outline: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  summary: { tokens: 200, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  detailed: { tokens: 300, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                },
              },
              {
                turn: 2, promptExcerpt: 'Turn 2', sourceTokens: 500,
                tiers: {
                  outline: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  summary: { tokens: 200, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                  detailed: { tokens: 300, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                },
              },
            ],
          }),
        }
      }
      return { ok: false, json: async () => ({}) }
    },
  })

  const translate = (key: string) => key
  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  await TestRenderer.act(async () => {
    ;(trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void)({
      currentTarget: { getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }) },
    })
  })
  const checkbox = renderer.root.find(node => node.type === harness.Checkbox)
  assert.equal(checkbox.props.checked, false)

  await TestRenderer.act(async () => {
    ;(checkbox.props.onChange as (next: boolean) => void)(true)
  })
  assert.equal(renderer.root.find(node => node.type === harness.Checkbox).props.checked, false)
  assert.equal(renderer.root.find(node => node.type === harness.Toast).props.text, 'loadFailed')
})

test('ready stage uses native Tag, top autoFocus Menu, Toast errors, unified StateDot, title blur, user width, and layer-safe Escape', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  let createCalls = 0
  const harness = await mountClientHarness({
    userWidth: '760px',
    fetch: async url => {
      if (url.startsWith('/api/dsh-session-distill/preview?')) {
        return {
          ok: true,
          json: async () => ({
            sourceTitle: 'Long chat',
            totalTurns: 2,
            defaultThroughTurn: 2,
            previewLevel: 'summary',
            previewThroughTurn: 2,
            turns: [
              {
                turn: 1,
                promptExcerpt: 'First question',
                sourceTokens: 1000,
                tiers: {
                  outline: { tokens: 200, keptTools: 0, foldedTools: 0, droppedTools: 2, keptProblems: 0 },
                  summary: { tokens: 400, keptTools: 1, foldedTools: 1, droppedTools: 0, keptProblems: 0 },
                  detailed: { tokens: 800, keptTools: 2, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                },
              },
              {
                turn: 2,
                promptExcerpt: 'Second question',
                sourceTokens: 1000,
                tiers: {
                  outline: { tokens: 200, keptTools: 0, foldedTools: 0, droppedTools: 2, keptProblems: 0 },
                  summary: { tokens: 400, keptTools: 1, foldedTools: 1, droppedTools: 0, keptProblems: 0 },
                  detailed: { tokens: 800, keptTools: 2, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                },
              },
            ],
          }),
        }
      }
      if (url === '/api/dsh-session-distill/create') {
        createCalls++
        return { ok: false, json: async () => ({ error: 'boom' }) }
      }
      return { ok: false, json: async () => ({}) }
    },
  })

  const translate = (key: string) => key
  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  // Open stage and let initial preview settle.
  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  await TestRenderer.act(async () => {
    const onClick = trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void
    onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }) } })
  })

  const stage = renderer.root.find(node => node.props?.['data-distill-stage'] === '')
  assert.equal((stage.props.style as Record<string, unknown>)['--dsh-chat-user-width'], '760px')
  assert.equal(stage.props.tabIndex, -1)

  // Loading state in NativeDistillConversation also uses default native StateDot.
  let convRenderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    convRenderer = TestRenderer.create(
      React.createElement(harness.NativeConversation, {
        sessionId: 'preview-1',
        target: 'preview-1',
        failure: null,
        useSession: () => 'opening',
        renderFactorySlot: () => null,
        t: translate,
      }),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { convRenderer.unmount() })
  })
  const convDot = convRenderer.root.find(node => node.type === harness.StateDot)
  assert.equal(convDot.props.state, 'ongoing')
  assert.equal(convDot.props.size, undefined)

  // Cutpoint Menu uses native upward placement, autoFocus, portal, and row cap.
  const menu = renderer.root.find(node => node.type === harness.Menu)
  assert.equal(menu.props.side, 'top')
  assert.equal(menu.props.autoFocus, true)
  assert.equal(menu.props.portal, true)
  assert.equal(menu.props.maxVisibleRows, 8)

  // Saved percentage renders as native Tag with info tone (not a custom pill span).
  const tags = renderer.root.findAll(node => node.type === harness.Tag)
  assert.ok(tags.some(node => node.props.tone === 'info'))
  // Compaction option stays hidden when source session has no compaction checkpoints.
  assert.equal(renderer.root.findAll(node => node.type === harness.Checkbox).length, 0)

  // Pressing Enter in the title input blurs it instead of creating a session.
  const titleInput = renderer.root.find(node => node.props?.id === 'dsh-distill-title-input')
  let blurred = false
  let prevented = false
  await TestRenderer.act(async () => {
    const onKeyDown = titleInput.props.onKeyDown as (event: Record<string, unknown>) => void
    onKeyDown({
      key: 'Enter',
      nativeEvent: { isComposing: false },
      keyCode: 13,
      preventDefault() { prevented = true },
      currentTarget: { blur() { blurred = true } },
    })
  })
  assert.equal(prevented, true)
  assert.equal(blurred, true)
  assert.equal(createCalls, 0)

  // Failed create displays a native Toast with warning icon and clears via onDone.
  const confirmBtn = renderer.root.find(node => node.props?.['data-distill-confirm'] === '')
  await TestRenderer.act(async () => {
    const onClick = confirmBtn.props.onClick as () => void
    onClick()
  })
  assert.equal(createCalls, 1)
  const toast = renderer.root.find(node => node.type === harness.Toast)
  assert.equal(toast.props.text, 'createFailed')
  assert.equal(toast.props.holdMs, 6000)
  await TestRenderer.act(async () => {
    ;(toast.props.onDone as () => void)()
  })
  assert.equal(renderer.root.findAll(node => node.type === harness.Toast).length, 0)

  // Escape must NOT close the stage while a foreground modal, behind-modal layer, or open popup owns Escape.
  harness.setForegroundModal(true)
  await TestRenderer.act(async () => { harness.dispatchWindowKey('Escape') })
  assert.equal(renderer.root.find(node => node.props?.['data-distill-stage'] === '').props['data-distill-closing'], undefined)
  harness.setForegroundModal(false)

  harness.setBehindModal(true)
  await TestRenderer.act(async () => { harness.dispatchWindowKey('Escape') })
  assert.equal(renderer.root.find(node => node.props?.['data-distill-stage'] === '').props['data-distill-closing'], undefined)
  harness.setBehindModal(false)

  const popupTarget = {
    closest(selector: string) {
      return selector.includes('[aria-haspopup][aria-expanded="true"]') ? {} : null
    },
  }
  await TestRenderer.act(async () => { harness.dispatchWindowKey('Escape', popupTarget) })
  assert.equal(renderer.root.find(node => node.props?.['data-distill-stage'] === '').props['data-distill-closing'], undefined)

  // Once no sub-layer owns Escape, pressing Escape begins closing the stage.
  await TestRenderer.act(async () => { harness.dispatchWindowKey('Escape') })
  assert.equal(renderer.root.find(node => node.props?.['data-distill-stage'] === '').props['data-distill-closing'], '')
})

test('inline ChatView selection mounts candidate once in show-omitted mode, maps nodes cleanly, and forwards canonical selection', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const updateBodies: Record<string, unknown>[] = []
  const createBodies: Record<string, unknown>[] = []
  interface CapturedBindings {
    readonly showOmitted: boolean
    readonly previewTurns: readonly number[]
    readonly isTurnIncluded: (sourceTurn: number) => boolean
    readonly itemDisposition: (sourceTurn: number, itemId: string) => string | undefined
    readonly resolveNodeItemId: (
      sourceTurn: number,
      flowKind: string,
      groupPart: string | undefined,
      node: { readonly id?: string; readonly data?: unknown } | undefined,
    ) => { readonly itemId?: string; readonly inlineThinkId?: string }
    readonly onToggleTurn: (sourceTurn: number) => void
    readonly onToggleItem: (sourceTurn: number, itemId: string) => void
  }
  let captured: CapturedBindings | undefined

  const previewData = {
    sourceTitle: 'Multi-turn chat',
    totalTurns: 2,
    defaultThroughTurn: 2,
    hasCompaction: false,
    historyMode: 'transcript',
    previewLevel: 'summary',
    previewThroughTurn: 2,
    previewSessionId: formatDistillPreviewSessionId(1),
    turns: [
      {
        turn: 1,
        promptExcerpt: 'Turn 1 prompt',
        endedReason: 'completed',
        hasFinalReply: true,
        toolCount: 1,
        problemToolCount: 0,
        hasPlan: false,
        sourceTokens: 1000,
        tiers: {
          outline: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 1, keptProblems: 0 },
          summary: { tokens: 140, keptTools: 0, foldedTools: 1, droppedTools: 0, keptProblems: 0 },
          detailed: { tokens: 500, keptTools: 1, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
        },
        items: [
          { id: 't1:in:1', tokens: 50, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' } },
          { id: 't1:think', tokens: 40, defaults: { outline: 'drop', summary: 'drop', detailed: 'keep' } },
          { id: 't1:tool:1', tokens: 360, defaults: { outline: 'drop', summary: 'fold', detailed: 'keep' }, ref: 'c-read' },
          { id: 't1:out:1', tokens: 50, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' }, ref: 'a1-final' },
        ],
      },
      {
        turn: 2,
        promptExcerpt: 'Turn 2 prompt',
        endedReason: 'completed',
        hasFinalReply: true,
        toolCount: 0,
        problemToolCount: 0,
        hasPlan: false,
        sourceTokens: 400,
        tiers: {
          outline: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
          summary: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
          detailed: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
        },
        items: [
          { id: 't2:in:1', tokens: 40, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' } },
          { id: 't2:out:1', tokens: 60, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' }, ref: 'a2-final' },
        ],
      },
    ],
  }

  let previewSeq = 1
  const fakeSessions = {
    list: {
      getSnapshot: () => ({ byId: { [formatDistillPreviewSessionId(1)]: { retainedBy: {} } } }),
      subscribe: () => () => {},
    },
    refresh: async () => {},
    retain: () => ({
      ready: Promise.resolve({ session: { getSnapshot: () => ({ openState: 'open' }) } }),
      release: () => {},
    }),
  }

  const harness = await mountClientHarness({
    services: { sessions: fakeSessions },
    fetch: async (url, init) => {
      if (url.startsWith('/api/dsh-session-distill/preview?')) {
        return { ok: true, json: async () => previewData }
      }
      if (url === '/api/dsh-session-distill/preview-session') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        if (body.action === 'update') {
          updateBodies.push(body)
          previewSeq += 1
          return { ok: true, json: async () => ({ ok: true, previewSessionId: formatDistillPreviewSessionId(previewSeq) }) }
        }
        return { ok: true, json: async () => ({ ok: true }) }
      }
      if (url === '/api/dsh-session-distill/create') {
        createBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return { ok: true, json: async () => ({ ok: true, sessionId: 'session-new' }) }
      }
      return { ok: false, json: async () => ({}) }
    },
  })

  const translate = (key: string) => key

  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: (_name: string, owner: { bindings?: CapturedBindings }) => {
            captured = owner.bindings
            return React.createElement('div', { 'data-mock-chat': '' })
          },
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  await TestRenderer.act(async () => {
    ;(trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void)({
      currentTarget: { getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }) },
    })
  })

  assert.equal(updateBodies.length, 0, 'initial preview opens without extra update request')
  assert.ok(captured)
  assert.equal(captured.showOmitted, false)
  // Verify node-to-item mapping across user, tool-call, split reasoning, unsplit reasoning+response, and synthetic notes.
  assert.deepEqual(captured.resolveNodeItemId(1, 'user', undefined, { id: 't1:in:1' }), { itemId: 't1:in:1' })
  assert.deepEqual(captured.resolveNodeItemId(1, 'user', undefined, { id: 'synthetic-uuid' }), {})
  assert.deepEqual(captured.resolveNodeItemId(1, 'tool-call', undefined, { data: { root: { callId: 'c-read' } } }), { itemId: 't1:tool:1' })
  assert.deepEqual(captured.resolveNodeItemId(1, 'assistant-step', 'reasoning', { data: { blocks: [{ kind: 'reasoning', text: 'x' }] } }), { itemId: 't1:think' })
  assert.deepEqual(
    captured.resolveNodeItemId(1, 'assistant-step', undefined, {
      data: { blocks: [{ kind: 'reasoning', text: 'x' }, { kind: 'text', text: 'hi' }], finalNode: { messageId: 'a1-final' } },
    }),
    { itemId: 't1:out:1', inlineThinkId: 't1:think' },
  )

  // Show omitted button has no aria-haspopup and mounts the candidate session ONCE.
  const showOmittedBtn = renderer.root.find(node => node.props?.['data-distill-show-omitted'] === '')
  assert.equal(showOmittedBtn.props['aria-haspopup'], undefined)
  assert.equal(showOmittedBtn.props['aria-pressed'], false)
  await TestRenderer.act(async () => {
    ;(showOmittedBtn.props.onClick as () => void)()
  })
  assert.equal(updateBodies.length, 1)
  assert.equal(updateBodies[0]!.level, 'detailed')
  assert.equal(updateBodies[0]!.throughTurn, 2)
  assert.equal(captured.showOmitted, true)

  // Toggling Turn 1 off and checking t1:tool:1 inside excluded Turn 1 causes ZERO extra /preview-session requests.
  await TestRenderer.act(async () => {
    captured!.onToggleTurn(1)
  })
  assert.equal(captured.isTurnIncluded(1), false)
  assert.equal(updateBodies.length, 1)

  await TestRenderer.act(async () => {
    captured!.onToggleItem(1, 't1:tool:1')
  })
  assert.equal(captured.isTurnIncluded(1), true)
  assert.equal(captured.itemDisposition(1, 't1:tool:1'), 'keep')
  assert.equal(captured.itemDisposition(1, 't1:in:1'), 'drop')
  assert.equal(updateBodies.length, 1)

  // Reset restores defaults cleanly before creating, then re-apply selection for confirm.
  const resetBtn = renderer.root.find(node => node.props?.['data-distill-reset'] === '')
  await TestRenderer.act(async () => {
    ;(resetBtn.props.onClick as () => void)()
  })
  assert.equal(captured.itemDisposition(1, 't1:in:1'), 'keep')
  assert.equal(captured.itemDisposition(1, 't1:tool:1'), 'fold')
  assert.equal(renderer.root.findAll(node => node.props?.['data-distill-reset'] === '').length, 0)

  await TestRenderer.act(async () => { captured!.onToggleTurn(1) })
  await TestRenderer.act(async () => { captured!.onToggleItem(1, 't1:tool:1') })

  // Confirm forwards exact canonical selection while still in show-omitted mode.
  const confirmBtn = renderer.root.find(node => node.props?.['data-distill-confirm'] === '')
  await TestRenderer.act(async () => {
    ;(confirmBtn.props.onClick as () => void)()
  })
  assert.equal(createBodies.length, 1)
  assert.deepEqual(createBodies[0]!.selection, {
    items: {
      't1:in:1': 'drop',
      't1:tool:1': 'keep',
      't1:out:1': 'drop',
    },
  })
})

test('NativeDistillConversation mounts inline turn and item portal controls after ref commit and across show-omitted remounts', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

  interface MockAttrNode {
    readonly nodeType: 1
    readonly dataset: Record<string, string>
    readonly attrs: Map<string, string>
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
    getAttribute(name: string): string | null
    querySelector(selector: string): { readonly parentElement: MockAttrNode } | null
  }

  const makeAttrNode = (dataset: Record<string, string>, thinkWrapper?: MockAttrNode): MockAttrNode => {
    const attrs = new Map<string, string>()
    return {
      nodeType: 1,
      dataset,
      attrs,
      setAttribute(name, value) { attrs.set(name, value) },
      removeAttribute(name) { attrs.delete(name) },
      getAttribute(name) { return attrs.get(name) ?? null },
      querySelector(selector) {
        if (selector === '[data-disclosure-row]' && thinkWrapper !== undefined) {
          return { parentElement: thinkWrapper }
        }
        return null
      },
    }
  }

  interface MockRoot {
    readonly nodeType: 1
    readonly rows: readonly MockAttrNode[]
    readonly thinkWrapper: MockAttrNode
    querySelectorAll(selector: string): readonly MockAttrNode[]
  }

  const buildMockRoot = (): MockRoot => {
    const thinkWrapper = makeAttrNode({})
    const rows = [
      makeAttrNode({ chatTurn: '1', chatNodeKey: 'k-t1-u', chatFlowKind: 'user' }),
      makeAttrNode({ chatTurn: '1', chatNodeKey: 'k-t1-proc', chatFlowKind: 'turn-process' }),
      makeAttrNode({ chatTurn: '1', chatNodeKey: 'k-t1-tool', chatFlowKind: 'tool-call' }),
      makeAttrNode({ chatTurn: '1', chatNodeKey: 'k-t1-a', chatFlowKind: 'assistant-step' }, thinkWrapper),
      makeAttrNode({ chatTurn: '2', chatNodeKey: 'k-t2-u', chatFlowKind: 'user' }),
      makeAttrNode({ chatTurn: '2', chatNodeKey: 'k-t2-a', chatFlowKind: 'assistant-step' }),
    ]
    return {
      nodeType: 1,
      rows,
      thinkWrapper,
      querySelectorAll(selector) {
        return selector === '[data-chat-turn]' ? rows : []
      },
    }
  }

  const observers: { callback: (records: { addedNodes: unknown[]; removedNodes: unknown[] }[]) => void; disconnected: boolean }[] = []
  const prevMutationObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  class MockMutationObserver {
    readonly entry: (typeof observers)[number]
    constructor(callback: (records: { addedNodes: unknown[]; removedNodes: unknown[] }[]) => void) {
      this.entry = { callback, disconnected: false }
      observers.push(this.entry)
    }
    observe() {}
    disconnect() { this.entry.disconnected = true }
  }
  Object.defineProperty(globalThis, 'MutationObserver', { value: MockMutationObserver, configurable: true, writable: true })
  t.after(() => { restoreGlobalValue('MutationObserver', prevMutationObserver) })

  const portals: { container: unknown; key: string | null | undefined }[] = []
  const updateBodies: Record<string, unknown>[] = []
  const createBodies: Record<string, unknown>[] = []
  const roots: MockRoot[] = []
  let previewSeq = 1

  const chatNodes = new Map<string, { readonly id?: string; readonly data?: unknown }>([
    ['k-t1-u', { id: 't1:in:1' }],
    ['k-t1-proc', { id: '1' }],
    ['k-t1-tool', { data: { root: { callId: 'c-read' } } }],
    ['k-t1-a', { data: { blocks: [{ kind: 'reasoning', text: 'thought' }, { kind: 'text', text: 'hi' }], finalNode: { messageId: 'a1-final' } } }],
    ['k-t2-u', { id: 't2:in:1' }],
    ['k-t2-a', { data: { blocks: [{ kind: 'text', text: 'done' }], finalNode: { messageId: 'a2-final' } } }],
  ])
  const chatSnapshot = { order: [...chatNodes.keys()], nodes: chatNodes }

  const previewData = {
    sourceTitle: 'Real mount chat',
    totalTurns: 2,
    defaultThroughTurn: 2,
    hasCompaction: false,
    historyMode: 'transcript',
    previewLevel: 'summary',
    previewThroughTurn: 2,
    previewSessionId: formatDistillPreviewSessionId(1),
    turns: [
      {
        turn: 1,
        promptExcerpt: 'Turn 1 prompt',
        endedReason: 'completed',
        hasFinalReply: true,
        toolCount: 1,
        problemToolCount: 0,
        hasPlan: false,
        sourceTokens: 1000,
        tiers: {
          outline: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 1, keptProblems: 0 },
          summary: { tokens: 140, keptTools: 0, foldedTools: 1, droppedTools: 0, keptProblems: 0 },
          detailed: { tokens: 500, keptTools: 1, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
        },
        items: [
          { id: 't1:in:1', tokens: 50, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' } },
          { id: 't1:think', tokens: 40, defaults: { outline: 'drop', summary: 'drop', detailed: 'keep' } },
          { id: 't1:tool:1', tokens: 360, defaults: { outline: 'drop', summary: 'fold', detailed: 'keep' }, ref: 'c-read' },
          { id: 't1:out:1', tokens: 50, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' }, ref: 'a1-final' },
        ],
      },
      {
        turn: 2,
        promptExcerpt: 'Turn 2 prompt',
        endedReason: 'completed',
        hasFinalReply: true,
        toolCount: 0,
        problemToolCount: 0,
        hasPlan: false,
        sourceTokens: 400,
        tiers: {
          outline: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
          summary: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
          detailed: { tokens: 100, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
        },
        items: [
          { id: 't2:in:1', tokens: 40, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' } },
          { id: 't2:out:1', tokens: 60, defaults: { outline: 'keep', summary: 'keep', detailed: 'keep' }, ref: 'a2-final' },
        ],
      },
    ],
  }

  const fakeSessions = {
    list: {
      getSnapshot: () => ({ byId: { [formatDistillPreviewSessionId(1)]: { retainedBy: {} } } }),
      subscribe: () => () => {},
    },
    refresh: async () => {},
    retain: () => ({
      ready: Promise.resolve({ session: { getSnapshot: () => ({ openState: 'open' }) } }),
      release: () => {},
    }),
  }

  const harness = await mountClientHarness({
    services: { sessions: fakeSessions },
    modules: {
      'react-dom': {
        createPortal(children: React.ReactNode, container: { nodeType?: number }, key?: string | null) {
          assert.equal(container?.nodeType, 1)
          portals.push({ container, key })
          return React.createElement('span', { key: key ?? undefined, 'data-test-portal': String(key ?? '') }, children)
        },
      },
    },
    fetch: async (url, init) => {
      if (url.startsWith('/api/dsh-session-distill/preview?')) {
        return { ok: true, json: async () => previewData }
      }
      if (url === '/api/dsh-session-distill/preview-session') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        if (body.action === 'update') {
          updateBodies.push(body)
          previewSeq += 1
          return { ok: true, json: async () => ({ ok: true, previewSessionId: formatDistillPreviewSessionId(previewSeq) }) }
        }
        return { ok: true, json: async () => ({ ok: true }) }
      }
      if (url === '/api/dsh-session-distill/create') {
        createBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return { ok: true, json: async () => ({ ok: true, sessionId: 'session-new' }) }
      }
      return { ok: false, json: async () => ({}) }
    },
  })

  const translate = (key: string) => key
  const useSession = (selector: (snap: { openState: string }) => unknown) => selector({ openState: 'open' })
  const useChat = (selector: (snap: typeof chatSnapshot) => unknown) => selector(chatSnapshot)

  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: (_name: string, owner: { target: string; failure: React.ReactNode; bindings?: unknown }) =>
            React.createElement(harness.NativeConversation, {
              sessionId: owner.target,
              target: owner.target,
              failure: owner.failure,
              bindings: owner.bindings,
              useSession,
              useChat,
              renderFactorySlot: () => React.createElement('div', { 'data-embedded-chat': '' }),
              t: translate,
            }),
        }),
      ),
      {
        createNodeMock(element) {
          if (element.type === 'div' && element.props?.className === 'dsh-distill-native') {
            const mockRoot = buildMockRoot()
            roots.push(mockRoot)
            return mockRoot
          }
          return null
        },
      },
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  await TestRenderer.act(async () => {
    ;(trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void)({
      currentTarget: { getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }) },
    })
  })

  // Initial mount must attach inline turn & item pills immediately (no manual state poke).
  assert.equal(roots.length, 1)
  assert.equal(updateBodies.length, 0)
  const initialRoot = roots[0]!
  assert.equal(initialRoot.rows[0]!.getAttribute('data-distill-row'), '')
  assert.equal(initialRoot.rows[0]!.getAttribute('data-distill-disp'), 'keep')
  assert.ok(!initialRoot.rows[1]!.getAttribute('data-distill-row'))
  assert.equal(initialRoot.rows[2]!.getAttribute('data-distill-row'), '')
  assert.equal(initialRoot.rows[2]!.getAttribute('data-distill-disp'), 'fold')
  assert.equal(initialRoot.thinkWrapper.getAttribute('data-distill-think-inline'), '')
  assert.equal(initialRoot.thinkWrapper.getAttribute('data-distill-disp'), 'drop')
  assert.equal(renderer.root.findAll(node => node.props?.['data-distill-toggle'] === 'turn').length, 2)
  assert.equal(renderer.root.findAll(node => node.props?.['data-distill-toggle'] === 'item').length, 6)

  // Show omitted remounts SessionProvider on a fresh DOM root; pills must mount on the new root
  // and the previous observer/attributes must be cleaned up.
  const showOmittedBtn = renderer.root.find(node => node.props?.['data-distill-show-omitted'] === '')
  await TestRenderer.act(async () => {
    ;(showOmittedBtn.props.onClick as () => void)()
  })
  assert.equal(updateBodies.length, 1)
  assert.equal(roots.length, 2)
  assert.equal(observers[0]!.disconnected, true)
  assert.ok(!initialRoot.rows[0]!.getAttribute('data-distill-row'))
  assert.ok(!initialRoot.thinkWrapper.getAttribute('data-distill-think-inline'))

  const nextRoot = roots[1]!
  const nativeDiv = renderer.root.find(node => node.props?.className === 'dsh-distill-native')
  assert.equal(nativeDiv.props['data-show-omitted'], '')
  assert.equal(nextRoot.rows[0]!.getAttribute('data-distill-row'), '')
  assert.equal(nextRoot.rows[2]!.getAttribute('data-distill-disp'), 'fold')
  assert.equal(nextRoot.thinkWrapper.getAttribute('data-distill-think-inline'), '')

  // Control-only text-node mutation inside .dsh-distill-row-controls does not crash or churn portals.
  const portalCountBefore = portals.length
  const controlTextNode = {
    nodeType: 3,
    parentElement: {
      closest: (sel: string) => (sel === '.dsh-distill-row-controls' ? {} : null),
    },
  }
  await TestRenderer.act(async () => {
    observers[1]!.callback([{ addedNodes: [controlTextNode], removedNodes: [] }])
  })
  assert.equal(portals.length, portalCountBefore)

  // Toggle Turn 1 off via rendered turn button, then re-include t1:tool:1 via rendered item button.
  const stopPropagation = () => {}
  const turn1Btn = renderer.root.findAll(node => node.props?.['data-distill-toggle'] === 'turn')[0]!
  await TestRenderer.act(async () => {
    ;(turn1Btn.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation })
  })
  assert.equal(nextRoot.rows[0]!.getAttribute('data-distill-turn-off'), '')
  assert.equal(nextRoot.rows[0]!.getAttribute('data-distill-disp'), 'drop')
  assert.equal(updateBodies.length, 1)

  const toolItemBtn = renderer.root.find(node => node.props?.['data-distill-item'] === 't1:tool:1')
  await TestRenderer.act(async () => {
    ;(toolItemBtn.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation })
  })
  assert.ok(!nextRoot.rows[0]!.getAttribute('data-distill-turn-off'))
  assert.equal(nextRoot.rows[0]!.getAttribute('data-distill-disp'), 'drop')
  assert.equal(nextRoot.rows[2]!.getAttribute('data-distill-disp'), 'keep')
  assert.equal(updateBodies.length, 1)

  // Confirm forwards the exact canonical selection payload.
  const confirmBtn = renderer.root.find(node => node.props?.['data-distill-confirm'] === '')
  await TestRenderer.act(async () => {
    ;(confirmBtn.props.onClick as () => void)()
  })
  assert.equal(createBodies.length, 1)
  assert.deepEqual(createBodies[0]!.selection, {
    items: {
      't1:in:1': 'drop',
      't1:tool:1': 'keep',
      't1:out:1': 'drop',
    },
  })
})

test('catalog sync resolves via subscribe push without disk scans and retries past stale single-flight refreshes', async () => {
  const { ensureSessionOpenable, retainSessionWhenReady } = await import('../src/client/controls.ts')

  // Case 1: api-session/added arrives asynchronously via subscribe -> zero refresh() calls.
  const idPush = formatDistillPreviewSessionId(9)
  const byIdPush: Record<string, { retainedBy: Record<string, number> }> = {}
  const listenersPush = new Set<() => void>()
  let refreshCallsPush = 0
  const sessionsPush = {
    list: {
      getSnapshot: () => ({ byId: byIdPush }),
      subscribe(fn: () => void) {
        listenersPush.add(fn)
        return () => { listenersPush.delete(fn) }
      },
    },
    async refresh() { refreshCallsPush += 1 },
    retain(id: string) {
      if (!byIdPush[id]) throw new Error(`sessions.retain: unknown session ${id}`)
      return { ready: Promise.resolve({ session: { getSnapshot: () => ({ openState: 'open' }) } }), release: () => {} }
    },
  }
  const pushTimer = setTimeout(() => {
    byIdPush[idPush] = { retainedBy: {} }
    for (const fn of listenersPush) fn()
  }, 10)
  try {
    const ref = await retainSessionWhenReady(sessionsPush as never, idPush as never, { source: 'dsh-session-distill' })
    assert.ok(ref)
    assert.equal(refreshCallsPush, 0, 'WebSocket push must avoid full disk refresh()')
    assert.equal(listenersPush.size, 0, 'subscription must clean up on resolution')
  } finally {
    clearTimeout(pushTimer)
  }

  // Case 2: WebSocket push delayed and first refresh() returns stale single-flight snapshot -> retries cleanly.
  const idRetry = 'session-created-after-stale-refresh'
  const byIdRetry: Record<string, { retainedBy: Record<string, number> }> = {}
  let refreshCallsRetry = 0
  const sessionsRetry = {
    list: {
      getSnapshot: () => ({ byId: byIdRetry }),
      subscribe: () => () => {},
    },
    async refresh() {
      refreshCallsRetry += 1
      if (refreshCallsRetry === 2) {
        byIdRetry[idRetry] = { retainedBy: {} }
      }
    },
    retain(id: string) {
      if (!byIdRetry[id]) throw new Error(`sessions.retain: unknown session ${id}`)
      return { ready: Promise.resolve({ session: { getSnapshot: () => ({ openState: 'open' }) } }), release: () => {} }
    },
  }
  await ensureSessionOpenable(sessionsRetry as never, idRetry as never, 'dsh-session-distill')
  assert.equal(refreshCallsRetry, 2, 'must retry refresh() past stale first pull')
  assert.ok(byIdRetry[idRetry])
})

test('host error detail surfaces on preview and create failures without altering bare error keys', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  let previewAttempt = 0
  const harness = await mountClientHarness({
    fetch: async url => {
      if (url.startsWith('/api/dsh-session-distill/preview?')) {
        previewAttempt += 1
        if (previewAttempt === 1) {
          return { ok: false, json: async () => ({ error: 'preview-unavailable', detail: 'disk read error' }) }
        }
        return {
          ok: true,
          json: async () => ({
            sourceTitle: 'Detail test',
            totalTurns: 1,
            defaultThroughTurn: 1,
            previewLevel: 'summary',
            previewThroughTurn: 1,
            turns: [{
              turn: 1, promptExcerpt: 'Hello', sourceTokens: 100,
              tiers: {
                outline: { tokens: 50, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                summary: { tokens: 50, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
                detailed: { tokens: 50, keptTools: 0, foldedTools: 0, droppedTools: 0, keptProblems: 0 },
              },
            }],
          }),
        }
      }
      if (url === '/api/dsh-session-distill/create') {
        return { ok: false, json: async () => ({ error: 'create-failed', detail: 'ENOSPC' }) }
      }
      return { ok: false, json: async () => ({}) }
    },
  })

  const translate = (key: string) => key
  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, { sessionId: 'session-source', messageId: 'msg-1', t: translate }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
    )
  })
  t.after(async () => {
    await TestRenderer.act(async () => { renderer.unmount() })
    harness.dispose()
  })

  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  await TestRenderer.act(async () => {
    ;(trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void)({
      currentTarget: { getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }) },
    })
  })
  const alert = renderer.root.find(node => node.props?.role === 'alert')
  const alertText = renderer.root.findAll(node => node.type === 'span' && typeof node.props?.children === 'string' && node.props.children.includes('disk read error'))
  assert.ok(alert)
  assert.equal(alertText[0]!.props.children, 'loadFailed (disk read error)')

  const retryBtn = renderer.root.find(node => node.type === 'button' && node.props?.children === 'retry')
  await TestRenderer.act(async () => {
    ;(retryBtn.props.onClick as () => void)()
  })
  const confirmBtn = renderer.root.find(node => node.props?.['data-distill-confirm'] === '')
  await TestRenderer.act(async () => {
    ;(confirmBtn.props.onClick as () => void)()
  })
  assert.equal(renderer.root.find(node => node.type === harness.Toast).props.text, 'createFailed (ENOSPC)')
})
