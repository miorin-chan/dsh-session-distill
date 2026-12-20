import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'

const require = createRequire(import.meta.url)
const TestRenderer = require('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => Promise<void>
  create: (element: React.ReactElement, options?: {
    createNodeMock?: (element: { type: string; props: Record<string, unknown> }) => unknown
  }) => {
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

interface MockNode {
  listeners: Map<string, Set<(event: Record<string, unknown>) => void>>
  addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => void
  removeEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => void
  dispatch: (type: string, event: Record<string, unknown>) => void
}

function createMockNode(): MockNode {
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>()
  return {
    listeners,
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
  }
}

interface HarnessOptions {
  reducedMotion?: boolean
  panelRect?: { left: number; top: number; width: number; height: number }
  overlayRect?: { left: number; top: number; width: number; height: number }
}

async function mountClientHarness(options: HarnessOptions = {}) {
  const code = await readFile(new URL('client.js', root), 'utf8')
  const styles: { dataset: Record<string, string>; textContent: string; removed: boolean; remove: () => void }[] = []
  const rafQueue = new Map<number, () => void>()
  let nextRafId = 1
  const windowListeners = new Map<string, Set<(event: Record<string, unknown>) => void>>()

  const overlayRect = options.overlayRect ?? { left: 0, top: 0, width: 1280, height: 900 }
  const panelRect = options.panelRect ?? { left: 240, top: 0, width: 1040, height: 900 }

  const mockDocument = {
    documentElement: { lang: 'en' },
    head: {
      appendChild(node: (typeof styles)[number]) {
        styles.push(node)
      },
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
        return { getBoundingClientRect: () => overlayRect }
      }
      if (selector === '[data-slot="main"]') {
        return { parentElement: { getBoundingClientRect: () => panelRect }, getBoundingClientRect: () => panelRect }
      }
      return null
    },
  }

  let loaded: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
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
    __ModuleLoader__: {
      load(payload: typeof loaded) { loaded = payload },
    },
  }

  const pendingFetch = () => new Promise<Response>(() => {})

  vm.runInNewContext(code, {
    window: mockWindow,
    document: mockDocument,
    URLSearchParams,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    fetch: pendingFetch,
    requestAnimationFrame(cb: () => void) {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id: number) {
      rafQueue.delete(id)
    },
  })

  assert.equal(loaded?.id, '@miorin/dsh-session-distill')

  const Button = (props: Record<string, unknown>) => React.createElement('button', props, props.children as React.ReactNode)
  const Tooltip = (props: Record<string, unknown>) => React.createElement(React.Fragment, null, props.children as React.ReactNode)
  const Tag = (props: Record<string, unknown>) => React.createElement('span', props, props.children as React.ReactNode)
  const StateDot = () => React.createElement('span', { 'data-state-dot': '' })
  const SegmentedControl = () => React.createElement('div', { 'data-segmented': '' })
  const Menu = (props: Record<string, unknown>) => React.createElement('div', null, props.anchor as React.ReactNode)
  const Icon = () => React.createElement('svg')

  const mod = loaded!.factory(id => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return jsxRuntime
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Button,
        IconChevronDownOutlineRegular: Icon,
        IconChevronLeftOutlineRegular: Icon,
        Menu,
        SegmentedControl,
        StateDot,
        Tag,
        Tooltip,
      }
    }
    throw new Error(`unexpected require: ${id}`)
  }) as { apply: (ctx: unknown) => void }

  const components = new Map<string, React.ComponentType<Record<string, unknown>>>()
  const disposers: (() => void)[] = []

  const ctx = {
    locale: {
      register: () => () => {},
      getSnapshot: () => ({ current: 'en' }),
    },
    slots: {
      inject: (_name: string, fn: () => () => void) => {
        const stop = fn()
        disposers.push(stop)
        return stop
      },
      register: (opts: { name: string }, component: React.ComponentType<Record<string, unknown>>) => {
        components.set(opts.name, component)
        return () => {}
      },
    },
    effect: (fn: () => () => void) => {
      disposers.push(fn())
    },
    get: () => undefined,
  }

  mod.apply(ctx)

  return {
    styles,
    ActionButton: components.get('conversation.chat.assistant-actions')!,
    OverlayHost: components.get('shell.overlay')!,
    flushRaf() {
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of entries) cb()
    },
    dispatchWindowKey(key: string) {
      const event = {
        key,
        defaultPrevented: false,
        isComposing: false,
        keyCode: key === 'Escape' ? 27 : 0,
        preventDefault() { this.defaultPrevented = true },
      }
      for (const fn of [...(windowListeners.get('keydown') ?? [])]) fn(event)
      return event
    },
    dispose() {
      for (const stop of disposers.reverse()) stop()
    },
  }
}

test('injected stage stylesheet uses pure non-linear transform scale with no clip-path, opacity transition, or inner wrapper', async t => {
  const harness = await mountClientHarness()
  t.after(() => harness.dispose())

  assert.equal(harness.styles.length, 1)
  const css = harness.styles[0]!.textContent

  assert.match(css, /\.dsh-distill-stage\[data-distill-motion='entering'\]\s+\.dsh-distill-surface\s*\{[^}]*transition:\s*none;/s)
  assert.match(css, /\.dsh-distill-stage\[data-distill-motion='expanding'\]\s+\.dsh-distill-surface\s*\{[^}]*transition:\s*transform 280ms cubic-bezier\(0\.32, 0\.72, 0, 1\);/s)
  assert.match(css, /\.dsh-distill-stage\[data-distill-motion='closing'\]\s+\.dsh-distill-surface\s*\{[^}]*transition:\s*transform 200ms cubic-bezier\(0\.4, 0, 1, 1\);/s)
  assert.match(css, /\.dsh-distill-stage\[data-distill-motion='closing'\]\s*\{[^}]*pointer-events:\s*none;/s)
  assert.match(css, /\.dsh-distill-stage\[data-distill-motion='open'\]\s+\.dsh-distill-surface\s*\{[^}]*will-change:\s*auto;\s*transition:\s*none;/s)
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.dsh-distill-surface\s*\{[^}]*transition:\s*none !important;/s)

  assert.equal(css.includes('clip-path'), false, 'clip-path animation must be removed')
  assert.equal(css.includes('dsh-distill-inner'), false, 'extra inner parallax layer must be removed')
  assert.equal(/transition:[^;]*opacity/.test(css), false, 'opacity transition must be removed')
})

test('stage motion scales smoothly from origin rect to open and back to scale(0) before unmounting', async t => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const harness = await mountClientHarness({
    overlayRect: { left: 0, top: 0, width: 1280, height: 900 },
    panelRect: { left: 240, top: 0, width: 1040, height: 900 },
  })
  const surfaceNode = createMockNode()
  const childNode = createMockNode()
  const translate = (key: string) => key

  let renderer!: ReturnType<typeof TestRenderer.create>
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(harness.ActionButton, {
          sessionId: 'session-source',
          messageId: 'msg-1',
          t: translate,
        }),
        React.createElement(harness.OverlayHost, {
          t: translate,
          SessionProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
          renderSlot: () => null,
        }),
      ),
      {
        createNodeMock(element) {
          if (element.props.className === 'dsh-distill-surface') return surfaceNode
          return childNode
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
    const onClick = trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void
    onClick({
      currentTarget: {
        // Center is (500, 360) in viewport -> (260, 360) relative to panelRect.left=240.
        getBoundingClientRect: () => ({ left: 486, top: 346, width: 28, height: 28 }),
      },
    })
  })

  // Frame 0: entering at scale(0) from button center, with no clipPath or opacity or inner layer.
  const findStage = () => renderer.root.findAll(node => node.props?.['data-distill-stage'] === '')
  assert.equal(findStage().length, 1)
  assert.equal(findStage()[0]!.props['data-distill-motion'], 'entering')
  assert.equal(renderer.root.findAll(node => node.props?.className === 'dsh-distill-inner').length, 0)

  const getSurfaceStyle = () => {
    const raw = renderer.root.find(node => node.props?.className === 'dsh-distill-surface').props.style as Record<string, unknown> | undefined
    return raw === undefined ? undefined : { ...raw }
  }

  assert.deepEqual(getSurfaceStyle(), {
    transformOrigin: '260px 360px',
    transform: 'scale(0)',
  })

  // Advance two animation frames -> expanding to scale(1).
  await TestRenderer.act(async () => { harness.flushRaf() })
  assert.equal(findStage()[0]!.props['data-distill-motion'], 'entering')
  await TestRenderer.act(async () => { harness.flushRaf() })
  assert.equal(findStage()[0]!.props['data-distill-motion'], 'expanding')
  assert.deepEqual(getSurfaceStyle(), {
    transformOrigin: '260px 360px',
    transform: 'scale(1)',
  })

  // Non-matching transitionend events (child element or non-transform property) must be ignored.
  await TestRenderer.act(async () => {
    surfaceNode.dispatch('transitionend', { target: childNode, propertyName: 'transform' })
    surfaceNode.dispatch('transitionend', { target: surfaceNode, propertyName: 'opacity' })
  })
  assert.equal(findStage()[0]!.props['data-distill-motion'], 'expanding')

  // Matching transform transitionend settles open and clears inline transform style.
  await TestRenderer.act(async () => {
    surfaceNode.dispatch('transitionend', { target: surfaceNode, propertyName: 'transform' })
  })
  assert.equal(findStage()[0]!.props['data-distill-motion'], 'open')
  assert.equal(getSurfaceStyle(), undefined)

  // Press Escape -> transitions directly back to scale(0) around the exact same origin.
  await TestRenderer.act(async () => {
    harness.dispatchWindowKey('Escape')
  })
  assert.equal(findStage().length, 1)
  assert.equal(findStage()[0]!.props['data-distill-motion'], 'closing')
  assert.deepEqual(getSurfaceStyle(), {
    transformOrigin: '260px 360px',
    transform: 'scale(0)',
  })

  // Matching transform transitionend immediately unmounts the stage with zero post-collapse linger.
  await TestRenderer.act(async () => {
    surfaceNode.dispatch('transitionend', { target: surfaceNode, propertyName: 'transform' })
  })
  assert.equal(findStage().length, 0)
})

test('invalid or out-of-bounds originRect falls back or clamps, and entering/reduced-motion close immediately', async t => {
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

  const findStage = () => renderer.root.findAll(node => node.props?.['data-distill-stage'] === '')
  const getSurfaceStyle = () => {
    const raw = renderer.root.find(node => node.props?.className === 'dsh-distill-surface').props.style as Record<string, unknown> | undefined
    return raw === undefined ? undefined : { ...raw }
  }
  const trigger = renderer.root.find(node => node.props?.['data-session-distill-trigger'] === '')
  const clickWithRect = (rect: DOMRectInit) => TestRenderer.act(async () => {
    const onClick = trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRectInit } }) => void
    onClick({ currentTarget: { getBoundingClientRect: () => rect } })
  })

  // Zero-sized rect is rejected -> falls back to stage center ('50% 50%').
  await clickWithRect({ left: 300, top: 300, width: 0, height: 0 })
  assert.deepEqual(getSurfaceStyle(), { transformOrigin: '50% 50%', transform: 'scale(0)' })

  // Pressing Escape while still in 'entering' closes immediately without waiting for a no-op transition.
  await TestRenderer.act(async () => { harness.dispatchWindowKey('Escape') })
  assert.equal(findStage().length, 0)

  // Out-of-bounds rect clamps within [0, panel.width] x [0, panel.height] so scaling never crosses the sidebar.
  await clickWithRect({ left: 10, top: 2000, width: 20, height: 20 })
  assert.deepEqual(getSurfaceStyle(), { transformOrigin: '0px 900px', transform: 'scale(0)' })
  await TestRenderer.act(async () => { harness.dispatchWindowKey('Escape') })
  assert.equal(findStage().length, 0)

  // Reduced motion opens directly into 'open' and closes immediately.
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
  const reducedStage = reducedRenderer.root.findAll(node => node.props?.['data-distill-stage'] === '')
  assert.equal(reducedStage.length, 1)
  assert.equal(reducedStage[0]!.props['data-distill-motion'], 'open')
  assert.equal(reducedRenderer.root.find(node => node.props?.className === 'dsh-distill-surface').props.style, undefined)

  await TestRenderer.act(async () => { reduced.dispatchWindowKey('Escape') })
  assert.equal(reducedRenderer.root.findAll(node => node.props?.['data-distill-stage'] === '').length, 0)
})
