import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  analyzeSessionForDistill,
  buildDistilledSessionEvents,
  trimHeadTail,
  type RawSessionEvent,
} from '../lib/distill-engine.js'

/** Minimal strict V4 lifecycle checker mirroring assertV4LifecycleRelationships. */
function assertV4Tuples(tuples: readonly (readonly [string, Record<string, unknown>, { readonly surfaceOp?: 'append' }?])[]) {
  let turn: number | null = null
  let step: number | null = null
  let sawSystemHead = false
  let surfaceCount = 0
  const openTools = new Map<string, { name: string; arguments: string; started: boolean }>()

  for (const [type, data, meta] of tuples) {
    if (type === 'turn/start') {
      assert.equal(turn, null, 'nested turn/start')
      turn = data.turn as number
      step = null
      continue
    }
    if (type === 'turn/end') {
      assert.equal(data.turn, turn)
      assert.equal(step, null, 'turn/end with open step')
      assert.equal(openTools.size, 0, 'turn/end with unresolved tools')
      turn = null
      continue
    }
    if (type === 'step/start') {
      assert.equal(data.turn, turn)
      assert.equal(step, null, 'nested step/start')
      step = data.step as number
      continue
    }
    if (type === 'step/end') {
      assert.equal(data.turn, turn)
      assert.equal(data.step, step)
      assert.equal(openTools.size, 0, `step/end leaves unresolved tools: ${[...openTools.keys()].join(', ')}`)
      step = null
      continue
    }
    if (type === 'session/title') {
      const source = data.source as { kind: string }
      if (source.kind === 'user') assert.deepEqual(data.messageSeqs, [])
      continue
    }
    if (type === 'system/message') {
      assert.equal(meta?.surfaceOp, 'append')
      if (surfaceCount === 0) sawSystemHead = true
      surfaceCount += 1
      continue
    }
    if (type === 'user/message') {
      assert.equal(meta?.surfaceOp, 'append')
      surfaceCount += 1
      continue
    }
    if (type === 'assistant/message') {
      assert.equal(meta?.surfaceOp, 'append')
      assert.equal(data.turn, turn)
      assert.equal(data.step, step)
      const msg = data.message as { content: readonly Record<string, unknown>[] }
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          const id = block.id as string
          assert.equal(openTools.has(id), false, `duplicate advertised tool id ${id}`)
          openTools.set(id, {
            name: block.name as string,
            arguments: block.arguments as string,
            started: false,
          })
        }
      }
      surfaceCount += 1
      continue
    }
    if (type === 'tool/call') {
      const id = data.callId as string
      const pending = openTools.get(id)
      assert.ok(pending, `tool/call ${id} without advertised tool-call`)
      assert.equal(pending.started, false)
      assert.equal(pending.name, data.name)
      assert.equal(pending.arguments, data.arguments)
      pending.started = true
      continue
    }
    if (type === 'tool/result') {
      assert.equal(meta?.surfaceOp, 'append')
      const msg = data.message as { toolCallId: string; isError: boolean; content: { type: string; text: string }[] }
      const pending = openTools.get(msg.toolCallId)
      assert.ok(pending, `tool/result ${msg.toolCallId} without prior advertisement`)
      assert.equal(pending.started, true)
      if (pending.name === 'bash') assert.equal(msg.isError, false, 'bash tool/result must keep isError: false')
      openTools.delete(msg.toolCallId)
      surfaceCount += 1
      continue
    }
    if (type === 'todo/write') {
      const todos = data.todos as { status: string }[]
      for (const item of todos) {
        assert.ok(['pending', 'in_progress', 'completed'].includes(item.status), `invalid todo status ${item.status}`)
      }
    }
  }
  assert.equal(sawSystemHead, true, 'surface node 0 must be system/message protectedHead')
  assert.equal(turn, null, 'unclosed turn at end')
  assert.equal(step, null, 'unclosed step at end')
}

function makeRichSourceEvents(): RawSessionEvent[] {
  const bigRead = Array.from({ length: 120 }, (_, i) => `const line${i + 1} = ${i + 1}`).join('\n')
  const bigFail = `Header failure detail\n${'x'.repeat(3200)}\nTAIL_ERROR_MARKER`
  const bigReasoning = `Thinking carefully about parseDate.\n${'r'.repeat(1800)}\nTAIL_REASONING`
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  return [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({
      type: 'system/message',
      surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'sys-0', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
    }),
    next({ type: 'session/title', data: { title: 'Debug parseDate', messageSeqs: [], source: { kind: 'user' } } }),
    next({ type: 'model/selection', data: { provider: 'mock', model: 'mock/fixture' } }),
    next({
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'u1',
        role: 'user',
        source: { kind: 'user', acpProfile: 'codex' },
        content: [
          { type: 'text', text: 'Investigate empty date bug in sample.ts' },
          { type: 'file', attachment: { attachmentId: 'att-1', name: 'spec.txt', bytes: 12 } },
        ],
      },
    }),
    next({
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1-pre',
          role: 'assistant',
          source: { kind: 'model', provider: 'acp', model: 'codex' },
          content: [
            { type: 'reasoning', text: bigReasoning },
            { type: 'tool-call', id: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/tmp/sample.ts' }) },
            { type: 'tool-call', id: 'c-bash', name: 'bash', arguments: JSON.stringify({ command: 'npm test', description: 'Run tests' }) },
          ],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/tmp/sample.ts' }) } }),
    next({
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        meta: { path: '/tmp/sample.ts', offset: 1, lines: Array.from({ length: 120 }, (_, i) => ({ number: i + 1, text: `line ${i + 1}` })), totalLines: 120 },
        message: { id: 'tr-1', role: 'tool', source: { kind: 'tool', callId: 'c-read' }, toolCallId: 'c-read', isError: false, content: [{ type: 'text', text: bigRead }] },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-bash', name: 'bash', arguments: JSON.stringify({ command: 'npm test', description: 'Run tests' }) } }),
    next({
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        meta: { cwd: '/tmp' },
        message: { id: 'tr-2', role: 'tool', source: { kind: 'tool', callId: 'c-bash' }, toolCallId: 'c-bash', isError: false, content: [{ type: 'text', text: `${bigFail}\n[exit code: 1]` }] },
      },
    }),
    next({
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a1-final',
          role: 'assistant',
          source: { kind: 'model', provider: 'acp', model: 'codex' },
          content: [{ type: 'text', text: 'Found the empty date failure in npm test.' }],
        },
      },
    }),
    next({ type: 'todo/write', data: { todos: [{ content: 'Read file', status: 'done' }, { content: 'Fix bug', status: 'running' }] } }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),

    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    next({ type: 'model/selection', data: { provider: 'later', model: 'later/model' } }),
    next({
      type: 'user/message',
      surfaceOp: 'append',
      data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Second turn follow-up' }] },
    }),
    next({
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        message: { id: 'a2-final', role: 'assistant', source: { kind: 'model', provider: 'acp', model: 'codex' }, content: [{ type: 'text', text: 'Turn 2 answer.' }] },
      },
    }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),

    // Unsettled trailing turn must be ignored.
    next({ type: 'turn/start', data: { turn: 3 } }),
    next({ type: 'step/start', data: { turn: 3, step: 1 } }),
    next({
      type: 'user/message',
      surfaceOp: 'append',
      data: { id: 'u3-open', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Open turn' }] },
    }),
  ]
}

test('trimHeadTail preserves bash exit code suffix while trimming oversized body', () => {
  const raw = `${'a'.repeat(500)}\nEND_OF_OUTPUT\n[exit code: 2]`
  const result = trimHeadTail(raw, 200, true)
  assert.equal(result.shortened, true)
  assert.ok(result.text.endsWith('\n[exit code: 2]'))
  assert.ok(result.text.includes('END_OF_OUTPUT'))
  assert.ok(result.text.length <= 200 + 40)
})

test('analyzeSessionForDistill matches anchorMessageId, skips open turn, and maintains monotonic token counts', () => {
  const preview = analyzeSessionForDistill(makeRichSourceEvents(), {
    sessionId: 'session-src',
    cwd: '/tmp',
    anchorMessageId: 'a1-final',
    locale: 'zh',
  })
  assert.equal(preview.sourceTitle, 'Debug parseDate')
  assert.equal(preview.totalTurns, 2)
  assert.equal(preview.defaultThroughTurn, 1)

  const t1 = preview.turns[0]!
  assert.equal(t1.toolCount, 2)
  assert.equal(t1.problemToolCount, 1)
  assert.equal(t1.hasPlan, true)
  assert.ok(t1.tiers.outline.tokens <= t1.tiers.summary.tokens)
  assert.ok(t1.tiers.summary.tokens <= t1.tiers.detailed.tokens)
  assert.ok(t1.tiers.detailed.tokens <= t1.sourceTokens)
  assert.equal(t1.tiers.outline.droppedTools, 2)
  assert.equal(t1.tiers.summary.keptTools, 1)
  assert.equal(t1.tiers.summary.foldedTools, 1)
  assert.equal(t1.tiers.detailed.keptTools, 2)
})

test('buildDistilledSessionEvents emits V4-valid logs across all three tiers and respects cutpoint', () => {
  const events = makeRichSourceEvents()

  const outline = buildDistilledSessionEvents(events, { level: 'outline', throughTurn: 1, title: 'T1 Outline', locale: 'zh' })
  assertV4Tuples(outline.tuples)
  assert.equal(outline.keptTools, 0)
  assert.equal(outline.droppedTools, 2)
  const outlineJson = JSON.stringify(outline.tuples)
  assert.ok(outlineJson.includes('spec.txt'), 'attachments must survive outline')
  assert.ok(!outlineJson.includes('const line50 = 50'), 'routine read dropped')
  assert.ok(!outlineJson.includes('later/model'), 'model/selection after cutpoint excluded')
  assert.ok(outlineJson.includes('mock/fixture'), 'model/selection at or before cutpoint kept')
  assert.ok(!outlineJson.includes('Turn 2 answer'), 'turn 2 excluded')

  const summary = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 1, title: 'T1 Summary', locale: 'zh' })
  assertV4Tuples(summary.tuples)
  assert.equal(summary.keptTools, 1)
  assert.equal(summary.foldedTools, 1)
  assert.equal(summary.keptProblems, 1)
  const summaryJson = JSON.stringify(summary.tuples)
  assert.ok(summaryJson.includes('[exit code: 1]'), 'failing bash exit code preserved')
  assert.ok(summaryJson.includes('TAIL_ERROR_MARKER'), 'tail preserved in problem output')
  assert.ok(summaryJson.includes('已折叠 1 个常规工具'), 'routine tool folded digest included')
  assert.ok(!summaryJson.includes('const line50 = 50'), 'routine read body excluded')
  assert.ok(summaryJson.includes('"status":"completed"') && summaryJson.includes('"status":"in_progress"'), 'todo normalized')

  const detailed = buildDistilledSessionEvents(events, { level: 'detailed', throughTurn: 2, title: 'T2 Detailed', locale: 'en' })
  assertV4Tuples(detailed.tuples)
  assert.equal(detailed.keptTools, 2)
  const detailedJson = JSON.stringify(detailed.tuples)
  assert.ok(detailedJson.includes('TAIL_REASONING'), 'trimmed reasoning kept in detailed')
  assert.ok(detailedJson.includes('Turn 2 answer.'))
  const readResult = detailed.tuples.find(([t, d]) => t === 'tool/result' && (d.meta as { path?: string } | undefined)?.path === '/tmp/sample.ts')
  assert.ok(readResult)
  assert.equal(((readResult[1].meta as { lines: unknown[] }).lines).length, 40)
})

test('surfaceOp replacements are replayed so shadowed tool payloads are not resurrected', () => {
  const events: RawSessionEvent[] = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
    {
      type: 'user/message', seq: 2, surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check logs' }] },
    },
    {
      type: 'assistant/message', seq: 3, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"/a.txt"}' }] } },
    },
    { type: 'tool/call', seq: 4, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"/a.txt"}' } },
    {
      type: 'tool/result', seq: 5, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'r1', role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'SHADOWED_SECRET_DUMP' }] } },
    },
    {
      type: 'tool/result', seq: 6, surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, sourceEventSeqs: [5],
      data: { turn: 1, step: 1, message: { id: 'r1', role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'PRUNED_SUMMARY' }] } },
    },
    { type: 'step/end', seq: 7, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 8, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const detailed = buildDistilledSessionEvents(events, { level: 'detailed', throughTurn: 1, title: 'Pruned' })
  assertV4Tuples(detailed.tuples)
  const json = JSON.stringify(detailed.tuples)
  assert.ok(!json.includes('SHADOWED_SECRET_DUMP'))
  assert.ok(json.includes('PRUNED_SUMMARY'))
})
