import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { formatDistillPreviewSessionId } from '../lib/distill-protocol.js'

const require = createRequire(import.meta.url)
const TestRenderer = require('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => Promise<void>
  create: (element: React.ReactElement) => {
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
}

async function mountClientHarness(options: HarnessOptions = {}) {
  const code = await readFile(new URL('client.js', root), 'utf8')
  const styles: { dataset: Record<string, string>; textContent: string; removed: boolean; remove: () => void }[] = []
  const windowListeners = new Map<string, Set<(event: Record<string, unknown>) => void>>()
  let overlayQueries = 0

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
        overlayQueries++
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

  vm.runInNewContext(code, {
    window: mockWindow,
    document: mockDocument,
    URLSearchParams,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    fetch: () => new Promise<Response>(() => {}),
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

  mod.apply({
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
  })

  return {
    styles,
    Tooltip,
    get overlayQueries() { return overlayQueries },
    ActionButton: components.get('conversation.chat.assistant-actions')!,
    OverlayHost: components.get('shell.overlay')!,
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
