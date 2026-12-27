/** Copy this test-only module into a plugin. No DSH process, DOM or global window required. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import type { CommandDescriptor, PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import type {
  ArbitrateKey, BeginCommandRequest, CommandClaim, ConsumeTokenRequest, InputTriggerSource,
  MenuState, SubmitAttachment, TokenSpan,
} from '@deepseek-ai/dsh-client-input-trigger/client'

type Commands = typeof import('@deepseek-ai/dsh-client-ui-commands/client')
type Triggers = typeof import('@deepseek-ai/dsh-client-input-trigger/client')
type Context = ConstructorParameters<Commands['CommandUiRuntime']>[0]
type Dispose = () => void
type Result = { kind: 'success'; text?: string } | { kind: 'error'; text: string }
type Request = { sessionId: string; line: string; attachments: readonly SubmitAttachment[] }

export interface CommandTestOptions {
  /** Project with matching client packages installed. Relative paths start at process.cwd(). */
  resolveFrom?: string
  sessionId?: string
  locale?: string
  catalog?: readonly CommandDescriptor[] | (() => readonly CommandDescriptor[] | Promise<readonly CommandDescriptor[]>)
  /** Return undefined for an unmatched command. Throw to simulate transport failure. */
  execute?: (request: Request) => Result | undefined | Promise<Result | undefined>
}

function snapshotStore<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    set(next: T) { value = next; for (const notify of listeners) notify() },
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn) },
  }
}

/** Run the published /client entries through their own module factories. */
function loadClients(root: string | undefined, errors: unknown[][]) {
  const require = createRequire(root ? resolve(root, 'package.json') : import.meta.url)
  const names = ['@deepseek-ai/dsh-client-commands', '@deepseek-ai/dsh-client-ui-commands', '@deepseek-ai/dsh-client-input-trigger']
  const versions = names.map(name => {
    try { return require(`${name}/package.json`).version as string }
    catch (cause) {
      throw new Error(`Cannot load ${name}. Set DSH_COMMAND_TEST_ROOT to a project with the DSH client packages and React.`, { cause })
    }
  })
  assert.ok(versions.every(v => v === versions[0]), `DSH client versions differ: ${versions.join(' / ')}`)
  const modules: Record<string, unknown> = {
    react: require('react'), 'react/jsx-runtime': require('react/jsx-runtime'),
    '@deepseek-ai/dsh-client-ui-primitives/client': {},
    '@deepseek-ai/dsh-client-store': { createSnapshotStore: snapshotStore },
    '@deepseek-ai/cordis': { Service: class {
      ctx: unknown
      constructor(ctx: { provide?: (name: string, value: unknown) => void }, name?: string) {
        this.ctx = ctx
        if (typeof name === 'string') ctx.provide?.(name, this)
      }
    } },
  }
  function load<T>(name: string): T {
    let client: T | undefined
    const loader = { load({ factory }: { factory: (get: (id: string) => unknown) => T }) {
      client = factory(id => {
        assert.ok(Object.hasOwn(modules, id), `Missing test module: ${id}`)
        return modules[id]
      })
    } }
    const source = readFileSync(require.resolve(`${name}/client`), 'utf8')
    const logger = Object.create(console, { error: { value: (...args: unknown[]) => errors.push(args) } })
    new Function('window', 'console', source)({ __ModuleLoader__: loader }, logger)
    assert.ok(client, `${name} did not register its client factory`)
    return client
  }
  modules['@deepseek-ai/dsh-client-commands/client'] = load(names[0])
  return { commands: load<Commands>(names[1]), triggers: load<Triggers>(names[2]), version: versions[0] }
}

export function createCommandTest(options: CommandTestOptions = {}) {
  const { resolveFrom = process.env.DSH_COMMAND_TEST_ROOT, sessionId = 'session-1', catalog = [] } = options
  const errors: unknown[][] = []
  const { commands, triggers, version } = loadClients(resolveFrom, errors)
  const effects = new Set<Dispose>()
  function effect(install: () => Dispose) {
    const cleanup = install()
    const off = () => { if (effects.delete(off)) cleanup() }
    effects.add(off)
    return off
  }
  const listeners = new Map<string, () => void>()
  const on = (name: string, fn: () => void) => { listeners.set(name, fn) }
  let active = options.locale ?? 'en'
  const dictionaries = new Map<string, Record<string, Record<string, string>>>()
  const locale = {
    getLocale: () => ({ active }),
    register(namespace: string, dict: Record<string, Record<string, string>>) {
      dictionaries.set(namespace, dict)
      return () => { dictionaries.delete(namespace) }
    },
    bind: (namespace: string) => (key: string, params?: Record<string, unknown>) => {
      const dict = dictionaries.get(namespace)
      const text = dict?.[active]?.[key] ?? dict?.[active.split('-')[0]]?.[key] ?? dict?.en?.[key] ?? key
      return text.replace(/\{(\w+)\}/g, (part, name) => String(params?.[name] ?? part))
    },
  }
  const notices: string[] = []
  const requests: Request[] = []
  const results: Result[] = []
  const remote = {
    $on: on,
    commands: {
      list: async () => ({ ok: true, value: typeof catalog === 'function' ? await catalog() : catalog }),
      async execute(id: string, line: string, attachments: readonly SubmitAttachment[]) {
        const request = { sessionId: id, line, attachments }
        requests.push(request)
        const result = await options.execute?.(request)
        if (result) results.push(result)
        return { ok: true, value: result && { commandId: `cmd-${requests.length}`, result } }
      },
    },
  }
  const state = snapshotStore({ draft: '', draftRev: 0, attachmentIds: [] as readonly string[], phase: 'plain', occurrences: [], queue: [] })
  let claim: CommandClaim | undefined
  let keyboard = false
  let disposed = false
  function edit(draft: string, attachmentIds: readonly string[] = [], caret = draft.length) {
    assert.ok(!disposed, 'command test disposed')
    claim = undefined
    const draftRev = state.getSnapshot().draftRev + 1
    state.set({ ...state.getSnapshot(), draft, draftRev, attachmentIds, phase: 'plain' })
    controller.track(draft, caret, { tier: 'plain' }, draftRev)
    return flush()
  }
  function replace(span: TokenSpan, text: string, next?: CommandClaim) {
    const { draft, draftRev, attachmentIds } = state.getSnapshot()
    if (draftRev !== span.draftRev) return false
    const commit = () => {
      if (disposed || state.getSnapshot().draftRev !== draftRev) return
      void edit(draft.slice(0, span.start) + text + draft.slice(span.end), attachmentIds, span.start + text.length)
      claim = next
    }
    // A keyboard pick can run inside an uncommitted editor transaction.
    if (keyboard) queueMicrotask(commit)
    else commit()
    return true
  }
  const input = {
    state, setDraft: (text: string) => { void edit(text, state.getSnapshot().attachmentIds) },
    focus() {}, notify: (_level: string, text: string) => notices.push(text),
    submit: () => assert.fail('Unexpected ordinary chat submission'),
  }
  const actx = {
    effect, get: (key: string) => key === 'conversation' ? { input: { for: () => input } } : undefined,
    bail(_: unknown, event: string, request: ConsumeTokenRequest | BeginCommandRequest | { text: string; span: TokenSpan }) {
      if (event === 'slash/input-begin-command' && 'claim' in request) return replace(request.span, request.claim.token, request.claim)
      if (event === 'slash/input-insert-text' && 'text' in request) return replace(request.span, request.text)
      if (event !== 'slash/input-consume-token' || !('guard' in request)) assert.fail(`Unsupported editor event: ${event}`)
      if (request.guard.kind === 'span') return replace(request.guard.span, '')
      const { draft, attachmentIds } = state.getSnapshot()
      if (draft.trim() !== request.guard.token) return false
      void edit('', attachmentIds)
      return true
    },
  } as unknown as Context
  const binding = { sessionId, ctx: actx, session: { sessionId, getSnapshot: () => ({ openState: 'open' }) } }
  const sessions = {
    sessionOf: () => binding.session, binding: () => binding, scope: () => actx, subagentAddress: () => undefined,
    using: (_id: string, _opts: unknown, run: (ref: { binding: typeof binding }) => unknown) => run({ binding }),
  }
  const services: Record<string, unknown> = { locale, sessions }
  const ctx = {
    locale, effect, on, remote, plugin() {}, inject() {},
    provide: (name: string, value: unknown) => { services[name] = value },
    get: (key: string) => services[key],
    events: { dispatch: () => [] },
  } as unknown as Context
  const registry = new triggers.InputTriggerService(ctx)
  const sources = new Set<InputTriggerSource>()
  const inputTriggers = {
    registerSource(source: InputTriggerSource) {
      const unregister = registry.registerSource(source)
      sources.add(source)
      return effect(() => () => { unregister(); sources.delete(source) })
    },
    sessionOf: registry.sessionOf.bind(registry),
  }
  services.inputTriggers = inputTriggers
  // Register the real built-in command dictionary and CommandUiRuntime without mounting React slots.
  commands.apply(ctx)
  const commandUi = services.commandUi as InstanceType<Commands['CommandUiRuntime']>
  assert.ok(commandUi instanceof commands.CommandUiRuntime)
  const controller = registry.sessionOf(actx)
  assert.ok(controller instanceof triggers.InputTriggerController)
  const popup = commandUi.popupFor(actx)
  const menu = (): MenuState => controller.menu.getSnapshot()
  const popupState = (): PopupState => popup.state.getSnapshot()
  function rows() {
    const { groups, highlight } = menu()
    return groups.flatMap(group => group.items.map((item, index) => ({
      ...item, source: group.source, index, highlighted: highlight?.source === group.source && highlight.index === index,
    })))
  }
  return {
    version, commandUi, inputTriggers, sources, locale, controller, input, actx, requests, results, notices, errors,
    edit, rows, menu, popup, popupState, flush,
    get claim() { return claim },
    async setLocale(id: string) { active = id; listeners.get('locale/change')?.(); await flush() },
    async refreshCatalog() { listeners.get('commands/change')?.(); await flush(); controller.refreshOpenMenu(); await flush() },
    key(key: ArbitrateKey, composing = false) {
      keyboard = true
      try { return controller.arbitrate(key, composing) } finally { keyboard = false }
    },
    pick(name: string, source?: string) {
      const matches = rows().filter(row => row.name === name && (source === undefined || row.source === source))
      assert.equal(matches.length, 1, `Expected one menu item named ${name}`)
      controller.pick(matches[0].source, matches[0].index)
    },
    async adjudicate() {
      const before = state.getSnapshot()
      state.set({ ...before, phase: 'adjudicating' })
      try {
        return await controller.adjudicate(before.draft.trim(), new AbortController().signal, { attachments: before.attachmentIds.length })
      } finally {
        if (state.getSnapshot().draftRev === before.draftRev) state.set(before)
      }
    },
    dispose() {
      disposed = true
      for (const off of [...effects].reverse()) off()
      listeners.clear()
      assert.deepEqual(errors, [], 'Unhandled DSH diagnostic. Assert and remove expected entries with errors.splice(0).')
    },
  }
}
