import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSessionHeader, checkSessionLog, SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  createDistillHostHandlers,
  DISTILL_CREATE_PATH,
  DISTILL_PREVIEW_PATH,
  DISTILL_PREVIEW_SESSION_PATH,
  type DistilledSeedEvent,
} from '../lib/distill-host.js'
import {
  formatDistillPreviewSessionId,
  isDistillPreviewSessionId,
} from '../lib/distill-protocol.js'

function makeSourceEvents() {
  return [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
    {
      type: 'system/message', seq: 2, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 's0', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
    },
    { type: 'session/title', seq: 3, data: { title: 'Original Chat', messageSeqs: [], source: { kind: 'user' } } },
    {
      type: 'user/message', seq: 4, surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'First question' }] },
    },
    {
      type: 'assistant/message', seq: 5, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'm' }, content: [{ type: 'text', text: 'First answer' }] } },
    },
    { type: 'step/end', seq: 6, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

interface FakeMemoryData {
  readonly header: Record<string, unknown>
  readonly inheritedEventCount: number
  readonly writable: boolean
  readonly seq: number
  readonly isEmpty: boolean
  snapshotEvents(): readonly unknown[]
  append(batch: readonly unknown[]): void
  fork(): Promise<never>
}

function assertValidSeedLog(
  id: string,
  header: SessionHeader,
  events: readonly unknown[],
): void {
  assert.ok(events.length > 0, 'seed events must be non-empty')
  const checked = checkSessionLog(
    SessionId(id),
    header,
    events as readonly SessionEvent[],
    undefined,
    'snapshot',
  )
  assert.equal(checked.events.length, events.length)
}

function makeFakeDeps(sessions: Map<string, { header: Record<string, unknown>; events: unknown[]; agentPreset?: string }>) {
  const created: { id: string; meta: Record<string, unknown>; seed: readonly DistilledSeedEvent[]; steps: string[] }[] = []
  const previews = new Map<string, { header: Record<string, unknown>; events: readonly unknown[]; detached: boolean; data: FakeMemoryData }>()
  const previewDetaches: string[] = []
  const liveAppends: string[] = []
  const attached: { workspaceId: string; sessionId: string }[] = []
  const resolved: string[] = []
  const stateCalls: { key: string; headerId: string }[] = []

  const deps = {
    sessionQuery: {
      async observeSession(sessionId: string) {
        const entry = sessions.get(sessionId)
        if (!entry) {
          const err = new Error('not found') as Error & { code: string }
          err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
          throw err
        }
        return {
          header: entry.header,
          events: entry.events,
          projections: { values: entry.agentPreset ? { agentPreset: entry.agentPreset } : {} },
          [Symbol.dispose]() {},
        } as never
      },
    },
    sessionData: {
      async create(
        sessionId: string,
        meta: Record<string, unknown>,
        options?: { readonly seed?: readonly DistilledSeedEvent[] },
      ) {
        const record = { id: sessionId, meta, seed: options?.seed ?? [], steps: ['create'] }
        created.push(record)
        return {
          async flush() { record.steps.push('data.flush') },
          async close() { record.steps.push('data.close') },
        }
      },
      getState(data: unknown, key: string) {
        const headerId = String((data as { header?: { id?: string } }).header?.id ?? '')
        stateCalls.push({ key, headerId })
        return { state: 'fake' }
      },
    },
    sessions: {
      get(sessionId: string) {
        const entry = previews.get(sessionId)
        return entry && !entry.detached ? entry : undefined
      },
      prepare(data: unknown) {
        const maybeMem = data as Partial<FakeMemoryData> & { header?: Record<string, unknown> }
        if (maybeMem.header && maybeMem.writable === true) {
          const id = String(maybeMem.header.id)
          const events = maybeMem.snapshotEvents?.() ?? []
          const record = { header: maybeMem.header, events, detached: false, data: maybeMem as FakeMemoryData }
          previews.set(id, record)
          return {
            id,
            append() {
              liveAppends.push(id)
              return []
            },
          }
        }
        const record = created.at(-1)!
        record.steps.push('prepare')
        return {
          id: record.id,
          append() {
            liveAppends.push(record.id)
            return []
          },
        }
      },
      enter(session: { readonly id: string }) {
        const preview = previews.get(session.id)
        if (preview) {
          return () => {
            preview.detached = true
            previewDetaches.push(session.id)
          }
        }
        created.at(-1)!.steps.push('enter')
        return () => { created.at(-1)!.steps.push('detach') }
      },
      announce(session: { readonly id: string }) {
        if (!previews.has(session.id)) {
          created.at(-1)!.steps.push('announce')
        }
      },
    },
    workspaceRegistry: {
      get(id: string) {
        return id === 'ws-1'
          ? {
              id: 'ws-1',
              defaultEnvironmentId: 'env-1',
              sessionIds: ['session-ok'],
              async attachSession(sid: string) { attached.push({ workspaceId: id, sessionId: sid }) },
            }
          : undefined
      },
      list() {
        return [{
          id: 'ws-1',
          defaultEnvironmentId: 'env-1',
          sessionIds: ['session-ok'],
          async attachSession(sid: string) { attached.push({ workspaceId: 'ws-1', sessionId: sid }) },
        }]
      },
      environments: {
        mainDirectory(envId: string) {
          if (envId !== 'env-1') throw new Error(`unknown environment: ${envId}`)
          return '/repo'
        },
      },
    },
    sessionController: {
      async resolveAgent(sid: string) { resolved.push(sid) },
    },
    signal: new AbortController().signal,
  }
  return { deps, created, previews, previewDetaches, liveAppends, attached, resolved, stateCalls }
}

test('preview mounts an ephemeral in-memory side session and create releases it while persisting only the real session', async () => {
  const store = new Map([
    ['session-ok', { header: { id: 'session-ok', cwd: '/repo', origin: 'user' }, events: makeSourceEvents(), agentPreset: 'standard' }],
  ])
  const { deps, created, previews, previewDetaches, liveAppends, attached, resolved, stateCalls } = makeFakeDeps(store)
  const { handlePreview, handleCreate, isPreviewSession, disposePreviews } = createDistillHostHandlers(deps)

  const previewRes = await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-ok&anchorMessageId=a1&locale=zh&level=outline&throughTurn=1`))
  assert.equal(previewRes.status, 200)
  const preview = await previewRes.json() as {
    sourceTitle: string
    totalTurns: number
    defaultThroughTurn: number
    workspaceId: string
    agentPreset: string
    previewSessionId: string
    previewLevel: string
    previewThroughTurn: number
  }
  assert.equal(preview.sourceTitle, 'Original Chat')
  assert.equal(preview.totalTurns, 1)
  assert.equal(preview.defaultThroughTurn, 1)
  assert.equal(preview.workspaceId, 'ws-1')
  assert.equal(preview.agentPreset, 'standard')
  assert.equal(preview.previewLevel, 'outline')
  assert.equal(preview.previewThroughTurn, 1)
  assert.equal(isDistillPreviewSessionId(preview.previewSessionId), true)
  assert.equal(isPreviewSession(preview.previewSessionId), true)
  assert.equal(created.length, 0, 'preview must never call sessionData.create')
  assert.equal(attached.length, 0, 'preview must never attach to a workspace')
  assert.equal(resolved.length, 0, 'preview must never call resolveAgent')

  const previewRecord = previews.get(preview.previewSessionId)
  assert.ok(previewRecord)
  assert.equal(previewRecord.header.version, 4)
  assert.equal(previewRecord.header.origin, 'side')
  assert.equal(previewRecord.header.parentSession, 'session-ok')
  assert.equal(previewRecord.header.cwd, '/repo')
  assert.equal(previewRecord.header.agentPreset, 'standard')
  assert.equal(previewRecord.header.isSeeded, false)
  assert.equal(previewRecord.detached, false)
  assert.equal(previewRecord.data.seq, previewRecord.events.length)
  assert.equal(previewRecord.data.isEmpty, false)
  assert.equal(Object.isFrozen(previewRecord.events[0]), true)
  assertValidSeedLog(preview.previewSessionId, previewRecord.header as unknown as SessionHeader, previewRecord.events)
  assert.deepEqual(liveAppends, [], 'preview must seed before prepare instead of calling live append')
  await assert.rejects(() => previewRecord.data.fork())
  // Verify getState delegates with the read-only view.
  const withGetState = previewRecord.data as unknown as { getState(key: string): unknown }
  assert.deepEqual(withGetState.getState('title'), { state: 'fake' })
  assert.deepEqual(stateCalls, [{ key: 'title', headerId: preview.previewSessionId }])

  const createRes = await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'session-ok',
      level: 'summary',
      throughTurn: 1,
      title: 'Distilled Chat',
      workspaceId: 'ws-1',
      previewSessionId: preview.previewSessionId,
    }),
  }))
  assert.equal(createRes.status, 201)
  const body = await createRes.json() as { ok: true; sessionId: string }
  assert.equal(body.ok, true)
  assert.match(body.sessionId, /^session-/)
  assert.equal(isDistillPreviewSessionId(body.sessionId), false)
  assert.equal(created.length, 1)
  assert.deepEqual(created[0]!.meta, { cwd: '/repo', agentPreset: 'standard' })
  assertValidSeedLog(body.sessionId, buildSessionHeader(SessionId(body.sessionId), created[0]!.meta), created[0]!.seed)
  assert.deepEqual(created[0]!.steps, ['create', 'prepare', 'data.flush', 'data.close'])
  assert.deepEqual(liveAppends, [], 'create must seed before prepare instead of calling live append')
  assert.deepEqual(attached, [{ workspaceId: 'ws-1', sessionId: body.sessionId }])
  assert.deepEqual(resolved, [body.sessionId])
  assert.deepEqual(previewDetaches, [preview.previewSessionId])
  disposePreviews()
})

test('preview-session condition updates never invoke live append, and rollback cleans up failed announce/flush', async () => {
  const store = new Map([
    ['session-ok', { header: { id: 'session-ok', cwd: '/repo', origin: 'user' }, events: makeSourceEvents() }],
  ])
  const { deps, previews, previewDetaches, liveAppends, created, attached, resolved } = makeFakeDeps(store)
  const { handlePreviewSession, disposePreviews } = createDistillHostHandlers(deps)

  for (const level of ['outline', 'summary', 'detailed'] as const) {
    const res = await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update', sessionId: 'session-ok', level, throughTurn: 1 }),
    }))
    assert.equal(res.status, 200)
    const { previewSessionId } = await res.json() as { ok: true; previewSessionId: string }
    const entry = previews.get(previewSessionId)!
    assertValidSeedLog(previewSessionId, entry.header as unknown as SessionHeader, entry.events)
  }
  assert.deepEqual(liveAppends, [])
  disposePreviews()

  // Failed announce during preview mount must detach once without retaining the slot in the pool.
  const detachesBefore = previewDetaches.length
  const failingPreview = createDistillHostHandlers({
    ...deps,
    sessions: { ...deps.sessions, announce() { throw new Error('announce vetoed') } },
  })
  const failedPreviewRes = await failingPreview.handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'update', sessionId: 'session-ok', level: 'summary', throughTurn: 1 }),
  }))
  assert.equal(failedPreviewRes.status, 500)
  assert.equal(previewDetaches.length, detachesBefore + 1)
  assert.equal(previews.get(previewDetaches.at(-1)!)?.detached, true)
  failingPreview.disposePreviews()
  assert.equal(previewDetaches.length, detachesBefore + 1, 'failed mount must not remain in active pool')

  // Failed flush during create must still close data without workspace or agent side effects.
  const failingCreate = createDistillHostHandlers({
    ...deps,
    sessionData: {
      ...deps.sessionData,
      async create(sessionId, meta, options) {
        const handle = await deps.sessionData.create(sessionId, meta, options)
        return {
          ...handle,
          async flush() {
            await handle.flush()
            throw new Error('disk full')
          },
        }
      },
    },
  })
  const failedCreateRes = await failingCreate.handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session-ok', level: 'summary', throughTurn: 1, title: 'Fail' }),
  }))
  assert.equal(failedCreateRes.status, 500)
  assert.deepEqual(created.at(-1)!.steps, ['create', 'prepare', 'data.flush', 'data.close'])
  assert.deepEqual(attached, [])
  assert.deepEqual(resolved, [])
})

test('preview-session swaps, releases, enforces 8-slot LRU eviction, and disposes remaining sessions', async () => {
  const store = new Map([
    ['session-ok', { header: { id: 'session-ok', cwd: '/repo', origin: 'user' }, events: makeSourceEvents() }],
  ])
  const { deps, previewDetaches } = makeFakeDeps(store)
  const { handlePreviewSession, disposePreviews } = createDistillHostHandlers(deps)

  // Mount 9 sessions in sequence; the 9th must evict the 1st.
  const ids: string[] = []
  for (let i = 0; i < 9; i += 1) {
    const res = await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'update',
        sessionId: 'session-ok',
        level: i % 2 === 0 ? 'summary' : 'outline',
        throughTurn: 1,
        title: `Preview ${i}`,
      }),
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: true; previewSessionId: string }
    ids.push(body.previewSessionId)
  }
  assert.equal(ids[0], formatDistillPreviewSessionId(1))
  assert.equal(ids[7], formatDistillPreviewSessionId(8))
  assert.equal(ids[8], formatDistillPreviewSessionId(9), '9th mount must allocate a fresh monotonic slot instead of colliding with evicted slot 1')
  assert.equal(previewDetaches.includes(ids[0]!), true, '9th mount must evict oldest active preview')

  // Swap with explicit previousPreviewSessionId detaches the previous slot.
  const swapRes = await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'update',
      sessionId: 'session-ok',
      level: 'detailed',
      throughTurn: 1,
      previousPreviewSessionId: ids[1],
    }),
  }))
  assert.equal(swapRes.status, 200)
  const swapped = await swapRes.json() as { ok: true; previewSessionId: string }
  assert.equal(previewDetaches.includes(ids[1]!), true, 'update must release previousPreviewSessionId')

  // Explicit release detaches the swapped session.
  const relRes = await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'release', previewSessionId: swapped.previewSessionId }),
  }))
  assert.equal(relRes.status, 200)
  assert.equal(previewDetaches.includes(swapped.previewSessionId), true)

  // disposePreviews detaches all remaining active previews.
  disposePreviews()
  for (const id of ids) {
    assert.equal(previewDetaches.includes(id), true, `expected ${id} detached on dispose`)
  }
})

test('preview, preview-session, and create reject invalid params, preview sources, missing, subagent, and empty sessions', async () => {
  const store = new Map([
    ['session-sub', { header: { id: 'session-sub', cwd: '/repo', origin: 'subagent' }, events: makeSourceEvents() }],
    ['session-empty', { header: { id: 'session-empty', cwd: '/repo', origin: 'user' }, events: [] }],
  ])
  const { deps, created, previews } = makeFakeDeps(store)
  const { handlePreview, handlePreviewSession, handleCreate } = createDistillHostHandlers(deps)
  const previewId = formatDistillPreviewSessionId(1)

  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}`))).status, 400)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-empty&level=bogus`))).status, 400)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-empty&historyMode=bogus`))).status, 400)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-empty&throughTurn=0`))).status, 400)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=${previewId}`))).status, 400)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=missing`))).status, 404)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-sub`))).status, 403)

  // Empty session returns 200 without mounting a preview session.
  const emptyPreview = await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-empty`))
  assert.equal(emptyPreview.status, 200)
  assert.equal(((await emptyPreview.json()) as { previewSessionId?: string }).previewSessionId, undefined)
  assert.equal(previews.size, 0)

  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: '{bad json',
  }))).status, 400)
  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'nope' }),
  }))).status, 400)
  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'release', previewSessionId: 'session-not-a-preview' }),
  }))).status, 400)
  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'update', sessionId: previewId, level: 'summary', throughTurn: 1 }),
  }))).status, 400)
  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'update', sessionId: 'session-sub', level: 'summary', throughTurn: 1 }),
  }))).status, 403)
  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'update', sessionId: 'missing', level: 'summary', throughTurn: 1 }),
  }))).status, 404)
  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'update', sessionId: 'session-empty', level: 'summary', throughTurn: 1, historyMode: 'invalid' }),
  }))).status, 400)
  assert.equal((await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST', body: JSON.stringify({ action: 'update', sessionId: 'session-empty', level: 'summary', throughTurn: 1 }),
  }))).status, 409)

  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: '{bad json',
  }))).status, 400)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: previewId, level: 'summary', throughTurn: 1, title: 'x' }),
  }))).status, 400)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: 'session-empty', level: 'invalid', throughTurn: 1, title: 'x' }),
  }))).status, 400)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: 'session-empty', level: 'summary', throughTurn: 1, historyMode: 'invalid', title: 'x' }),
  }))).status, 400)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: 'session-sub', level: 'summary', throughTurn: 1, title: 'x' }),
  }))).status, 403)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: 'session-empty', level: 'summary', throughTurn: 1, title: 'x' }),
  }))).status, 409)
  assert.equal(created.length, 0)
})

test('preview, preview-session, and create propagate historyMode across transcript and compacted modes', async () => {
  const compactedEvents = [
    ...makeSourceEvents(),
    { type: 'turn/start', seq: 8, data: { turn: 2 } },
    { type: 'step/start', seq: 9, data: { turn: 2, step: 1 } },
    {
      type: 'user/message', seq: 10, surfaceOp: { op: 'replace', startSeq: 4, endSeq: 5 }, sourceEventSeqs: [4, 5],
      data: { id: 'cmp-1', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'HOST_COMPACT_SUMMARY' }] },
    },
    {
      type: 'user/message', seq: 11, surfaceOp: 'append',
      data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Second question' }] },
    },
    {
      type: 'assistant/message', seq: 12, surfaceOp: 'append',
      data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'm' }, content: [{ type: 'text', text: 'Second answer' }] } },
    },
    { type: 'step/end', seq: 13, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: 14, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const store = new Map([
    ['session-ok', { header: { id: 'session-ok', cwd: '/repo', origin: 'user' }, events: compactedEvents }],
  ])
  const { deps, created, previews } = makeFakeDeps(store)
  const { handlePreview, handlePreviewSession, handleCreate, disposePreviews } = createDistillHostHandlers(deps)

  // Default preview uses transcript mode (2 turns, First question preserved).
  const resDefault = await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-ok&level=summary`))
  assert.equal(resDefault.status, 200)
  const pDefault = await resDefault.json() as { hasCompaction: boolean; historyMode: string; totalTurns: number; previewSessionId: string }
  assert.equal(pDefault.hasCompaction, true)
  assert.equal(pDefault.historyMode, 'transcript')
  assert.equal(pDefault.totalTurns, 2)
  assert.ok(JSON.stringify(previews.get(pDefault.previewSessionId)!.events).includes('First question'))

  // Opt-in compacted preview uses compacted mode (1 turn, HOST_COMPACT_SUMMARY preserved).
  const resCompacted = await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-ok&level=summary&historyMode=compacted`))
  assert.equal(resCompacted.status, 200)
  const pCompacted = await resCompacted.json() as { hasCompaction: boolean; historyMode: string; totalTurns: number; previewSessionId: string }
  assert.equal(pCompacted.hasCompaction, true)
  assert.equal(pCompacted.historyMode, 'compacted')
  assert.equal(pCompacted.totalTurns, 1)
  assert.ok(JSON.stringify(previews.get(pCompacted.previewSessionId)!.events).includes('HOST_COMPACT_SUMMARY'))

  // preview-session update and create honor historyMode: 'compacted'.
  const updateRes = await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'update', sessionId: 'session-ok', level: 'outline', throughTurn: 1, historyMode: 'compacted' }),
  }))
  assert.equal(updateRes.status, 200)
  const updated = await updateRes.json() as { previewSessionId: string }
  assert.ok(JSON.stringify(previews.get(updated.previewSessionId)!.events).includes('HOST_COMPACT_SUMMARY'))

  const createRes = await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'session-ok',
      level: 'summary',
      throughTurn: 1,
      historyMode: 'compacted',
      title: 'Compacted Distill',
      previewSessionId: updated.previewSessionId,
    }),
  }))
  assert.equal(createRes.status, 201)
  assert.equal(created.length, 1)
  assert.ok(JSON.stringify(created[0]!.seed).includes('HOST_COMPACT_SUMMARY'))
  assert.equal(JSON.stringify(created[0]!.seed).includes('First question'), false)
  assertValidSeedLog(created[0]!.id, buildSessionHeader(SessionId(created[0]!.id), created[0]!.meta), created[0]!.seed)
  disposePreviews()
})

test('preview-session and create validate manual selection payloads and return 400/409 on invalid or empty selections', async () => {
  const twoTurnEvents = [
    ...makeSourceEvents(),
    { type: 'turn/start', seq: 8, data: { turn: 2 } },
    { type: 'step/start', seq: 9, data: { turn: 2, step: 1 } },
    {
      type: 'user/message', seq: 10, surfaceOp: 'append',
      data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Second question' }] },
    },
    {
      type: 'assistant/message', seq: 11, surfaceOp: 'append',
      data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'm' }, content: [{ type: 'text', text: 'Second answer' }] } },
    },
    { type: 'step/end', seq: 12, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: 13, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const store = new Map([
    ['session-ok', { header: { id: 'session-ok', cwd: '/repo', origin: 'user' }, events: twoTurnEvents }],
  ])
  const { deps, created, previews } = makeFakeDeps(store)
  const { handlePreviewSession, handleCreate, disposePreviews } = createDistillHostHandlers(deps)

  // Valid manual selection: keep only Turn 2 and drop its assistant reply (emits omitted reply note).
  const okUpdate = await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'update',
      sessionId: 'session-ok',
      level: 'summary',
      throughTurn: 2,
      locale: 'en',
      selection: { turns: [2], items: { 't2:out:1': 'drop' } },
    }),
  }))
  assert.equal(okUpdate.status, 200)
  const updated = await okUpdate.json() as { ok: true; previewSessionId: string }
  const previewJson = JSON.stringify(previews.get(updated.previewSessionId)!.events)
  assert.equal(previewJson.includes('First question'), false)
  assert.ok(previewJson.includes('Second question'))
  assert.ok(previewJson.includes('Omitted assistant reply'))

  const okCreate = await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'session-ok',
      level: 'summary',
      throughTurn: 2,
      locale: 'en',
      title: 'Manual Selection',
      selection: { turns: [2], items: { 't2:out:1': 'drop' } },
      previewSessionId: updated.previewSessionId,
    }),
  }))
  assert.equal(okCreate.status, 201)
  assert.equal(created.length, 1)
  assertValidSeedLog(created[0]!.id, buildSessionHeader(SessionId(created[0]!.id), created[0]!.meta), created[0]!.seed)
  assert.equal(JSON.stringify(created[0]!.seed).includes('First question'), false)
  assert.ok(JSON.stringify(created[0]!.seed).includes('Second question'))

  // Rejected payloads: 400 validation errors and 409 empty selection errors.
  const badCases: { body: Record<string, unknown>; status: number; error: string }[] = [
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 2, title: 'x', selection: { turns: [] } }, status: 400, error: 'no-selected-items' },
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 2, title: 'x', selection: { turns: [1, 1] } }, status: 400, error: 'invalid-selection' },
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 2, title: 'x', selection: { turns: [0] } }, status: 400, error: 'invalid-selection' },
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 2, title: 'x', selection: { items: { 'bad-id': 'keep' } } }, status: 400, error: 'invalid-selection' },
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 2, title: 'x', selection: { items: { 't1:in:1': 'fold' } } }, status: 400, error: 'invalid-selection' },
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 2, title: 'x', selection: { items: { ['__proto__']: 'keep' } } }, status: 400, error: 'invalid-selection' },
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 2, title: 'x', selection: { turns: [99] } }, status: 409, error: 'no-selected-items' },
    { body: { sessionId: 'session-ok', level: 'summary', throughTurn: 1, title: 'x', selection: { items: { 't1:in:1': 'drop', 't1:out:1': 'drop' } } }, status: 409, error: 'no-selected-items' },
  ]
  for (const bad of badCases) {
    const res = await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bad.body),
    }))
    assert.equal(res.status, bad.status, JSON.stringify(bad.body))
    assert.equal(((await res.json()) as { error: string }).error, bad.error)
  }
  const badUpdate = await handlePreviewSession(new Request(`http://localhost${DISTILL_PREVIEW_SESSION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'update',
      sessionId: 'session-ok',
      level: 'summary',
      throughTurn: 2,
      selection: { turns: [99] },
    }),
  }))
  assert.equal(badUpdate.status, 409)
  assert.equal(((await badUpdate.json()) as { error: string }).error, 'no-selected-items')
  assert.equal(created.length, 1, 'rejected create requests must not persist additional sessions')
  disposePreviews()
})
