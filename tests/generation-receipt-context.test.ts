// Submission identity retention is independent of generated content acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolDetail } from '../packages/shared/types.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
async function fixture(check: (f: {
  store: Store; archive: ToolContextArchive; scope: any; calls: any[]; details: ToolDetail[];
  input: AgentMessage[]; snapshot: () => unknown;
}) => void) {
  const dir = await mkdtemp('/tmp/lightmao-generation-receipt-context-');
  const store = new Store(join(dir, 'isolated.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const scope = { ownerId: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), runId: randomUUID() };
    const input: AgentMessage[] = [{ role: 'user', content: '保留原生成任务，继续核对工程。', timestamp: Date.now() }];
    const calls: any[] = [], details: ToolDetail[] = [];
    const append = (batch: { name: string; arguments: any; source: string }[]) => {
      const at = Date.now();
      const group = batch.map(b => ({ id: randomUUID(), type: 'toolCall' as const, ...b }));
      input.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        content: group.map(({ source, ...call }) => call), stopReason: 'toolUse', timestamp: at,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
      for (const { source, type, ...call } of group) {
        const result = { content: [{ type: 'text' as const, text: source }], details: {} };
        const detail = archive.save(scope, call, result, false, new Date(at).toISOString());
        input.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name,
          ...archive.result(detail), isError: false, timestamp: at });
        if (call.name.startsWith('generate_')) { calls.push(call); details.push(detail); }
      }
    };
    append(['audio', 'image', 'video'].map(kind => ({ name: 'generate_' + kind,
      arguments: { name: 'Fixture ' + kind, prompt: 'Exact original ' + kind + ' request' },
      source: JSON.stringify({ jobId: randomUUID(), status: 'created', note: 'Stored task; no import or QA.' }) })));
    for (let i = 0; i < 10; i++)
      append([{ name: 'list_files', arguments: { path: 'src/' + i }, source: 'ordinary-log-' + i + ':' + 'x'.repeat(1400) }]);
    const snapshot = () => store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
    check({ store, archive, scope, calls, details, input, snapshot });
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

test('bounded exact generation receipts retain all original calls and results under ordinary history pressure', async () => fixture(f => {
  const before = f.snapshot();
  const normalized = f.archive.normalize(f.input, f.scope, new Set([f.scope.runId]), { purpose: 'main' });
  const retained = f.archive.currentContext(normalized);
  assert.equal(retained.filter(m => m.role === 'toolResult').length, 3);
  for (const c of f.calls) {
    const call = normalized.filter(m => m.role === 'assistant').flatMap(m => m.content)
      .find(p => p.type === 'toolCall' && p.id === c.id);
    assert.deepEqual(call, { type: 'toolCall', ...c });
    assert.equal(normalized.filter(m => m.role === 'toolResult' && m.toolCallId === c.id).length, 1);
  }
  assert(f.details.every(d => d.exactPage === false));
  assert.equal(f.archive.currentContext(retained.map(m => ({ ...m }))).length, 0);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(TOOL_CONTEXT_LIMITS.toolHistory, 12000);
  assert.equal(TOOL_CONTEXT_LIMITS.workingSet, 24000);
}));

for (const mutation of ['session', 'run', 'call', 'unknown', 'failed', 'arguments', 'missing-id', 'review', 'status', 'oversized'])
  test(`generation receipt retention rejects ${mutation} without promoting cached summaries`, async () => fixture(f => {
    for (const detail of f.details) {
      const d = { ...detail };
      const p = f.store.get<{ id: string; text: string }>('tool-payload', d.id, f.scope.ownerId)!;
      const raw = JSON.parse(p.text);
      if (mutation === 'session') d.sessionId = randomUUID();
      if (mutation === 'run') d.runId = randomUUID();
      if (mutation === 'call') d.toolCallId = randomUUID();
      if (mutation === 'unknown') d.state = 'unknown';
      if (mutation === 'failed') { d.state = 'failed'; d.isError = true; }
      if (mutation === 'arguments') raw.arguments.prompt = 'Different original request';
      const value = JSON.parse(raw.result.content[0].text);
      if (mutation === 'missing-id') delete value.jobId;
      if (mutation === 'review') value.promptReview = { jobId: value.jobId, noImageGeneration: true };
      if (mutation === 'status') value.status = 'displayed';
      if (mutation === 'oversized') value.note = 'x'.repeat(5000);
      raw.result.content[0].text = JSON.stringify(value);
      p.text = JSON.stringify(raw); d.sha256 = sha(p.text);
      f.store.put('tool-payload', f.scope.ownerId, p); f.store.put('tool-detail', f.scope.ownerId, d);
    }
    const before = f.snapshot();
    const normalized = f.archive.normalize(f.input, f.scope, new Set([f.scope.runId]), { purpose: 'main' });
    assert.equal(f.archive.currentContext(normalized).filter(m => m.role === 'toolResult').length, 0);
    assert.deepEqual(f.snapshot(), before);
  }));

test('damaged authenticated generation payload fails closed instead of borrowing its old summary', async () => fixture(f => {
  const d = f.details[0], p = f.store.get<{ id: string; text: string }>('tool-payload', d.id, f.scope.ownerId)!;
  f.store.put('tool-payload', f.scope.ownerId, { ...p, text: p.text + ' ' });
  const before = f.snapshot();
  assert.throws(() => f.archive.normalize(f.input, f.scope, new Set([f.scope.runId]), { purpose: 'main' }),
    /执行详情不存在或不属于当前项目/u);
  assert.deepEqual(f.snapshot(), before);
}));

test('receipt retention does not exceed the existing exact pool with one oversized atomic generation group', async () => fixture(f => {
  const first = f.input[1];
  assert.equal(first.role, 'assistant');
  if (first.role !== 'assistant') return;
  const content = first.content.map(p => p.type === 'toolCall'
    ? { ...p, arguments: { ...p.arguments, prompt: 'x'.repeat(12000) } } : p);
  const input = f.input.map((m, i) => i === 1 ? { ...first, content } : m);
  for (const d of f.details) {
    const p = f.store.get<{ id: string; text: string }>('tool-payload', d.id, f.scope.ownerId)!;
    const raw = JSON.parse(p.text); raw.arguments.prompt = 'x'.repeat(12000);
    p.text = JSON.stringify(raw);
    f.store.put('tool-payload', f.scope.ownerId, p);
    f.store.put('tool-detail', f.scope.ownerId, { ...d, sha256: sha(p.text) });
  }
  const before = f.snapshot(), normalized = f.archive.normalize(input, f.scope, new Set([f.scope.runId]), { purpose: 'main' });
  assert(!normalized.some(m => m.role === 'toolResult' && f.calls.some(c => c.id === m.toolCallId)));
  assert(!normalized.some(m => m.role === 'assistant' &&
    m.content.some(p => p.type === 'toolCall' && f.calls.some(c => c.id === p.id))));
  assert.deepEqual(f.snapshot(), before);
}));
