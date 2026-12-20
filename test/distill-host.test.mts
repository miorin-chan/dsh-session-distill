import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDistillHostHandlers, DISTILL_CREATE_PATH, DISTILL_PREVIEW_PATH } from '../lib/distill-host.js'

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

function makeFakeDeps(sessions: Map<string, { header: Record<string, unknown>; events: unknown[]; agentPreset?: string }>) {
  const created: { id: string; meta: Record<string, unknown>; events: unknown[]; steps: string[] }[] = []
  const attached: { workspaceId: string; sessionId: string }[] = []
  const resolved: string[] = []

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
      async create(sessionId: string, meta: Record<string, unknown>) {
        const record = { id: sessionId, meta, events: [] as unknown[], steps: ['create'] }
        created.push(record)
        return {
          async flush() { record.steps.push('data.flush') },
          async close() { record.steps.push('data.close') },
        }
      },
    },
    sessions: {
      prepare(data: unknown) {
        const record = created.at(-1)!
        record.steps.push('prepare')
        void data
        return {
          id: record.id,
          append(batch: readonly unknown[]) {
            record.events.push(...batch)
            return []
          },
        }
      },
      enter() {
        created.at(-1)!.steps.push('enter')
        return () => { created.at(-1)!.steps.push('detach') }
      },
      announce() { created.at(-1)!.steps.push('announce') },
      async flush() { created.at(-1)!.steps.push('sessions.flush') },
    },
    workspaceRegistry: {
      get(id: string) {
        return id === 'ws-1'
          ? { id: 'ws-1', path: '/repo', sessionIds: ['session-ok'], async attachSession(sid: string) { attached.push({ workspaceId: id, sessionId: sid }) } }
          : undefined
      },
      list() {
        return [{ id: 'ws-1', path: '/repo', sessionIds: ['session-ok'], async attachSession(sid: string) { attached.push({ workspaceId: 'ws-1', sessionId: sid }) } }]
      },
    },
    sessionController: {
      async resolveAgent(sid: string) { resolved.push(sid) },
    },
    signal: new AbortController().signal,
  }
  return { deps, created, attached, resolved }
}

test('preview and create succeed for ordinary sessions and follow strict teardown order', async () => {
  const store = new Map([
    ['session-ok', { header: { id: 'session-ok', cwd: '/repo', origin: 'user' }, events: makeSourceEvents(), agentPreset: 'standard' }],
  ])
  const { deps, created, attached, resolved } = makeFakeDeps(store)
  const { handlePreview, handleCreate } = createDistillHostHandlers(deps)

  const previewRes = await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-ok&anchorMessageId=a1&locale=zh`))
  assert.equal(previewRes.status, 200)
  const preview = await previewRes.json() as { sourceTitle: string; totalTurns: number; defaultThroughTurn: number; workspaceId: string; agentPreset: string }
  assert.equal(preview.sourceTitle, 'Original Chat')
  assert.equal(preview.totalTurns, 1)
  assert.equal(preview.defaultThroughTurn, 1)
  assert.equal(preview.workspaceId, 'ws-1')
  assert.equal(preview.agentPreset, 'standard')

  const createRes = await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session-ok', level: 'summary', throughTurn: 1, title: 'Distilled Chat', workspaceId: 'ws-1' }),
  }))
  assert.equal(createRes.status, 201)
  const body = await createRes.json() as { ok: true; sessionId: string }
  assert.equal(body.ok, true)
  assert.match(body.sessionId, /^session-/)
  assert.equal(created.length, 1)
  assert.deepEqual(created[0]!.meta, { cwd: '/repo', agentPreset: 'standard' })
  assert.deepEqual(created[0]!.steps, ['create', 'prepare', 'data.flush', 'enter', 'announce', 'sessions.flush', 'data.close', 'detach'])
  assert.deepEqual(attached, [{ workspaceId: 'ws-1', sessionId: body.sessionId }])
  assert.deepEqual(resolved, [body.sessionId])
})

test('preview and create reject invalid params, missing sessions, subagent sessions, and empty sessions', async () => {
  const store = new Map([
    ['session-sub', { header: { id: 'session-sub', cwd: '/repo', origin: 'subagent' }, events: makeSourceEvents() }],
    ['session-empty', { header: { id: 'session-empty', cwd: '/repo', origin: 'user' }, events: [] }],
  ])
  const { deps, created } = makeFakeDeps(store)
  const { handlePreview, handleCreate } = createDistillHostHandlers(deps)

  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}`))).status, 400)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=missing`))).status, 404)
  assert.equal((await handlePreview(new Request(`http://localhost${DISTILL_PREVIEW_PATH}?sessionId=session-sub`))).status, 403)

  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: '{bad json',
  }))).status, 400)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: 'session-empty', level: 'invalid', throughTurn: 1, title: 'x' }),
  }))).status, 400)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: 'session-sub', level: 'summary', throughTurn: 1, title: 'x' }),
  }))).status, 403)
  assert.equal((await handleCreate(new Request(`http://localhost${DISTILL_CREATE_PATH}`, {
    method: 'POST', body: JSON.stringify({ sessionId: 'session-empty', level: 'summary', throughTurn: 1, title: 'x' }),
  }))).status, 409)
  assert.equal(created.length, 0)
})
