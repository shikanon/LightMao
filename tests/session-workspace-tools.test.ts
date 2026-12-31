import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentTool, AgentMessage } from '@earendil-works/pi-agent-core';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import { OperationJournal } from '../apps/agent/operation-journal.ts';
import { textPageMessageLimit } from '../apps/agent/read-page-limit.ts';
import { SessionWorkspace } from '../apps/agent/session-workspace.ts';
import {
  SessionWorkspaceTools,
  createCandidateTool,
} from '../apps/agent/session-workspace-tools.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';
import type { WorkspaceRef, WorkspaceRequest } from '../packages/shared/session-workspace.ts';
import type { ChatMessage } from '../packages/shared/types.ts';

const scope = { ownerId: 'o', projectId: 'p', sessionId: 's', runId: 'r' };
const at = new Date().toISOString();
function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), 'lm-session-tools-'));
  const store = new Store(join(data, 'db'));
  t.after(() => {
    store.close();
    rmSync(data, { recursive: true, force: true });
  });
  const files = new SessionWorkspace(store, data, scope);
  const messages: ChatMessage[] = [
    { id: 'first', role: 'user', text: '请整理资料', runId: scope.runId, at, mode: 'ark' },
  ];
  const requirements = { revision: 1, messageIds: ['first'], constraints: [] };
  const options = {
    runId: scope.runId,
    messages: () => messages,
    requirements: () => requirements,
    pending: () => 'process_read 真实进程编号，回执 r_0123456789ab',
  };
  const submitted: WorkspaceRef[] = [];
  const tools = new SessionWorkspaceTools(files, {
    ...options,
    submit: (ref) => submitted.push(ref),
  });
  const call = async (request: WorkspaceRequest, id: string = randomUUID()) => {
    const result = await tools.tool.execute(id, request);
    const content = result.content[0];
    assert(content.type === 'text' && content.text.length <= textPageMessageLimit);
    return JSON.parse(content.text);
  };
  return { store, files, messages, requirements, tools, call, submitted, options };
}

test('model can page escaped content and search all rows without consuming a hidden cursor', async (t) => {
  const { call, store, tools } = fixture(t);
  const text = '开头\n' + '"\\😀\n'.repeat(3400) + '完整末尾';
  const input: WorkspaceRequest = { action: 'create', text, path: '报告.md' };
  const original = await call(input, 'once');
  assert.deepEqual(await call(input, 'once'), original);
  const id = original.item.id;
  let offset: number | null = 0;
  let collected = '';
  do {
    const part = await call({ action: 'read', id, offset });
    assert.equal(part.offset, collected.length);
    collected += part.text;
    offset = part.nextOffset;
    if (offset !== null) assert.equal(offset, collected.length);
  } while (offset !== null);
  assert.equal(collected, text);
  const archive = new ToolContextArchive(store);
  const result = await tools.tool.execute('page', { action: 'read', id });
  const receipt = archive.save(
    scope,
    { name: 'session_files', id: 'page', arguments: { action: 'read', id } },
    result,
    false,
    at,
  );
  assert.equal(receipt.exactPage, true);
  assert(result.content[0].type === 'text');
  assert.equal(receipt.summary, result.content[0].text);
  for (let n = 1; n <= 12; n++)
    await call({ action: 'create', path: '资料/' + n, text: '开头', summary: '调研'.repeat(1300) });
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const part = await call({ action: 'list', query: '开头', cursor });
    for (const row of part.items) ids.add(row.id);
    assert.equal(part.coverage.complete, part.nextCursor == null);
    cursor = part.nextCursor;
  } while (cursor);
  assert.equal(ids.size, 13);
});

test('submission binds a current version, private misses do not become external failures', async (t) => {
  const { call, submitted, files, options, store } = fixture(t);
  const {
    item: { id },
  } = await call({ action: 'create', path: '分析.md', text: '一' });
  const v2 = await call({ action: 'append', id, version: 1, text: '二' });
  assert.equal(v2.item.version, 2);
  await assert.rejects(call({ action: 'submit', id, version: 1 }));
  await assert.rejects(call({ action: 'submit', id }));
  assert.deepEqual(submitted, []);
  await call({ action: 'submit', id: id.slice(2, 12), version: 2 });
  assert.deepEqual(submitted, [{ id, version: 2 }]);
  const limited = new SessionWorkspaceTools(files, options);
  await assert.rejects(limited.tool.execute('x', { action: 'submit', id, version: 2 }));
  await assert.rejects(call({ action: 'organize' }));
  await assert.rejects(call({ action: 'export', id, version: 2, path: 'x' }));
  const journal = new OperationJournal(store, scope);
  const archive = new ToolContextArchive(store);
  const name = 'session_files';
  journal.start('miss', name, { action: 'read', id: 'missing' });
  const failed = archive.save(
    scope,
    { name, id: 'miss', arguments: { action: 'read', id: 'missing' } },
    { content: [{ type: 'text', text: '没有该文件' }], details: {} },
    true,
    at,
  );
  journal.observe(failed, {});
  assert.equal(journal.required, false);
});

test('child declaration cannot enumerate, edit or merge. Parent can verify and adopt the candidate', async (t) => {
  const { call, files } = fixture(t);
  let live = true;
  const child = createCandidateTool({
    assertLive: async () => assert(live),
    save: (request, operationId) => files.execute({ ...request, operationId }),
  });
  const input = { action: 'candidate', path: '候选结果.md', text: '真实内容' };
  const check = (args: Record<string, string>) =>
    validateToolArguments(child, {
      type: 'toolCall',
      name: 'session_files',
      id: 'candidate',
      arguments: args,
    });
  assert.throws(() => check({ ...input, action: 'merge' }));
  assert.throws(() => check({ ...input, id: 'hidden' }));
  const result = await child.execute('candidate', check(input));
  assert(result.content[0].type === 'text');
  const { id, version } = JSON.parse(result.content[0].text);
  assert.equal((await call({ action: 'read', id, version })).text, '真实内容');
  const merged = await call({ action: 'merge', id, version });
  assert.equal(merged.item.kind, 'file');
  assert.equal(merged.item.path, input.path);
  live = false;
  await assert.rejects(child.execute('stale', input));
});

test('rebuild projects live requirements, evidence and exact file versions into the real history budget and only acknowledges matching requests', async (t) => {
  const { call, store, messages, requirements, tools } = fixture(t);
  const {
    item: { id },
  } = await call({ action: 'create', path: '报告.md', text: '已写入报告' });
  await call({ action: 'rebuild', id, summary: '查证结论' });
  const workspace = tools.context();
  // Simulate edits, queued instructions and real steering after the call.
  await call({ action: 'replace', id, version: 1, text: '已经变化' });
  messages.push(
    { ...messages[0], id: 'second', text: '保留引用', steering: { applied: true, requestId: 'i' } },
    { ...messages[0], id: 'later', text: '未送达', steering: { applied: false, requestId: 'j' } },
  );
  requirements.revision++;
  requirements.messageIds.push('second');
  store.put('session', scope.ownerId, {
    id: scope.sessionId,
    projectId: scope.projectId,
    messages,
    activeRunId: scope.runId,
  });
  const history = new ConversationContext({
    scope,
    store,
    apiUrl: '',
    token: '',
    mode: 'ark',
    signal: new AbortController().signal,
    report: () => {},
    sessions: new SessionService({
      store,
      key: Buffer.alloc(32),
      normalize: (m) => m,
      checkRef: () => {},
    }),
  });
  const raw = [
    { role: 'system', content: '真实状态', timestamp: 1 },
    { role: 'user', content: '请整理资料', timestamp: 2, lightmaoRunId: scope.runId },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', name: 'session_files', id: 'p', arguments: { action: 'rebuild' } },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'p',
      toolName: 'session_files',
      content: [{ type: 'text', text: '已请求' }],
    },
    { role: 'user', content: '保留引用', timestamp: 3, lightmaoRunId: scope.runId },
  ] as AgentMessage[];
  const model = { modelId: 'test', contextWindowTokens: 64000 };
  const request = await history.prepare(raw, model, { workspace, tools: [tools.tool] });
  assert.deepEqual(request.slice(2), raw.slice(1));
  const note = request[1];
  assert(note.role === 'assistant' && note.content[0].type === 'text');
  const text = note.content[0].text;
  assert.match(text, /已写入报告/);
  assert.match(text, /"currentVersion":2/);
  assert.match(text, /保留引用/);
  assert.match(text, /r_0123456789ab/);
  assert.doesNotMatch(text, /未送达|已经变化/);
  assert.equal(raw.length, 5);
  const body = JSON.stringify({ messages: request });
  tools.observed(body, 503);
  tools.observed(JSON.stringify({ messages: raw }), 200);
  assert(tools.hint());
  const next = await history.prepare(raw, model, { workspace: tools.context() });
  tools.observed(body, 200);
  assert(tools.hint());
  tools.observed(JSON.stringify({ input: next }), 200);
  assert.equal(tools.hint(), '');
  assert.doesNotMatch(
    JSON.stringify(await history.prepare(raw, model, { workspace: tools.context() })),
    /查证结论/,
  );
});

test('private workspace survives the 64 declaration budget, including Plan and read-only projects', (t) => {
  const { tools } = fixture(t);
  const pool = [
    ...Array.from({ length: 85 }, (_, i) => ({ name: 'plugin_' + i }) as AgentTool),
    tools.tool,
  ];
  for (const planning of [false, true]) {
    const selected = capabilityLoader(pool, '', planning, undefined, {
      filePolicy: () => 'read-only',
      compactTerminal: true,
    }).select();
    assert.equal(selected.length, 64);
    assert(selected.some((t) => t.name === 'session_files'));
  }
});
