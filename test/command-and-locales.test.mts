import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'
import { createCommandTest } from '../fixtures/command-test.mts'

const root = new URL('../', import.meta.url)

async function loadClientModule() {
  const code = await readFile(new URL('client.js', root), 'utf8')
  let loaded: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
  vm.runInNewContext(code, {
    window: { __ModuleLoader__: { load(payload: typeof loaded) { loaded = payload } } },
    URLSearchParams,
    AbortController,
    document: { head: null, documentElement: { lang: 'zh' } },
  })
  assert.equal(loaded?.id, '@miorin/dsh-session-distill')
  return loaded!.factory(id => {
    if (id === 'react') {
      return {
        useEffect: () => {},
        useMemo: (fn: () => unknown) => fn(),
        useRef: (v: unknown) => ({ current: v }),
        useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => {}],
      }
    }
    if (id === 'react/jsx-runtime') {
      return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
    }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Button: () => null,
        IconChevronDownOutlineRegular: () => null,
        Input: () => null,
        Menu: () => null,
        Modal: () => null,
        SegmentedControl: () => null,
        StateDot: () => null,
      }
    }
    throw new Error(`unexpected require: ${id}`)
  }) as { inject: readonly string[]; apply: (ctx: unknown) => void }
}

test('locale json metadata matches across all 8 languages and declares detail docs', async () => {
  for (const locale of ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']) {
    const raw = JSON.parse(await readFile(new URL(`locale/${locale}.json`, root), 'utf8')) as {
      meta: { title: string; description: string; detail: string }
    }
    assert.ok(raw.meta.title.length > 0)
    assert.ok(raw.meta.description.length > 0)
    assert.equal(raw.meta.detail, `docs/DETAIL.${locale}.md`)
    const detail = await readFile(new URL(raw.meta.detail, root), 'utf8')
    assert.ok(detail.trim().length > 0)
  }
})

test('built client registers /distill command, supports zh/en search and locale switch, and cleans up on dispose', async t => {
  const mod = await loadClientModule()
  assert.deepEqual([...mod.inject], ['locale', 'slots'])

  const app = createCommandTest({ locale: 'zh' })
  t.after(app.dispose)

  const slotsRegistered: { name: string; id?: string; key?: string }[] = []
  const disposers: (() => void)[] = []
  const dict = new Map<string, Record<string, Record<string, string>>>()
  const injectedCallbacks: (() => void)[] = []

  const ctx = {
    locale: {
      register(ns: string, labels: Record<string, Record<string, string>>) {
        dict.set(ns, labels)
        app.locale.register(ns, labels)
        return () => { dict.delete(ns) }
      },
      bind(ns: string) {
        return app.locale.bind(ns)
      },
    },
    slots: {
      inject(_name: string, fn: () => () => void) {
        const stop = fn()
        disposers.push(stop)
        return stop
      },
      register(options: { name: string; id?: string; key?: string }) {
        slotsRegistered.push(options)
        return () => {}
      },
    },
    effect(fn: () => () => void) {
      disposers.push(fn())
    },
    get(name: string) {
      if (name === 'sessions') return { subagentAddress: () => undefined }
      return undefined
    },
    inject(services: string[], fn: (scope: unknown) => void) {
      if (services.includes('commandUi')) {
        injectedCallbacks.push(() => fn({
          commandUi: app.commandUi,
          effect(cb: () => () => void) { disposers.push(cb()) },
        }))
      }
    },
  }

  mod.apply(ctx)
  for (const run of injectedCallbacks) run()

  // Verify assistant-actions uses list-slot `id` (never `key`).
  const actionSlot = slotsRegistered.find(s => s.name === 'conversation.chat.assistant-actions')
  assert.ok(actionSlot)
  assert.equal(actionSlot.id, 'dsh-session-distill')
  assert.equal(actionSlot.key, undefined)

  // Verify 8-locale key parity inside registered client labels.
  const registered = dict.get('dsh-session-distill')
  assert.ok(registered)
  const expectedKeys = Object.keys(registered.en!).sort()
  for (const locale of ['zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']) {
    assert.deepEqual(Object.keys(registered[locale]!).sort(), expectedKeys, `locale ${locale} key mismatch`)
  }

  // Verify /distill search in zh.
  await app.edit('/提炼')
  const zhRows = app.rows()
  assert.ok(zhRows.some(row => row.name === 'distill' && row.label === '提炼会话'), `unexpected zh rows: ${JSON.stringify(zhRows)}`)

  // Switch locale to en at runtime and search /distill.
  await app.setLocale('en')
  await app.edit('/distill')
  const enRows = app.rows()
  const distillRow = enRows.find(row => row.name === 'distill')
  assert.ok(distillRow)
  assert.equal(distillRow.label, 'Distill session')

  // Pressing Enter triggers action without leaving /distill in the draft.
  assert.equal(app.key('enter'), 'pick-highlighted')
  await app.flush()
  assert.equal(app.input.state.getSnapshot().draft, '')

  // Cleanup removes the command cleanly.
  for (const stop of disposers.reverse()) stop()
  await app.edit('/distill')
  assert.equal(app.rows().some(row => row.name === 'distill'), false)
})
