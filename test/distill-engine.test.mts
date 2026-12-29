import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildSessionHeader,
  checkSessionLog,
  SessionId,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import {
  analyzeSessionForDistill,
  buildDistilledSessionEvents,
  previewAndBuildDistilled,
  trimHeadTail,
  type DistilledEventTuple,
  type RawSessionEvent,
} from '../lib/distill-engine.js'

/**
 * Strict V4 lifecycle checker mirroring assertV4LifecycleRelationships plus
 * DSH ChatView invariants (dense steps 1..N and at most one assistant/message per step)
 * and real `@deepseek-ai/dsh-session` `checkSessionLog` validation.
 */
function assertV4Tuples(tuples: readonly DistilledEventTuple[]) {
  let turn: number | null = null
  let step: number | null = null
  let nextTurn = 1
  let nextStep = 1
  let sawSystemHead = false
  let surfaceCount = 0
  let assistantCountInStep = 0
  const openTools = new Map<string, { name: string; arguments: string; started: boolean }>()

  for (const [type, data, meta] of tuples) {
    if (type === 'turn/start') {
      assert.equal(turn, null, 'nested turn/start')
      assert.equal(data.turn, nextTurn, 'turn numbers must be dense 1..N')
      turn = nextTurn
      nextTurn += 1
      step = null
      nextStep = 1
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
      assert.equal(data.step, nextStep, 'step numbers must be dense 1..S within each turn')
      step = nextStep
      nextStep += 1
      assistantCountInStep = 0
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
      assistantCountInStep += 1
      assert.equal(assistantCountInStep, 1, `step ${turn}:${step} must emit at most one assistant/message`)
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
      const msg = data.message as { toolCallId: string; isError: boolean; content: { type: string; text?: string }[] }
      const pending = openTools.get(msg.toolCallId)
      assert.ok(pending, `tool/result ${msg.toolCallId} without prior advertisement`)
      assert.equal(pending.started, true)
      if (pending.name === 'bash' && /\n?\[exit code: -?\d+\]\s*$/.test(msg.content.map(b => b.text ?? '').join(''))) {
        assert.equal(msg.isError, false, 'bash tool/result with exit code must keep isError: false')
      }
      if (data.error !== undefined) assert.equal(msg.isError, true, 'error metadata requires isError: true')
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

  const id = SessionId('session-00000000-0000-4000-8000-000000000001')
  const now = Date.now()
  const seed = tuples.map(([type, data, opts], seq) => ({
    type,
    seq,
    time: now,
    data,
    ...(opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }),
  })) as unknown as readonly SessionEvent[]
  const checked = checkSessionLog(id, buildSessionHeader(id, { cwd: '/tmp' }), seed, undefined, 'snapshot')
  assert.equal(checked.events.length, tuples.length)
}

function makeImageBlock(attachmentId: string) {
  return {
    type: 'image',
    attachment: { attachmentId, mediaType: 'image/png', bytes: 128, width: 32, height: 32 },
  }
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

test('Plan A context tiering preserves native user/message sources and strips ephemeral snapshots', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-rt', role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'env', text: 'old' }] }, content: [{ type: 'text', text: '<system-reminder>RUNTIME_SNAPSHOT</system-reminder>' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-cat', role: 'user', source: { kind: 'skill-catalog', form: 'catalog', entries: [] }, content: [{ type: 'text', text: '<system-reminder>SKILL_CATALOG</system-reminder>' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-base', role: 'user', source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] }, content: [{ type: 'text', text: 'BASELINE_INSTRUCTIONS' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-retry', role: 'user', source: { kind: 'retry' }, content: [] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Real human prompt' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-ref', role: 'user', source: { kind: 'session-reference', form: 'recall', references: [{ sessionId: 's0', label: 'Ref Chat' }] }, content: [{ type: 'text', text: 'RECALL_BODY' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-relay', role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sub-1' }, content: [{ type: 'text', text: 'RELAY_BODY' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-ckpt', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' }, content: [{ type: 'text', text: 'CHECKPOINT_BODY' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-q', role: 'user', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'QUESTION_REPLY_BODY' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-skill', role: 'user', source: { kind: 'skill-invocation', name: 'my-skill', form: 'instructions' }, content: [{ type: 'text', text: 'SKILL_INVOCATION_BODY' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-inst', role: 'user', source: { kind: 'agent-instructions', form: 'instructions', changes: [{ path: 'sub/AGENTS.md' }] }, content: [{ type: 'text', text: 'SUBDIR_INSTRUCTIONS' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-custom', role: 'user', source: { kind: 'my-plugin-context', extra: 42 }, content: [{ type: 'text', text: 'CUSTOM_PLUGIN_BODY' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-v3', role: 'user', source: { kind: 'plugin', plugin: 'legacy-ext' }, content: [{ type: 'text', text: 'LEGACY_PLUGIN_BODY' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'ctx-notice', role: 'user', source: { kind: 'plan-mode', form: 'notice', summary: 'Entered plan mode' }, content: [{ type: 'text', text: 'PLAN_MODE_NOTICE' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Acknowledged.' }] } },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),

    // Turn 2 is woken solely by a notice: wake-trigger fallback preserves the real source.
    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 't2-notice', role: 'user', source: { kind: 'subagent-settled', form: 'notice', summary: 'Worker finished' }, content: [{ type: 'text', text: 'WORKER_NOTICE' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Handled worker result.' }] } },
    }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
  ]

  const sourcesByTier = (level: 'outline' | 'summary' | 'detailed') => {
    const res = buildDistilledSessionEvents(events, { level, throughTurn: 2, title: `PlanA ${level}` })
    assertV4Tuples(res.tuples)
    const userMsgs = res.tuples.filter(([type]) => type === 'user/message').map(([, d]) => d)
    const json = JSON.stringify(res.tuples)
    assert.ok(!json.includes('RUNTIME_SNAPSHOT'))
    assert.ok(!json.includes('SKILL_CATALOG'))
    assert.ok(!json.includes('BASELINE_INSTRUCTIONS'))
    assert.ok(!userMsgs.some(m => (m.source as { kind: string }).kind === 'plugin'))
    return { userMsgs, json }
  }

  const outline = sourcesByTier('outline')
  assert.deepEqual(
    outline.userMsgs.map(m => (m.source as { kind: string }).kind),
    ['user', 'session-reference', 'agent-message', 'compact-checkpoint', 'user-question-reply', 'subagent-settled'],
  )
  assert.ok(!outline.json.includes('SKILL_INVOCATION_BODY'))
  assert.ok(!outline.json.includes('SUBDIR_INSTRUCTIONS'))
  assert.ok(!outline.json.includes('CUSTOM_PLUGIN_BODY'))
  assert.ok(!outline.json.includes('PLAN_MODE_NOTICE'))

  const summary = sourcesByTier('summary')
  assert.deepEqual(
    summary.userMsgs.map(m => (m.source as { kind: string }).kind),
    [
      'user', 'session-reference', 'agent-message', 'compact-checkpoint', 'user-question-reply',
      'skill-invocation', 'agent-instructions', 'my-plugin-context', 'plugin:legacy-ext', 'subagent-settled',
    ],
  )
  assert.deepEqual(
    (summary.userMsgs.find(m => (m.source as { kind: string }).kind === 'my-plugin-context')!.source),
    { kind: 'my-plugin-context', extra: 42 },
  )
  assert.ok(!summary.json.includes('PLAN_MODE_NOTICE'))

  const detailed = sourcesByTier('detailed')
  assert.deepEqual(
    detailed.userMsgs.map(m => (m.source as { kind: string }).kind),
    [
      'user', 'session-reference', 'agent-message', 'compact-checkpoint', 'user-question-reply',
      'skill-invocation', 'agent-instructions', 'my-plugin-context', 'plugin:legacy-ext', 'plan-mode', 'subagent-settled',
    ],
  )

  const preview = analyzeSessionForDistill(events, { sessionId: 's', cwd: '/tmp' })
  assert.equal(preview.turns[0]!.promptExcerpt, 'Real human prompt')
  assert.equal(preview.turns[1]!.promptExcerpt, 'WORKER_NOTICE')
})

test('chronological multi-step causality, replayState hygiene, media blocks, image/offload, and deliverables are preserved', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect chart' }, makeImageBlock('img-user')] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'a1', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm', replayState: { opaque: 'sig-1' } },
          content: [
            { type: 'text', text: 'Reading spec first.' },
            { type: 'tool-call', id: 'c-ok1', name: 'read', arguments: '{"file_path":"/spec.md"}' },
          ],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-ok1', name: 'read', arguments: '{"file_path":"/spec.md"}' } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'tr-ok1', role: 'tool', source: { kind: 'tool', callId: 'c-ok1' }, toolCallId: 'c-ok1', isError: false, content: [{ type: 'text', text: 'SPEC' }] } },
    }),
    next({
      type: 'deliverables/presented',
      data: { turn: 1, callId: 'c-ok1', files: [{ path: '/spec.md', title: 'Spec' }] },
    }),
    // Mid-turn user-question-reply creates a new causal segment.
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u-reply', role: 'user', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'Yes, run check.' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 2,
        message: {
          id: 'a2', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm', replayState: { opaque: 'sig-2' } },
          content: [
            makeImageBlock('img-asst'),
            { type: 'tool-call', id: 'c-fail', name: 'bash', arguments: '{"command":"npm test"}' },
          ],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 2, callId: 'c-fail', name: 'bash', arguments: '{"command":"npm test"}' } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 2, message: { id: 'tr-fail', role: 'tool', source: { kind: 'tool', callId: 'c-fail' }, toolCallId: 'c-fail', isError: false, content: [{ type: 'text', text: 'Boom\n[exit code: 1]' }, makeImageBlock('img-tool')] } },
    }),
    next({
      type: 'deliverables/presented',
      data: { turn: 1, callId: 'c-fail', files: [{ path: '/report.txt', title: 'Report' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 3,
        message: {
          id: 'a3', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm', replayState: { opaque: 'sig-3' } },
          content: [{ type: 'tool-call', id: 'c-ok2', name: 'read', arguments: '{"file_path":"/log.txt"}' }],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 3, callId: 'c-ok2', name: 'read', arguments: '{"file_path":"/log.txt"}' } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 3, message: { id: 'tr-ok2', role: 'tool', source: { kind: 'tool', callId: 'c-ok2' }, toolCallId: 'c-ok2', isError: false, content: [{ type: 'text', text: 'LOG' }] } },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 4,
        message: {
          id: 'a4', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm', replayState: { opaque: 'sig-final' } },
          content: [{ type: 'text', text: 'FINAL_ANSWER' }],
        },
      },
    }),
    next({ type: 'image/offload', data: { targets: [{ seq: 2, imageIndexes: [0] }, { seq: 10, imageIndexes: [0] }] } }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  ]

  const summary = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 1, title: 'Multi-step', locale: 'en' })
  assertV4Tuples(summary.tuples)
  const order = summary.tuples
    .filter(([type]) => type === 'user/message' || type === 'assistant/message' || type === 'deliverables/presented')
    .map(([type, data]) => {
      if (type === 'user/message') return `u:${(data.source as { kind: string }).kind}`
      if (type === 'deliverables/presented') return `del:${data.callId}`
      const msg = data.message as { content: { type: string; text?: string }[] }
      const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join(' ')
      const hasImg = msg.content.some(b => b.type === 'image')
      return `a:${hasImg ? 'img+' : ''}${text.slice(0, 18)}`
    })
  const replyIdx = order.indexOf('u:user-question-reply')
  const failDeliverableIdx = order.indexOf('del:c-fail')
  assert.ok(order.indexOf('u:user') < replyIdx, 'initial user must precede mid-turn reply')
  assert.ok(replyIdx < failDeliverableIdx, 'mid-turn reply must precede subsequent problem tool')
  assert.ok(failDeliverableIdx < order.length - 1, 'problem tool must precede final answer')
  assert.equal(summary.tuples.filter(([t]) => t === 'deliverables/presented').length, 1, 'only kept tool deliverable survives summary')

  // Offloaded images on user/message and tool/result must carry offloaded: true.
  const userImg = (summary.tuples.find(([t, d]) => t === 'user/message' && (d.source as { kind: string }).kind === 'user')![1].content as Record<string, unknown>[]).find(b => b.type === 'image')!
  assert.equal(userImg.offloaded, true)
  const toolImg = ((summary.tuples.find(([t]) => t === 'tool/result')![1].message as { content: Record<string, unknown>[] }).content).find(b => b.type === 'image')!
  assert.equal(toolImg.offloaded, true)

  // Assistant source replayState is stripped when blocks are modified, preserved when untouched.
  const detailed = buildDistilledSessionEvents(events, { level: 'detailed', throughTurn: 1, title: 'Detailed' })
  assertV4Tuples(detailed.tuples)
  assert.equal(detailed.tuples.filter(([t]) => t === 'deliverables/presented').length, 2)
  const detailedAssistants = detailed.tuples.filter(([t]) => t === 'assistant/message').map(([, d]) => d.message as { source: Record<string, unknown>; content: Record<string, unknown>[] })
  assert.equal(detailedAssistants[0]!.source.replayState, undefined, 'tool-call assistant strips replayState')
  assert.deepEqual(detailedAssistants.at(-1)!.source.replayState, { opaque: 'sig-final' }, 'untouched final assistant keeps replayState')
})

test('session state events, chronological goal/change chain, todo clearing, and shadowed turns behave faithfully', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const goalCreated = {
    kind: 'goal/change', version: 1, operation: 'create',
    goal: { id: 'g1', revision: 1, phase: 'active', objective: 'Ship fix', maxGoalRounds: 3 },
    roundsStarted: 0, createdAt: 100, updatedAt: 100,
  }
  const goalCompleted = {
    kind: 'goal/change', version: 1, operation: 'complete',
    goal: { id: 'g1', revision: 2, phase: 'complete', objective: 'Ship fix', maxGoalRounds: 3 },
    roundsStarted: 1, createdAt: 100, updatedAt: 200,
  }
  const events: RawSessionEvent[] = [
    next({ type: 'goal/change', data: goalCreated }),
    // Turn 1 will be completely shadowed by compaction checkpoint in Turn 2.
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'shadow-u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'GHOST_PROMPT' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'shadow-a', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'GHOST_REPLY' }] } } }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),

    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 }, sourceEventSeqs: [3, 4],
      data: { id: 'cmp-1', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'COMPACT_SUMMARY' }] },
    }),
    next({ type: 'agent-preset/selected', data: { agentPreset: 'architect' } }),
    next({ type: 'workspace-root/change', data: { cwd: '/repo/sub' } }),
    next({ type: 'plan/mode', data: { active: true } }),
    next({ type: 'permission/preset', data: { preset: 'workspace-write' } }),
    next({ type: 'sandbox/mode', data: { mode: 'workspace-write', source: 'delegation' } }),
    next({ type: 'approval/policy', data: { policy: 'ask' } }),
    next({ type: 'todo/write', data: { todos: [{ content: 'Step A', status: 'in_progress' }] } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'g-u1', role: 'user', source: { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }, content: [{ type: 'text', text: 'Goal round 1' }] },
    }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Working.' }] } } }),
    next({ type: 'goal/change', data: goalCompleted }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),

    // Turn 3 clears todos and disables plan mode.
    next({ type: 'turn/start', data: { turn: 3 } }),
    next({ type: 'step/start', data: { turn: 3, step: 1 } }),
    next({ type: 'plan/mode', data: { active: false } }),
    next({ type: 'todo/write', data: { todos: [] } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'All done?' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 3, step: 1, message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Yes.' }] } } }),
    next({ type: 'step/end', data: { turn: 3, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }),
  ]

  // Default transcript mode (Option A) keeps all original turns despite compaction replacement.
  const transcriptPreview = analyzeSessionForDistill(events, { sessionId: 's', cwd: '/repo' })
  assert.equal(transcriptPreview.hasCompaction, true)
  assert.equal(transcriptPreview.historyMode, 'transcript')
  assert.equal(transcriptPreview.totalTurns, 3)
  const transcriptBuilt = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 3, title: 'Transcript' })
  assertV4Tuples(transcriptBuilt.tuples)
  const transcriptJson = JSON.stringify(transcriptBuilt.tuples)
  assert.ok(transcriptJson.includes('GHOST_PROMPT'), 'default transcript mode preserves pre-compaction user prompts')
  assert.ok(!transcriptJson.includes('COMPACT_SUMMARY'), 'default transcript mode omits compaction replacement checkpoint')

  // Opt-in compacted mode (Option B) honors compaction checkpoints and skips shadowed turns.
  const compactedPreview = analyzeSessionForDistill(events, { sessionId: 's', cwd: '/repo', historyMode: 'compacted' })
  assert.equal(compactedPreview.hasCompaction, true)
  assert.equal(compactedPreview.historyMode, 'compacted')
  assert.equal(compactedPreview.totalTurns, 2)

  const atTurn1 = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 1, title: 'Cut 1', historyMode: 'compacted' })
  assertV4Tuples(atTurn1.tuples)
  const json1 = JSON.stringify(atTurn1.tuples)
  assert.ok(!json1.includes('GHOST_PROMPT'), 'shadowed turn must not emit ghost turn in compacted mode')
  assert.ok(json1.includes('COMPACT_SUMMARY'))
  assert.ok(atTurn1.tuples.some(([t, d]) => t === 'agent-preset/selected' && d.agentPreset === 'architect'))
  assert.ok(atTurn1.tuples.some(([t, d]) => t === 'workspace-root/change' && d.cwd === '/repo/sub'))
  assert.ok(atTurn1.tuples.some(([t, d]) => t === 'plan/mode' && d.active === true))
  assert.ok(atTurn1.tuples.some(([t, d]) => t === 'permission/preset' && d.preset === 'workspace-write'))
  assert.ok(atTurn1.tuples.some(([t, d]) => t === 'sandbox/mode' && d.mode === 'workspace-write' && !('source' in d)))
  assert.ok(atTurn1.tuples.some(([t, d]) => t === 'approval/policy' && d.policy === 'ask'))
  assert.ok(atTurn1.tuples.some(([t]) => t === 'todo/write'))
  const goalEventSeqs = atTurn1.tuples
    .map(([t, d], idx) => ({ t, d, idx }))
    .filter(x => x.t === 'goal/change' || (x.t === 'user/message' && (x.d.source as { kind: string }).kind === 'goal'))
  assert.deepEqual(
    goalEventSeqs.map(x => x.t === 'goal/change' ? `goal:${x.d.operation}` : `round:${(x.d.source as { round: number }).round}`),
    ['goal:create', 'round:1', 'goal:complete'],
  )

  const atTurn2 = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 2, title: 'Cut 2', historyMode: 'compacted' })
  assertV4Tuples(atTurn2.tuples)
  assert.equal(atTurn2.tuples.some(([t]) => t === 'plan/mode'), false, 'cleared plan/mode must not be emitted')
  assert.equal(atTurn2.tuples.some(([t]) => t === 'todo/write'), false, 'cleared todos must not resurrect earlier list')
})

test('boundary cloning isolates inputs, legacy cwd lifts cleanly, and failing-tool turns without reply stay V4-valid', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const events: RawSessionEvent[] = [
    next({ type: 'working-directory/change', data: { cwd: '/legacy/root' } }),
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user', meta: { nested: 'original' } }, content: [{ type: 'text', text: 'Run failing command' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'a1', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"exit 2"}' }],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"exit 2"}' } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'tr1', role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'failed\n[exit code: 2]' }] } },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', detail: 'boom' } } }),

    next({ type: 'workspace-root/change', data: { cwd: '/explicit/root', host: { kind: 'local' } } }),
    next({ type: 'working-directory/change', data: { cwd: '/stale/legacy' } }),
    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Retry' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Fixed.' }] } } }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
  ]

  const inputSnapshot = JSON.stringify(events)

  // Turn 1: legacy cwd lifted to workspace-root/change; failing tool without trailing text stays V4-valid across all tiers.
  const preview = analyzeSessionForDistill(events, { sessionId: 's', cwd: '/fallback' })
  const t1 = preview.turns[0]!
  assert.ok(t1.tiers.outline.tokens <= t1.tiers.summary.tokens)
  assert.ok(t1.tiers.summary.tokens <= t1.tiers.detailed.tokens)
  assert.ok(t1.tiers.detailed.tokens <= t1.sourceTokens)

  for (const level of ['outline', 'summary', 'detailed'] as const) {
    const built = buildDistilledSessionEvents(events, { level, throughTurn: 1, title: `NoReply ${level}` })
    assertV4Tuples(built.tuples)
    assert.ok(built.tuples.some(([t, d]) => t === 'workspace-root/change' && d.cwd === '/legacy/root'))
    // Mutating returned tuples must never mutate caller-owned source events.
    const userMsg = built.tuples.find(([t]) => t === 'user/message')![1]
    ;((userMsg.source as { meta: { nested: string } }).meta).nested = 'MUTATED'
    const ws = built.tuples.find(([t]) => t === 'workspace-root/change')![1]
    ws.cwd = '/mutated'
  }
  assert.equal(JSON.stringify(events), inputSnapshot, 'mutating emitted tuples must not mutate input events')

  // Turn 2: explicit workspace-root/change wins and later legacy working-directory/change does not override it.
  const cut2 = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 2, title: 'Explicit Root' })
  assertV4Tuples(cut2.tuples)
  assert.deepEqual(
    cut2.tuples.find(([t]) => t === 'workspace-root/change')?.[1],
    { cwd: '/explicit/root', host: { kind: 'local' } },
  )
})

test('interactive user questions, plan reviews, PTC dispatches, late reply callId remap, and action-cards survive all three tiers', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const longCustomAnswer = `Custom user feedback: ${'detail '.repeat(420)}END_ANSWER_MARKER`
  const longPlanMarkdown = `# Migration Plan\n\n${'- Step item with full rationale\n'.repeat(110)}END_PLAN_MARKER`
  const nativeAskArgs = JSON.stringify({
    questions: [{ id: 'q1', header: 'Mode', question: 'Which mode do you want?' }],
  })
  const nativeAskResult = JSON.stringify({
    answers: [{ id: 'q1', selected: ['Mode A'], custom: longCustomAnswer }],
  })
  const pendingAskArgs = JSON.stringify({
    questions: [{ id: 'q-late', question: 'Proceed with deploy?' }],
  })
  const pendingAskResult = JSON.stringify({ pending: true, message: 'No answer batch arrived before timeout.' })
  const lateReplyText = JSON.stringify({
    type: 'answer_to_pending_question',
    callId: 'c-ask-late',
    questions: [{ id: 'q-late', question: 'Proceed with deploy?' }],
    answers: [{ id: 'q-late', selected: ['Yes'] }],
  })
  const ptcAskArgs = {
    questions: [{ id: 'q-ptc', header: 'Scope', question: 'Include archived sessions?' }],
  }
  const ptcAskResult = JSON.stringify({
    answers: [{ id: 'q-ptc', selected: ['Only active'] }],
  })
  const ptcPlanArgs = { plan: longPlanMarkdown }

  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({
      type: 'system/message', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'sys-0', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Plan the migration with me' }] },
    }),
    // Step 1: native ask_user_question (in-time) + routine read.
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'a1-s1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [
            { type: 'text', text: 'Let me check two details first.' },
            { type: 'tool-call', id: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/repo/a.ts' }) },
            { type: 'tool-call', id: 'c-ask-1', name: 'ask_user_question', arguments: nativeAskArgs },
          ],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/repo/a.ts' }) } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'tr-r', role: 'tool', source: { kind: 'tool', callId: 'c-read' }, toolCallId: 'c-read', isError: false, content: [{ type: 'text', text: 'ROUTINE_READ_BODY' }] } },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-ask-1', name: 'ask_user_question', arguments: nativeAskArgs } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'tr-a1', role: 'tool', source: { kind: 'tool', callId: 'c-ask-1' }, toolCallId: 'c-ask-1', isError: false, content: [{ type: 'text', text: nativeAskResult }] } },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),

    // Step 2: PTC run_code containing routine read + interactive ask_user_question + interactive exit_plan_mode.
    next({ type: 'step/start', data: { turn: 1, step: 2 } }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 2,
        message: {
          id: 'a1-s2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [
            { type: 'tool-call', id: 'c-ptc', name: 'run_code', arguments: JSON.stringify({ code: 'await ask(); await exit_plan_mode()' }) },
          ],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 2, callId: 'c-ptc', name: 'run_code', arguments: JSON.stringify({ code: 'await ask(); await exit_plan_mode()' }) } }),
    next({ type: 'tool/ptc-dispatch-start', data: { rootCallId: 'c-ptc', parentCallId: 'c-ptc', subCallId: 'c-ptc:ptc:1', name: 'read', arguments: { file_path: '/repo/b.ts' } } }),
    next({ type: 'tool/ptc-dispatch', data: { rootCallId: 'c-ptc', parentCallId: 'c-ptc', subCallId: 'c-ptc:ptc:1', name: 'read', arguments: { file_path: '/repo/b.ts' }, isError: false, content: [{ type: 'text', text: 'PTC_READ_BODY' }] } }),
    next({ type: 'tool/ptc-dispatch-start', data: { rootCallId: 'c-ptc', parentCallId: 'c-ptc', subCallId: 'c-ptc:ptc:2', name: 'ask_user_question', arguments: ptcAskArgs } }),
    next({ type: 'tool/ptc-dispatch', data: { rootCallId: 'c-ptc', parentCallId: 'c-ptc', subCallId: 'c-ptc:ptc:2', name: 'ask_user_question', arguments: ptcAskArgs, isError: false, content: [{ type: 'text', text: ptcAskResult }] } }),
    next({ type: 'tool/ptc-dispatch-start', data: { rootCallId: 'c-ptc', parentCallId: 'c-ptc', subCallId: 'c-ptc:ptc:3', name: 'exit_plan_mode', arguments: ptcPlanArgs } }),
    next({
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: 'c-ptc', parentCallId: 'c-ptc', subCallId: 'c-ptc:ptc:3',
        name: 'exit_plan_mode', arguments: ptcPlanArgs, isError: false,
        content: [{ type: 'text', text: 'Plan approved — plan mode exited; carry out the plan starting with your next step.' }],
      },
    }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 2, message: { id: 'tr-ptc', role: 'tool', source: { kind: 'tool', callId: 'c-ptc' }, toolCallId: 'c-ptc', isError: false, content: [{ type: 'text', text: 'run_code finished ok' }] } },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 2 } }),

    // Step 3: timed-out ask_user_question followed by late user-question-reply in Step 4 + action card in final reply.
    next({ type: 'step/start', data: { turn: 1, step: 3 } }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 3,
        message: {
          id: 'a1-s3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'tool-call', id: 'c-ask-late', name: 'ask_user_question', arguments: pendingAskArgs }],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 3, callId: 'c-ask-late', name: 'ask_user_question', arguments: pendingAskArgs } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 3, message: { id: 'tr-late', role: 'tool', source: { kind: 'tool', callId: 'c-ask-late' }, toolCallId: 'c-ask-late', isError: false, content: [{ type: 'text', text: pendingAskResult }] } },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 3 } }),

    next({ type: 'step/start', data: { turn: 1, step: 4 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: {
        id: 'u-late-reply', role: 'user',
        source: { kind: 'user-question-reply', callId: 'c-ask-late', outcome: 'answered' },
        content: [{ type: 'text', text: lateReplyText }],
      },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 4,
        message: {
          id: 'a1-final', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'Migration complete!\n```action-card\n{"action":"open","title":"Review"}\n```' }],
        },
      },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 4 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    next({ type: 'action-cards/decision', data: { cardId: 'a1-final', action: 'open', phase: 'dismissed' } }),
  ]

  const preview = analyzeSessionForDistill(events, { sessionId: 's-int', cwd: '/repo', locale: 'en' })
  const turn = preview.turns[0]!
  assert.ok(turn.tiers.outline.tokens <= turn.tiers.summary.tokens)
  assert.ok(turn.tiers.summary.tokens <= turn.tiers.detailed.tokens)
  assert.ok(turn.tiers.detailed.tokens <= turn.sourceTokens)

  for (const level of ['outline', 'summary', 'detailed'] as const) {
    const built = buildDistilledSessionEvents(events, { level, throughTurn: 1, title: `Int ${level}`, locale: 'en' })
    assertV4Tuples(built.tuples)

    // Native ask_user_question survives untruncated and valid JSON in all 3 tiers.
    const askResults = built.tuples.filter(([t]) => t === 'tool/result')
    const nativeResultTuple = askResults.find(([, d]) => {
      const msg = d.message as { content: { text?: string }[] }
      return msg.content[0]?.text?.includes('END_ANSWER_MARKER')
    })
    assert.ok(nativeResultTuple, `${level} must preserve native ask_user_question untruncated`)
    const parsedNative = JSON.parse(((nativeResultTuple[1].message as { content: { text: string }[] }).content[0]!).text) as {
      answers: { custom: string }[]
    }
    assert.equal(parsedNative.answers[0]!.custom, longCustomAnswer)

    // Late user-question-reply callId stays aligned via preserved source callId.
    const lateAskCall = built.tuples.find(([t, d]) =>
      t === 'tool/call' && d.name === 'ask_user_question' && String(d.arguments).includes('q-late'),
    )
    assert.ok(lateAskCall, `${level} must preserve pending ask_user_question`)
    const lateCallId = lateAskCall[1].callId as string
    assert.equal(lateCallId, 'c-ask-late')
    const lateReplyMsg = built.tuples.find(([t, d]) =>
      t === 'user/message' && (d.source as { kind: string }).kind === 'user-question-reply',
    )
    assert.ok(lateReplyMsg)
    assert.equal((lateReplyMsg[1].source as { callId: string }).callId, lateCallId)
    const parsedLateBody = JSON.parse(((lateReplyMsg[1].content as { text: string }[])[0]!).text) as { callId: string }
    assert.equal(parsedLateBody.callId, lateCallId)

    // action-cards/decision cardId matches the preserved emitted final assistant/message.id.
    const finalAssistant = [...built.tuples].reverse().find(([t]) => t === 'assistant/message')
    assert.ok(finalAssistant)
    const emittedFinalId = (finalAssistant[1].message as { id: string }).id
    assert.equal(emittedFinalId, 'a1-final')
    const decision = built.tuples.find(([t]) => t === 'action-cards/decision')
    assert.ok(decision, `${level} must preserve action-cards/decision`)
    assert.equal(decision[1].cardId, emittedFinalId)
    assert.equal(decision[1].phase, 'dismissed')

    if (level === 'detailed') {
      // Detailed keeps run_code and replays all PTC dispatches with preserved root/sub IDs and untruncated plan.
      const ptcCall = built.tuples.find(([t, d]) => t === 'tool/call' && d.name === 'run_code')
      assert.ok(ptcCall)
      assert.equal(ptcCall[1].callId, 'c-ptc')
      const ptcDispatches = built.tuples.filter(([t]) => t === 'tool/ptc-dispatch')
      assert.equal(ptcDispatches.length, 3)
      for (const [, d] of ptcDispatches) {
        assert.equal(d.rootCallId, ptcCall[1].callId)
      }
      const ptcPlan = ptcDispatches.find(([, d]) => d.name === 'exit_plan_mode')
      assert.ok(ptcPlan && (ptcPlan[1].arguments as { plan: string }).plan === longPlanMarkdown)
    } else {
      // Outline & summary promote interactive PTC sub-calls to standalone V4 tool triplets while dropping/folding run_code.
      assert.equal(built.tuples.some(([t, d]) => t === 'tool/call' && d.name === 'run_code'), false)
      assert.equal(built.tuples.some(([t, d]) => t === 'tool/call' && d.name === 'read'), false)
      const promotedAsk = built.tuples.find(([t, d]) =>
        t === 'tool/call' && d.name === 'ask_user_question' && String(d.arguments).includes('q-ptc'),
      )
      const promotedPlan = built.tuples.find(([t, d]) =>
        t === 'tool/call' && d.name === 'exit_plan_mode' && String(d.arguments).includes('END_PLAN_MARKER'),
      )
      assert.ok(promotedAsk, `${level} must promote PTC ask_user_question`)
      assert.ok(promotedPlan, `${level} must promote PTC exit_plan_mode untruncated`)
      assert.equal(promotedAsk[1].callId, 'c-ptc:ptc:2')
      assert.equal(promotedPlan[1].callId, 'c-ptc:ptc:3')
      assert.equal(JSON.stringify(built.tuples).includes('ROUTINE_READ_BODY'), false)
      assert.equal(JSON.stringify(built.tuples).includes('PTC_READ_BODY'), false)
    }
  }
  // Detailed keeps interactive PTC tokens symmetric with outline/summary promotion instead of undercounting.
  assert.ok(
    buildDistilledSessionEvents(events, { level: 'outline', throughTurn: 1, title: 'O', locale: 'en' }).distilledTokens
    <= buildDistilledSessionEvents(events, { level: 'detailed', throughTurn: 1, title: 'D', locale: 'en' }).distilledTokens,
  )
})

test('compacted mode rescues mid-turn shadowed user prompt and preserves idle /compact checkpoints, while transcript mode keeps every turn and idle tool prune', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  // Turn 1 (normal) + Turn 2 (mid-turn auto-compaction shadowing Turn 1 AND Turn 2 opening user prompt) + idle /compact at end.
  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({ type: 'system/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'sys0', role: 'system', source: { kind: 'system-prompt' }, content: [] } } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN1_HUMAN_PROMPT' }] } }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'a1-t', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"test"}' }] } },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"test"}' } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'tr1', role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'RAW_UNPRUNED_BLOB\n[exit code: 1]' }] } },
    }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Turn 1 answer' }] } } }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),

    // Idle single-node tool/result prune outside a turn (e.g. during manual compaction recovery).
    next({
      type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [6],
      data: { turn: 1, step: 1, message: { id: 'tr1-pruned', role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'PRUNED_IDLE_OUTPUT\n[exit code: 1]' }] } },
    }),

    // Turn 2: opening human prompt (seq 13) gets shadowed by mid-turn auto-compaction (seq 14)!
    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN2_HUMAN_PROMPT' }] } }),
    next({
      type: 'user/message', surfaceOp: { op: 'replace', startSeq: 3, endSeq: 13 }, sourceEventSeqs: [3, 4, 10, 7, 13],
      data: { id: 'cmp-mid', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'MID_TURN_COMPACT_SUMMARY' }] },
    }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Turn 2 answer after compaction' }] } } }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
  ]

  // Default transcript mode (A): keeps Turn 1 + Turn 2 user prompts AND applies idle tool/result prune.
  const transcriptPreview = analyzeSessionForDistill(events, { sessionId: 's-cmp', cwd: '/repo', locale: 'en' })
  assert.equal(transcriptPreview.hasCompaction, true)
  assert.equal(transcriptPreview.totalTurns, 2)
  const builtA = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 2, title: 'Mode A', locale: 'en' })
  assertV4Tuples(builtA.tuples)
  const jsonA = JSON.stringify(builtA.tuples)
  assert.ok(jsonA.includes('TURN1_HUMAN_PROMPT'))
  assert.ok(jsonA.includes('TURN2_HUMAN_PROMPT'))
  assert.ok(jsonA.includes('PRUNED_IDLE_OUTPUT'))
  assert.equal(jsonA.includes('RAW_UNPRUNED_BLOB'), false)
  assert.equal(jsonA.includes('MID_TURN_COMPACT_SUMMARY'), false)

  // Compacted mode (B): skips shadowed Turn 1, keeps MID_TURN_COMPACT_SUMMARY, AND rescues Turn 2's shadowed user prompt!
  const compactedPreview = analyzeSessionForDistill(events, { sessionId: 's-cmp', cwd: '/repo', locale: 'en', historyMode: 'compacted' })
  assert.equal(compactedPreview.hasCompaction, true)
  assert.equal(compactedPreview.totalTurns, 1)
  assert.equal(compactedPreview.turns[0]!.promptExcerpt, 'TURN2_HUMAN_PROMPT')
  const builtB = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 1, title: 'Mode B', locale: 'en', historyMode: 'compacted' })
  assertV4Tuples(builtB.tuples)
  const userMsgsB = builtB.tuples.filter(([t]) => t === 'user/message').map(([, d]) => ({
    kind: (d.source as { kind: string }).kind,
    text: ((d.content as { text?: string }[])[0]?.text) ?? '',
  }))
  assert.deepEqual(userMsgsB, [
    { kind: 'user', text: 'TURN2_HUMAN_PROMPT' },
    { kind: 'compact-checkpoint', text: 'MID_TURN_COMPACT_SUMMARY' },
  ])

  // Idle manual /compact appended AFTER the final turn: Mode B synthesizes a valid summary turn instead of 0 turns.
  const withTrailingIdleCompact: RawSessionEvent[] = [
    ...events,
    next({
      type: 'user/message', surfaceOp: { op: 'replace', startSeq: 14, endSeq: 15 }, sourceEventSeqs: [14, 15],
      data: { id: 'cmp-idle-end', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'IDLE_FINAL_COMPACT_SUMMARY' }] },
    }),
  ]
  const idleCompactedPreview = analyzeSessionForDistill(withTrailingIdleCompact, {
    sessionId: 's-idle', cwd: '/repo', locale: 'zh', historyMode: 'compacted',
  })
  assert.equal(idleCompactedPreview.totalTurns, 1)
  const builtIdle = buildDistilledSessionEvents(withTrailingIdleCompact, {
    level: 'summary', throughTurn: 1, title: 'Idle Compact', locale: 'zh', historyMode: 'compacted',
  })
  assertV4Tuples(builtIdle.tuples)
  assert.ok(JSON.stringify(builtIdle.tuples).includes('IDLE_FINAL_COMPACT_SUMMARY'))
  assert.ok(JSON.stringify(builtIdle.tuples).includes('已沿用历史压缩摘要'))

  // Mode A on the same trailing-idle-compact session still keeps all 2 original turns!
  const idleTranscriptPreview = analyzeSessionForDistill(withTrailingIdleCompact, {
    sessionId: 's-idle', cwd: '/repo', locale: 'zh',
  })
  assert.equal(idleTranscriptPreview.totalTurns, 2)

  // Idle /compact followed by an unclosed trailing open turn must not swallow the idle checkpoint.
  const withOpenTurnAfterIdleCompact: RawSessionEvent[] = [
    ...withTrailingIdleCompact,
    next({ type: 'turn/start', data: { turn: 3 } }),
    next({ type: 'step/start', data: { turn: 3, step: 1 } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u3-open', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'STILL_RUNNING' }] } }),
  ]
  const openAfterIdleBuilt = buildDistilledSessionEvents(withOpenTurnAfterIdleCompact, {
    level: 'summary', throughTurn: 1, title: 'Open After Idle', locale: 'zh', historyMode: 'compacted',
  })
  assertV4Tuples(openAfterIdleBuilt.tuples)
  assert.ok(JSON.stringify(openAfterIdleBuilt.tuples).includes('IDLE_FINAL_COMPACT_SUMMARY'))
  assert.equal(JSON.stringify(openAfterIdleBuilt.tuples).includes('STILL_RUNNING'), false)
})

test('previewAndBuildDistilled matches separate analyze/build, handles duplicate callIds, and preserves image/offload on rescued prompts', () => {
  const rich = makeRichSourceEvents()
  for (const level of ['outline', 'summary', 'detailed'] as const) {
    const combined = previewAndBuildDistilled(rich, {
      sessionId: 'session-src', cwd: '/tmp', anchorMessageId: 'a1-final', level, locale: 'zh',
    })
    const separatePreview = analyzeSessionForDistill(rich, {
      sessionId: 'session-src', cwd: '/tmp', anchorMessageId: 'a1-final', locale: 'zh',
    })
    assert.deepEqual(combined.preview, separatePreview)
    assert.equal(combined.previewLevel, level)
    assert.equal(combined.previewThroughTurn, 1)
    assert.ok(combined.built)
    assertV4Tuples(combined.built.tuples)
    const separateBuilt = buildDistilledSessionEvents(rich, {
      level, throughTurn: 1, title: separatePreview.sourceTitle, locale: 'zh',
    })
    assert.equal(combined.built.distilledTokens, separateBuilt.distilledTokens)
    assert.equal(combined.built.keptTools, separateBuilt.keptTools)
    assert.equal(combined.built.foldedTools, separateBuilt.foldedTools)
    assert.equal(combined.built.droppedTools, separateBuilt.droppedTools)
    assert.equal(combined.built.tuples.length, separateBuilt.tuples.length)
  }

  // Empty session returns preview without built tuples.
  const emptyCombined = previewAndBuildDistilled([], { sessionId: 'empty', cwd: '/tmp' })
  assert.equal(emptyCombined.preview.totalTurns, 0)
  assert.equal(emptyCombined.built, undefined)

  // Duplicate callIds across turns are disambiguated cleanly while keeping deliverables & PTC aligned,
  // and image/offload targeting a rescued mid-turn shadowed prompt survives compacted mode.
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const dupEvents: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 'dup-c', name: 'bash', arguments: '{"command":"exit 1"}' }] } } }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'dup-c', name: 'bash', arguments: '{"command":"exit 1"}' } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'tr1', role: 'tool', source: { kind: 'tool', callId: 'dup-c' }, toolCallId: 'dup-c', isError: false, content: [{ type: 'text', text: 'err1\n[exit code: 1]' }] } } }),
    next({ type: 'deliverables/presented', data: { turn: 1, callId: 'dup-c', files: [{ path: '/f1.txt' }] } }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),

    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    // seq 11: shadowed prompt with image + offload
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 2 with image' }, makeImageBlock('img-rescued')] } }),
    next({ type: 'image/offload', data: { targets: [{ seq: 11, imageIndexes: [0] }] } }),
    next({ type: 'user/message', surfaceOp: { op: 'replace', startSeq: 2, endSeq: 11 }, sourceEventSeqs: [2, 3, 5, 11], data: { id: 'cmp', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'SUMMARY' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 'dup-c', name: 'bash', arguments: '{"command":"exit 2"}' }] } } }),
    next({ type: 'tool/call', data: { turn: 2, step: 1, callId: 'dup-c', name: 'bash', arguments: '{"command":"exit 2"}' } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'tr2', role: 'tool', source: { kind: 'tool', callId: 'dup-c' }, toolCallId: 'dup-c', isError: false, content: [{ type: 'text', text: 'err2\n[exit code: 2]' }] } } }),
    next({ type: 'deliverables/presented', data: { turn: 2, callId: 'dup-c', files: [{ path: '/f2.txt' }] } }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
  ]
  const transcriptDup = buildDistilledSessionEvents(dupEvents, { level: 'summary', throughTurn: 2, title: 'Dup' })
  assertV4Tuples(transcriptDup.tuples)
  const emittedCallIds = transcriptDup.tuples.filter(([t]) => t === 'tool/call').map(([, d]) => d.callId)
  assert.equal(new Set(emittedCallIds).size, 2, 'colliding source callIds across turns must be disambiguated')
  assert.deepEqual(
    transcriptDup.tuples.filter(([t]) => t === 'deliverables/presented').map(([, d]) => d.callId),
    emittedCallIds,
  )

  const compactedOffload = buildDistilledSessionEvents(dupEvents, {
    level: 'summary', throughTurn: 1, title: 'Rescued Offload', historyMode: 'compacted',
  })
  assertV4Tuples(compactedOffload.tuples)
  const rescuedUser = compactedOffload.tuples.find(([t, d]) => t === 'user/message' && (d.source as { kind: string }).kind === 'user')
  assert.ok(rescuedUser)
  const rescuedImg = (rescuedUser[1].content as Record<string, unknown>[]).find(b => b.type === 'image')
  assert.equal(rescuedImg?.offloaded, true, 'image/offload on rescued human prompt must survive compacted mode')
})

test('analyzeSessionForDistill exposes chronological item catalogs without ephemeral snapshots', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'env-1', role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'SNAPSHOT_NOISE' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check tests' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'n1', role: 'user', source: { kind: 'model-selection', form: 'notice' }, content: [{ type: 'text', text: 'Model switched' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'a1-mid', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [
            { type: 'reasoning', text: 'Inspecting sample.ts first.' },
            { type: 'text', text: 'Reading file now.' },
            { type: 'tool-call', id: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/repo/sample.ts' }) },
            { type: 'tool-call', id: 'c-fail', name: 'bash', arguments: JSON.stringify({ command: 'npm test', description: 'Run suite' }) },
            { type: 'tool-call', id: 'c-ask', name: 'ask_user_question', arguments: JSON.stringify({ questions: [] }) },
          ],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/repo/sample.ts' }) } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r1', role: 'tool', source: { kind: 'tool', callId: 'c-read' }, toolCallId: 'c-read', isError: false, content: [{ type: 'text', text: 'export const x = 1' }] } } }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-fail', name: 'bash', arguments: JSON.stringify({ command: 'npm test', description: 'Run suite' }) } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r2', role: 'tool', source: { kind: 'tool', callId: 'c-fail' }, toolCallId: 'c-fail', isError: false, content: [{ type: 'text', text: 'FAIL\n[exit code: 1]' }] } } }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-ask', name: 'ask_user_question', arguments: JSON.stringify({ questions: [] }) } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r3', role: 'tool', source: { kind: 'tool', callId: 'c-ask' }, toolCallId: 'c-ask', isError: false, content: [{ type: 'text', text: '{}' }] } } }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 2,
        message: { id: 'a1-final', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Found the issue.' }] },
      },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  ]

  const preview = analyzeSessionForDistill(events, { sessionId: 's-items', cwd: '/repo', locale: 'en' })
  const items = preview.turns[0]!.items
  assert.ok(items)
  assert.deepEqual(items.map(item => item.id), [
    't1:in:1',
    't1:in:2',
    't1:think',
    't1:out:1',
    't1:tool:1',
    't1:tool:2',
    't1:tool:3',
    't1:out:2',
  ])
  assert.deepEqual(items[0]!.defaults, { outline: 'keep', summary: 'keep', detailed: 'keep' })
  assert.deepEqual(items[1]!.defaults, { outline: 'drop', summary: 'drop', detailed: 'keep' })
  assert.deepEqual(items[2]!.defaults, { outline: 'drop', summary: 'drop', detailed: 'keep' })
  assert.deepEqual(items[4]!.defaults, { outline: 'drop', summary: 'fold', detailed: 'keep' })
  assert.equal(items[4]!.ref, 'c-read')
  assert.deepEqual(items[5]!.defaults, { outline: 'drop', summary: 'keep', detailed: 'keep' })
  assert.equal(items[5]!.problem, true)
  assert.equal(items[5]!.ref, 'c-fail')
  assert.deepEqual(items[6]!.defaults, { outline: 'keep', summary: 'keep', detailed: 'keep' })
  assert.equal(items[6]!.ref, 'c-ask')
  assert.equal(items[7]!.ref, 'a1-final')
  assert.equal('label' in items[0]!, false)

  const built = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 1, title: 'IDs', locale: 'en' })
  assertV4Tuples(built.tuples)
  const userIds = built.tuples.filter(([t]) => t === 'user/message').map(([, d]) => d.id)
  assert.deepEqual(userIds, ['t1:in:1'])
})

test('non-contiguous turn selection renumbers V4 turns densely and carries goal/change without leaking past last selected turn', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN_ONE' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'ANS_ONE' }] } } }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),

    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    next({ type: 'goal/change', data: { goal: 'GOAL_FROM_SKIPPED_T2' } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN_TWO_SKIPPED' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'ANS_TWO_SKIPPED' }] } } }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),

    next({ type: 'turn/start', data: { turn: 3 } }),
    next({ type: 'step/start', data: { turn: 3, step: 1 } }),
    next({ type: 'model/selection', data: { provider: 'mock', model: 'turn3-model' } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN_THREE' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 3, step: 1, message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'ANS_THREE' }] } } }),
    next({ type: 'step/end', data: { turn: 3, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }),

    next({ type: 'turn/start', data: { turn: 4 } }),
    next({ type: 'step/start', data: { turn: 4, step: 1 } }),
    next({ type: 'goal/change', data: { goal: 'GOAL_AFTER_CUTPOINT' } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u4', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN_FOUR_EXCLUDED' }] } }),
    next({ type: 'assistant/message', surfaceOp: 'append', data: { turn: 4, step: 1, message: { id: 'a4', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'ANS_FOUR_EXCLUDED' }] } } }),
    next({ type: 'step/end', data: { turn: 4, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } }),
  ]

  const built = buildDistilledSessionEvents(events, {
    level: 'summary',
    throughTurn: 4,
    title: 'Turns 1 and 3',
    locale: 'en',
    selection: { turns: [1, 3] },
  })
  assertV4Tuples(built.tuples)
  const json = JSON.stringify(built.tuples)
  assert.ok(json.includes('TURN_ONE'))
  assert.ok(json.includes('TURN_THREE'))
  assert.ok(json.includes('GOAL_FROM_SKIPPED_T2'))
  assert.ok(json.includes('turn3-model'))
  assert.equal(json.includes('TURN_TWO_SKIPPED'), false)
  assert.equal(json.includes('TURN_FOUR_EXCLUDED'), false)
  assert.equal(json.includes('GOAL_AFTER_CUTPOINT'), false)
  assert.deepEqual(
    built.tuples.filter(([t]) => t === 'turn/start').map(([, d]) => d.turn),
    [1, 2],
  )
})

test('item overrides handle reasoning promotion, failing-tool drop, PTC run_code drop/keep, synthetic placeholders, and empty selection error', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const ptcStart = {
    rootCallId: 'c-ptc',
    parentCallId: 'c-ptc',
    subCallId: 'sub-ask',
    name: 'ask_user_question',
    arguments: { questions: [{ id: 'q1', prompt: 'Proceed?' }] },
  }
  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({ type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'USER_PROMPT_1' }] } }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
          content: [
            { type: 'reasoning', text: 'DEEP_REASONING_BLOCK' },
            { type: 'tool-call', id: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/repo/a.ts' }) },
            { type: 'tool-call', id: 'c-fail', name: 'bash', arguments: JSON.stringify({ command: 'exit 2' }) },
            { type: 'tool-call', id: 'c-ptc', name: 'run_code', arguments: JSON.stringify({ code: 'ask()' }) },
            { type: 'text', text: 'ASSISTANT_FINAL_1' },
          ],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-read', name: 'read', arguments: JSON.stringify({ file_path: '/repo/a.ts' }) } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r1', role: 'tool', source: { kind: 'tool', callId: 'c-read' }, toolCallId: 'c-read', isError: false, content: [{ type: 'text', text: 'ROUTINE_READ_BODY' }] } } }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-fail', name: 'bash', arguments: JSON.stringify({ command: 'exit 2' }) } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r2', role: 'tool', source: { kind: 'tool', callId: 'c-fail' }, toolCallId: 'c-fail', isError: false, content: [{ type: 'text', text: 'FAIL_TOOL_BODY\n[exit code: 2]' }] } } }),
    next({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-ptc', name: 'run_code', arguments: JSON.stringify({ code: 'ask()' }) } }),
    next({ type: 'tool/ptc-dispatch-start', data: ptcStart }),
    next({ type: 'tool/ptc-dispatch', data: { ...ptcStart, isError: false, content: [{ type: 'text', text: '{"answer":"yes"}' }] } }),
    next({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r3', role: 'tool', source: { kind: 'tool', callId: 'c-ptc' }, toolCallId: 'c-ptc', isError: false, content: [{ type: 'text', text: 'PTC_PARENT_RESULT' }] } } }),
    next({ type: 'step/end', data: { turn: 1, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  ]

  // Outline: promote reasoning + routine read + keep run_code inline (no duplicate promoted ask_user_question).
  const outlinePromoted = buildDistilledSessionEvents(events, {
    level: 'outline',
    throughTurn: 1,
    title: 'Outline Promoted',
    locale: 'en',
    selection: { items: { 't1:think': 'keep', 't1:tool:1': 'keep', 't1:tool:3': 'keep' } },
  })
  assertV4Tuples(outlinePromoted.tuples)
  const outlineJson = JSON.stringify(outlinePromoted.tuples)
  assert.ok(outlineJson.includes('DEEP_REASONING_BLOCK'))
  assert.ok(outlineJson.includes('ROUTINE_READ_BODY'))
  assert.ok(outlineJson.includes('PTC_PARENT_RESULT'))
  assert.equal(outlinePromoted.tuples.filter(([t, d]) => t === 'tool/call' && d.name === 'ask_user_question').length, 0)
  assert.equal(outlinePromoted.tuples.filter(([t]) => t === 'tool/ptc-dispatch').length, 1)

  // Summary: drop failing tool AND explicitly drop run_code (must suppress interactive PTC subcall promotion).
  const summaryDropped = buildDistilledSessionEvents(events, {
    level: 'summary',
    throughTurn: 1,
    title: 'Summary Dropped',
    locale: 'en',
    selection: { items: { 't1:tool:2': 'drop', 't1:tool:3': 'drop' } },
  })
  assertV4Tuples(summaryDropped.tuples)
  const summaryJson = JSON.stringify(summaryDropped.tuples)
  assert.equal(summaryJson.includes('FAIL_TOOL_BODY'), false)
  assert.equal(summaryJson.includes('PTC_PARENT_RESULT'), false)
  assert.equal(summaryJson.includes('ask_user_question'), false)

  // Detailed: drop all inputs in kept turn -> emits synthetic omitted input note.
  const noInput = buildDistilledSessionEvents(events, {
    level: 'detailed',
    throughTurn: 1,
    title: 'No Input',
    locale: 'zh',
    selection: { items: { 't1:in:1': 'drop' } },
  })
  assertV4Tuples(noInput.tuples)
  assert.ok(JSON.stringify(noInput.tuples).includes('已省略本轮输入'))
  assert.equal(JSON.stringify(noInput.tuples).includes('USER_PROMPT_1'), false)

  // Outline: keep only prompt (drop assistant and suppress PTC promotion) -> emits omitted reply note.
  const noReply = buildDistilledSessionEvents(events, {
    level: 'outline',
    throughTurn: 1,
    title: 'No Reply',
    locale: 'en',
    selection: { items: { 't1:out:1': 'drop', 't1:tool:3': 'drop' } },
  })
  assertV4Tuples(noReply.tuples)
  assert.ok(JSON.stringify(noReply.tuples).includes('Omitted assistant reply'))
  assert.equal(JSON.stringify(noReply.tuples).includes('ASSISTANT_FINAL_1'), false)

  // Dropping every item across all turns throws DISTILL_EMPTY_SELECTION.
  assert.throws(
    () => buildDistilledSessionEvents(events, {
      level: 'outline',
      throughTurn: 1,
      title: 'Empty',
      locale: 'en',
      selection: {
        items: {
          't1:in:1': 'drop',
          't1:think': 'drop',
          't1:tool:1': 'drop',
          't1:tool:2': 'drop',
          't1:tool:3': 'drop',
          't1:out:1': 'drop',
        },
      },
    }),
    (error: unknown) => (error as { code?: string }).code === 'DISTILL_EMPTY_SELECTION',
  )
})

test('runtime snapshot filtering, consolidated summary digests, tool labels, markdown escaping, and tool payload hygiene', () => {
  let seq = 0
  const next = (e: Omit<RawSessionEvent, 'seq'>): RawSessionEvent => ({ ...e, seq: seq++ })
  const toolCall = (turn: number, step: number, callId: string, name: string, args: unknown, resultText: string, extra?: {
    isError?: boolean
    error?: Record<string, unknown>
    meta?: Record<string, unknown>
  }): RawSessionEvent[] => [
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn, step,
        message: {
          id: `a-${callId}`, role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'tool-call', id: callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn, step, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: {
        turn, step,
        ...(extra?.error === undefined ? {} : { error: extra.error }),
        ...(extra?.meta === undefined ? {} : { meta: extra.meta }),
        message: {
          id: `r-${callId}`, role: 'tool',
          source: { kind: 'tool', callId },
          toolCallId: callId,
          isError: extra?.isError ?? false,
          content: [{ type: 'text', text: resultText }],
        },
      },
    }),
  ]

  const events: RawSessionEvent[] = [
    next({ type: 'turn/start', data: { turn: 1 } }),
    next({ type: 'step/start', data: { turn: 1, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run research' }] },
    }),
    ...toolCall(1, 1, 'r-tl', 'timeline_tasks', { title: 'Plan UI' }, 'ok'),
    ...toolCall(1, 2, 'r-patch', 'apply_patch', { input: '*** Begin Patch\n*** Update File: src/layout.html\n@@\n' }, 'patched', {
      meta: { diffs: [{ path: 'src/layout.html', oldText: 'O'.repeat(8_000), newText: 'N'.repeat(8_000) }] },
    }),
    ...toolCall(1, 3, 'r-wf1', 'web_fetch', { url: 'https://arxiv.org/abs/1234.5678' }, 'paper'),
    ...toolCall(1, 4, 'r-wf2', 'web_fetch', { url: 'https://arxiv.org/abs/1234.5678' }, 'paper'),
    ...toolCall(1, 5, 'r-glob', 'glob', { pattern: '**/*.md' }, 'README.md'),
    ...toolCall(1, 6, 'r-bt', 'bash', { command: 'echo `pwd`' }, '/repo'),
    // Mid-turn runtime mechanics and notices must NOT split the turn in summary mode.
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u-reg', role: 'user', source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'TOOLS_UPDATED' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u-blocks', role: 'user', source: { kind: 'custom-tools' }, content: [{ type: 'tool-addition', name: 'x' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u-rem', role: 'user', source: { kind: 'latest-reminder' }, content: [{ type: 'text', text: 'LATEST_REM' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u-ptc', role: 'user', source: { kind: 'ptc-mode' }, content: [{ type: 'text', text: 'PTC_ON' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u-cwd', role: 'user', source: { kind: 'working-directory' }, content: [{ type: 'text', text: 'CWD_NOTE' }] },
    }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u-goal', role: 'user', source: { kind: 'tool-goal' }, content: [{ type: 'text', text: 'GOAL_NOTE' }] },
    }),
    // Failing tool #1 (bash timeout without exit code) keeps isError: true and error.
    ...toolCall(1, 7, 'f-bash-timeout', 'bash', { command: 'sleep 99' }, 'Timed out waiting', {
      isError: true,
      error: { kind: 'timeout', message: 'Timed out' },
    }),
    // Routine tool between two failing tools.
    ...toolCall(1, 8, 'r-mid', 'read', { file_path: '/repo/src/__init__.py' }, 'py'),
    // Failing tool #2 (bash non-zero exit code) keeps isError: false and counts as problem.
    ...toolCall(1, 9, 'f-bash-exit', 'bash', { command: 'false' }, 'boom\n[exit code: 1]', { isError: false }),
    // Routine tool with tag metacharacters and a PTC call carrying stale sub.error when isError is false.
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 10,
        message: {
          id: 'a-ptc', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'tool-call', id: 'c-ptc-bad', name: 'run_code', arguments: '{"description":"run checks"}' }],
        },
      },
    }),
    next({ type: 'tool/call', data: { turn: 1, step: 10, callId: 'c-ptc-bad', name: 'run_code', arguments: '{"description":"run checks"}' } }),
    next({ type: 'tool/ptc-dispatch-start', data: { turn: 1, step: 10, rootCallId: 'c-ptc-bad', parentCallId: 'c-ptc-bad', subCallId: 'sub-ok', name: 'read', arguments: { file_path: '/a.ts' } } }),
    next({ type: 'tool/ptc-dispatch', data: { turn: 1, step: 10, rootCallId: 'c-ptc-bad', parentCallId: 'c-ptc-bad', subCallId: 'sub-ok', name: 'read', isError: false, error: { kind: 'stale', message: 'OLD' }, content: [{ type: 'text', text: 'ok' }] } }),
    next({
      type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 10, error: { kind: 'runtime', message: 'fail' }, message: { id: 'r-ptc-bad', role: 'tool', source: { kind: 'tool', callId: 'c-ptc-bad' }, toolCallId: 'c-ptc-bad', isError: true, content: [{ type: 'text', text: 'ptc failed' }] } },
    }),
    ...toolCall(1, 11, 'r-tag', 'read', { file_path: '/repo/<tag>.txt' }, 'tag'),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 1, step: 12,
        message: {
          id: 'a-final', role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'DONE_SUMMARY' }],
        },
      },
    }),
    next({ type: 'step/end', data: { turn: 1, step: 12 } }),
    next({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),

    // Turn 2: woken solely by a notice (ptc-mode) -> wake trigger survives across all tiers.
    next({ type: 'turn/start', data: { turn: 2 } }),
    next({ type: 'step/start', data: { turn: 2, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u2-ptc', role: 'user', source: { kind: 'ptc-mode' }, content: [{ type: 'text', text: 'WAKE_NOTICE' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 2, step: 1,
        message: { id: 'a2-final', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'ACK' }] },
      },
    }),
    next({ type: 'step/end', data: { turn: 2, step: 1 } }),
    next({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),

    // Turn 3: pre-question routine tool followed by ask_user_question (no text after it before reply)
    // must flush its digest BEFORE user-question-reply.
    next({ type: 'turn/start', data: { turn: 3 } }),
    next({ type: 'step/start', data: { turn: 3, step: 1 } }),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Ask me' }] },
    }),
    ...toolCall(3, 1, 'r-pre-ask', 'read', { file_path: '/repo/pre.ts' }, 'pre'),
    ...toolCall(3, 2, 'c-ask3', 'ask_user_question', { questions: [{ id: 'q1', header: 'H', prompt: 'Pick?' }] }, 'answered'),
    next({
      type: 'user/message', surfaceOp: 'append',
      data: { id: 'u3-reply', role: 'user', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'Option A' }] },
    }),
    next({
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 3, step: 3,
        message: { id: 'a3-final', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'AFTER_ASK' }] },
      },
    }),
    next({ type: 'step/end', data: { turn: 3, step: 3 } }),
    next({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }),
  ]

  const outline = buildDistilledSessionEvents(events, { level: 'outline', throughTurn: 3, title: 'O', locale: 'zh' })
  assertV4Tuples(outline.tuples)
  const outlineKinds = outline.tuples.filter(([t]) => t === 'user/message').map(([, d]) => (d.source as { kind: string }).kind)
  assert.deepEqual(outlineKinds, ['user', 'ptc-mode', 'user', 'user-question-reply'])

  const summary = buildDistilledSessionEvents(events, { level: 'summary', throughTurn: 3, title: 'S', locale: 'zh' })
  assertV4Tuples(summary.tuples)
  const summaryKinds = summary.tuples.filter(([t]) => t === 'user/message').map(([, d]) => (d.source as { kind: string }).kind)
  assert.deepEqual(summaryKinds, ['user', 'ptc-mode', 'user', 'user-question-reply'])

  const t1Assistants = summary.tuples
    .filter(([t, d]) => t === 'assistant/message' && d.turn === 1)
    .map(([, d]) => (d.message as { content: Record<string, unknown>[] }).content)
  // All tool-only steps in Turn 1 stay pure tool-call steps with ZERO injected text blocks.
  for (const content of t1Assistants.slice(0, -1)) {
    assert.equal(content.some(b => b.type === 'text'), false, 'intermediate tool-only step must not emit folded digest prose')
  }
  const t1FinalText = t1Assistants.at(-1)!
    .filter(b => b.type === 'text')
    .map(b => String(b.text))
    .join('\n')
  assert.equal((t1FinalText.match(/> 已折叠 /g) ?? []).length, 1, 'Turn 1 emits one consolidated folded digest blockquote')
  assert.ok(t1FinalText.includes('> 已折叠 8 个常规工具：'), `unexpected digest: ${t1FinalText}`)
  assert.ok(t1FinalText.includes('`timeline_tasks Plan UI`'), 'tool name must survive parsed.title')
  assert.ok(t1FinalText.includes('`apply_patch layout.html`'), 'apply_patch extracts patched basename')
  assert.ok(t1FinalText.includes('`web_fetch arxiv.org/1234.5678` ×2'), 'duplicate web_fetch labels collapse with ×2')
  assert.ok(t1FinalText.includes('`glob **/*.md`'), 'glob pattern is wrapped in inline code')
  assert.ok(t1FinalText.includes('`` bash echo `pwd` ``'), `backticks inside command use padded double-backtick fence: ${t1FinalText}`)
  assert.ok(t1FinalText.includes('DONE_SUMMARY'))

  // bash timeout keeps isError: true and error; bash non-zero exit keeps isError: false.
  const timeoutData = summary.tuples.find(([t, d]) => t === 'tool/result' && (d.message as { toolCallId: string }).toolCallId === 'f-bash-timeout')![1]
  assert.equal((timeoutData.message as { isError: boolean }).isError, true)
  assert.deepEqual(timeoutData.error, { kind: 'timeout', message: 'Timed out' })
  const exitData = summary.tuples.find(([t, d]) => t === 'tool/result' && (d.message as { toolCallId: string }).toolCallId === 'f-bash-exit')![1]
  assert.equal((exitData.message as { isError: boolean }).isError, false)
  assert.equal(summary.keptProblems, 3)

  // PTC sub-dispatch with isError: false strips stale sub.error.
  const ptcSub = summary.tuples.find(([t, d]) => t === 'tool/ptc-dispatch' && d.subCallId === 'sub-ok')![1]
  assert.equal(ptcSub.error, undefined)

  // Turn 3 pre-question digest is emitted before user-question-reply.
  const t3Start = summary.tuples.findIndex(([t, d]) => t === 'turn/start' && d.turn === 3)
  const t3End = summary.tuples.findIndex(([t, d]) => t === 'turn/end' && d.turn === 3)
  const t3Order = summary.tuples
    .slice(t3Start, t3End)
    .filter(([t]) => t === 'user/message' || t === 'assistant/message')
    .map(([t, d]) => {
      if (t === 'user/message') return `u:${(d.source as { kind: string }).kind}`
      const text = (d.message as { content: { type: string; text?: string }[] }).content
        .filter(b => b.type === 'text')
        .map(b => b.text ?? '')
        .join('')
      return `a:${text}`
    })
  const t3DigestIdx = t3Order.findIndex(item => item.includes('已折叠 1 个常规工具'))
  const t3ReplyIdx = t3Order.indexOf('u:user-question-reply')
  assert.ok(t3DigestIdx >= 0 && t3DigestIdx < t3ReplyIdx, `expected pre-ask digest before reply: ${JSON.stringify(t3Order)}`)

  // Detailed keeps notices (ptc-mode, working-directory, tool-goal), strips runtime mechanics, and bounds apply_patch diffs.
  const detailed = buildDistilledSessionEvents(events, { level: 'detailed', throughTurn: 1, title: 'D', locale: 'en' })
  assertV4Tuples(detailed.tuples)
  const detailedKinds = detailed.tuples.filter(([t]) => t === 'user/message').map(([, d]) => (d.source as { kind: string }).kind)
  assert.deepEqual(detailedKinds, ['user', 'ptc-mode', 'working-directory', 'tool-goal'])
  const patchRes = detailed.tuples.find(([t, d]) => t === 'tool/result' && (d.message as { toolCallId: string }).toolCallId === 'r-patch')![1]
  const diff = ((patchRes.meta as { diffs: { oldText: string; newText: string }[] }).diffs)[0]!
  assert.ok(diff.oldText.length < 7_000 && diff.oldText.includes('[truncated '))
  assert.ok(diff.newText.length < 7_000 && diff.newText.includes('[truncated '))
})
