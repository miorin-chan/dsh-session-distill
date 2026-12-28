import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  assertEightLocaleParity,
  createTestContext,
  DSH_LOCALES,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import { createCommandTest } from '@miorin/dsh-plugin-test-kit/command-test'
import { formatDistillPreviewSessionId } from '../lib/distill-protocol.js'

const root = new URL('../', import.meta.url)

const bundle = loadClientBundle<{ inject: readonly string[]; apply: (ctx: unknown) => void }>(
  new URL('client.js', root),
  {
    expectedId: '@miorin/dsh-session-distill',
    primitiveOverrides: {
      focusWithoutRing: () => {},
      isBehindModal: () => false,
      modalSelector: '[role="dialog"][aria-modal="true"], [data-menu-popup]',
    },
  },
)

test('locale json metadata matches across all 8 languages and declares detail docs', async () => {
  for (const locale of DSH_LOCALES) {
    const raw = JSON.parse(await readFile(new URL(`locale/${locale}.json`, root), 'utf8')) as {
      meta: { title: string; description: string; detail?: string }
    }
    assert.ok(raw.meta.title.length > 0)
    assert.ok(raw.meta.description.length > 0)
    const detail = locale === 'en' ? 'docs/DETAIL.md' : locale === 'zh' ? 'docs/DETAIL.zh.md' : undefined
    assert.equal(raw.meta.detail, detail, locale)
    if (detail !== undefined) assert.ok((await readFile(new URL(detail, root), 'utf8')).trim().length > 0, locale)
  }
})

test('built client declares native preview slot, registers /distill with preview exclusion, and cleans up on dispose', async t => {
  assert.deepEqual([...bundle.plugin.inject], ['locale', 'slots'])

  const app = createCommandTest({ locale: 'zh' })
  t.after(app.dispose)

  const ctx = createTestContext({
    activeLocale: 'zh',
    services: {
      sessions: { subagentAddress: () => undefined },
      commandUi: app.commandUi,
    },
  })
  t.after(async () => { await ctx.dispose() })

  bundle.plugin.apply(ctx)

  // Verify assistant-actions uses list-slot `id` (never `key`).
  const actionSlot = ctx.slots.require('conversation.chat.assistant-actions')
  assert.equal(actionSlot.options.id, 'dsh-session-distill')
  assert.equal(actionSlot.options.key, undefined)

  // Verify shell.overlay declares the session-scoped native conversation slot and registers it.
  const overlaySlot = ctx.slots.require('shell.overlay')
  assert.deepEqual(JSON.parse(JSON.stringify(overlaySlot.options.children)), {
    'dshSessionDistill.conversation': { kind: 'single', scope: 'session' },
  })
  assert.ok(ctx.slots.has('dshSessionDistill.conversation'))

  // Verify 8-locale parity inside registered client labels.
  assertEightLocaleParity(ctx.locale.getNamespace('dsh-session-distill'))

  // Verify /distill search in zh.
  await app.edit('/提炼')
  const zhRows = app.rows()
  assert.ok(zhRows.some(row => row.name === 'distill' && row.label === '提炼会话'), `unexpected zh rows: ${JSON.stringify(zhRows)}`)

  // Switch locale to en at runtime and search /distill.
  ctx.locale.setLocale('en')
  await app.setLocale('en')
  await app.edit('/distill')
  const enRows = app.rows()
  const distillRow = enRows.find(row => row.name === 'distill')
  assert.ok(distillRow)
  assert.equal(distillRow.label, 'Distill session')

  // Verify /distill is hidden inside ephemeral preview sessions.
  let capturedDef: { available: (input: { sessionId: string }) => boolean } | undefined
  const previewCtx = createTestContext({
    activeLocale: 'en',
    services: {
      sessions: { subagentAddress: () => undefined },
      commandUi: {
        register(def: typeof capturedDef) {
          capturedDef = def
          return () => {}
        },
      },
    },
  })
  bundle.plugin.apply(previewCtx)
  assert.ok(capturedDef)
  assert.equal(capturedDef.available({ sessionId: 'session-normal' }), true)
  assert.equal(capturedDef.available({ sessionId: formatDistillPreviewSessionId(1) }), false)
  await previewCtx.dispose()
  previewCtx.assertClean()

  // Pressing Enter triggers action without leaving /distill in the draft.
  assert.equal(app.key('enter'), 'pick-highlighted')
  await app.flush()
  assert.equal(app.input.state.getSnapshot().draft, '')

  // Cleanup removes the command cleanly.
  await ctx.dispose()
  ctx.assertClean()
  await app.edit('/distill')
  assert.equal(app.rows().some(row => row.name === 'distill'), false)
})
