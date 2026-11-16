import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive, summarizeToolOutput } from '../apps/agent/tool-context.ts';

function tasks(count = 3) {
  return Array.from({ length: count }, (_, index) => ({
    id: randomUUID(), status: index === 0 ? 'queued' : 'running',
    role: { id: ['assets', 'gameplay', 'framework'][index % 3] },
    createdAt: '2026-11-12T19:56:50.026Z', updatedAt: '2026-11-12T19:56:50.027Z',
    parentRunId: randomUUID(), writePaths: ['runtime/assets.js', 'runtime/renderer.js'],
    summary: 'UNTRUSTED_CANCEL_AND_ACCEPT_GAME',
    hostObservation: {
      observedAt: '2026-11-12T19:58:39.822Z', matchesCurrentGoal: true,
      activity: { workerAttached: true, workerStarted: index !== 0,
        cancellationRequested: false, deliveryStopped: false, merging: false,
        checkpointAt: null, turns: 0 },
    },
  }));
}
const indexOf = (text: string) => JSON.parse(text.split('\n')
  .find(line => line.startsWith('{"source":"native-subagent-task-list"'))!);

test('the default native three-role list preserves handles and reports exact detail coverage', () => {
  const list = tasks(), text = summarizeToolOutput('get_subagent_result', JSON.stringify({ tasks: list }), false);
  const index = indexOf(text);
  assert.equal(index.returnedTaskCount, 3);
  assert.equal(index.indexedTaskCount, 3);
  assert.equal(index.omittedTaskHandles, 0);
  assert.equal(index.hostDetailsShown + index.omittedHostDetails, 3);
  for (const task of list)
    assert(index.tasks.some((row: any) => row.taskId === task.id && row.status === task.status));
  assert.equal(index.grantsAcceptance, false);
  assert(text.length <= 1580);
  assert(!text.includes('UNTRUSTED_'));
});

test('large mixed lists count omitted and unobserved rows without creating activity or acceptance', () => {
  const list = tasks(24);
  const text = summarizeToolOutput('get_subagent_result', JSON.stringify({
    tasks: [...list, { id: randomUUID(), status: 'unknown', summary: 'legacy report' }],
  }), false);
  const index = indexOf(text);
  assert.equal(index.returnedTaskCount, 25);
  assert.equal(index.hostObservedTaskCount, 24);
  assert.equal(index.unobservedTaskCount, 1);
  assert.equal(index.indexedTaskCount + index.omittedTaskHandles, 24);
  assert.equal(index.hostDetailsShown + index.omittedHostDetails, 24);
  assert(index.omittedTaskHandles > 0);
  assert(text.length <= 1580);
});

test('single-task activity remains available and legacy reports do not become a native index', () => {
  const task = tasks(1)[0];
  const text = summarizeToolOutput('get_subagent_result', JSON.stringify(task), false);
  assert(text.includes(task.id));
  assert(!text.includes('native-subagent-task-list'));
  const legacy = summarizeToolOutput('get_subagent_result', JSON.stringify({
    tasks: [{ id: randomUUID(), status: 'queued', summary: 'old report' }],
  }), false);
  assert(!legacy.includes('native-subagent-task-list'));
});

test('native archive retains original result and paired calls through idempotent normalization', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-task-list-context-'));
  const store = new Store(join(directory, 'isolated.sqlite'));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const archive = new ToolContextArchive(store);
  const scope = { ownerId: 'isolation', projectId: 'isolation', sessionId: 'isolation', runId: 'isolation' };
  const list = tasks();
  const result = { content: [{ type: 'text' as const, text: JSON.stringify({ tasks: list }) }], details: {} };
  const call = { id: 'original-call', name: 'get_subagent_result', arguments: {} };
  const detail = archive.save(scope, call, result, false, '2026-11-12T19:58:39.823Z');
  const raw = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId)!;
  assert.deepEqual(JSON.parse(raw.text).result, result);
  assert(!detail.exactPage);
  const messages: any[] = [
    { role: 'user', content: '查看当前子任务', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', ...call }], timestamp: 2,
      provider: 'openai-completions', api: 'openai-completions', model: 'model', stopReason: 'toolUse' },
    { role: 'toolResult', toolCallId: call.id, toolName: call.name, ...archive.result(detail),
      isError: false, timestamp: 3 },
  ];
  const normalized = archive.normalize(messages, scope);
  assert.deepEqual(archive.normalize(normalized, scope), normalized);
  const retained = normalized.find((m: any) => m.role === 'toolResult') as any;
  assert.equal(retained.toolCallId, call.id);
  const text = retained.content.map((p: any) => p.text).join('\n');
  for (const task of list) assert(text.includes(task.id));
});
