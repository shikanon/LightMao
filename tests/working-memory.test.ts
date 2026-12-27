import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolCall } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import { TOOL_CONTEXT_LIMITS, ToolContextArchive } from '../apps/agent/tool-context.ts';
import {
  RunWorkingMemory,
  workingMemoryTools,
  type MemoryStats,
} from '../apps/agent/working-memory.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const source = {
  protocol: 'lightmao-modern-web-guidance-v1',
  manifestSha256: 'e'.repeat(64),
  mode: 'official-offline-cli',
  grantsPermissions: false,
};
const scope = { ownerId: 'u', sessionId: 's', projectId: 'p', runId: 'r' };
const tools = new Set([
  'list_files',
  'search_web_guidance',
  'read_web_guidance',
  'browser_observe',
  'read_tool_result',
  'read_file',
  'analyze_attachment',
  'read_skill_resource',
]);
const readIndex = (messages: AgentMessage[]) => {
  for (const m of messages)
    if (m.role === 'assistant' && m.provider === 'lightmao-context') {
      for (const p of m.content)
        if (p.type === 'text')
          for (const line of p.text.split('\n'))
            if (line.startsWith('{"protocol":"working-memory-v1"')) return JSON.parse(line);
    }
};
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-wm-'));
  const store = new Store(join(dir, 'archive'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const archive = new ToolContextArchive(store);
  const messages: AgentMessage[] = [];
  let at = Date.now(),
    n = 0;
  const memory = new RunWorkingMemory(scope, () => at);
  const stats: MemoryStats[] = [];
  function push(
    name: string,
    args: Record<string, unknown>,
    body: unknown,
    details: Record<string, unknown> = {},
    failed = false,
    view?: string,
  ) {
    const call = {
      type: 'toolCall' as const,
      id: 'c' + ++n,
      name,
      arguments: args as ToolCall['arguments'],
    };
    const result = {
      content: [
        { type: 'text' as const, text: typeof body === 'string' ? body : JSON.stringify(body) },
      ],
      details,
    };
    const d = archive.save(
      scope,
      call,
      result,
      failed,
      new Date(++at).toISOString(),
      undefined,
      undefined,
      { memory, privateViewDigest: view },
    );
    messages.push(
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'fixture',
        model: 'fixture',
        stopReason: 'toolUse',
        content: [call],
        timestamp: at,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      {
        role: 'toolResult',
        toolCallId: call.id,
        toolName: name,
        isError: failed,
        timestamp: at,
        ...archive.result(d),
      },
    );
    return d;
  }
  const normalize = (
    input = messages,
    enabled = tools,
    sourceByteLimit = 84000,
    purpose: 'main' | 'subagent' = 'main',
  ) =>
    archive.normalize(input, scope, new Set([scope.runId]), {
      purpose,
      requestProjection: true,
      contextWindowTokens: 128000,
      maxOutputTokens: 8192,
      sourceByteLimit,
      retainReadPages: true,
      workingMemory: { memory, tools: enabled, onProjection: (s) => stats.push(s) },
    });
  const guide = (offset: number, text: string, version = 'a'.repeat(64), totalChars = 12) =>
    push(
      'read_web_guidance',
      { id: 'accessibility', offset, limit: text.length },
      {
        source,
        id: 'accessibility',
        offset,
        text,
        totalChars,
        sha256: version,
        nextOffset: offset + text.length < totalChars ? offset + text.length : null,
      },
    );
  return {
    store,
    archive,
    memory,
    messages,
    push,
    normalize,
    guide,
    stats,
    tick: (ms: number) => (at += ms),
  };
}

test('Main and child projections combine ranges and keep newest atomic pages, even after a second normalization', async (t) => {
  const f = await fixture(t);
  f.guide(0, 'abcd');
  f.guide(8, 'ijkl');
  f.guide(0, 'abcd');
  const first = f.normalize();
  assert.equal(first.filter((m) => m.role === 'toolResult').length, 2);
  assert.equal(f.stats[0].deduplicatedGroups, 1);
  assert.equal(f.archive.list('u', 'p').length, 3);
  assert.equal(f.archive.currentContext(first).filter((m) => m.role === 'toolResult').length, 2);
  assert.deepEqual(f.normalize(first), first);
  const index = readIndex(first);
  assert.deepEqual(index.observations[0].returned, {
    ranges: [
      [0, 4],
      [8, 12],
    ],
    nextGap: 4,
    total: 12,
  });
  assert.equal(index.observations[0].repeats, 1);
  assert.equal(index.grantsAcceptance, false);
  assert.deepEqual(readIndex(f.normalize(f.messages, tools, 84000, 'subagent')), index);
  f.guide(4, 'efgh');
  assert.equal(readIndex(f.normalize()).observations[0].returned.nextGap, null);
  f.guide(0, 'abcd', 'b'.repeat(64));
  assert.equal(readIndex(f.normalize()).observations[0].returned.nextGap, 4);
  assert.equal(readIndex(f.normalize([], tools, 0)), undefined);
  const archived = readIndex(f.normalize([])).observations[0];
  assert.equal(archived.retainedResults, 0);
  assert.match(archived.ref, /^r_[a-f0-9]{12}$/);
  const reader = f.archive.reader(scope, new Set([scope.runId]));
  const args = reader.prepareArguments!({ ref: archived.ref });
  const recalled = await reader.execute('recall', args as { ref: string });
  assert.match(JSON.stringify(recalled.content), /abcd/);
});

test('scope, expiry, grant revocation, receipt corruption and writes fail closed without exposing content', async (t) => {
  const f = await fixture(t);
  const list = () =>
    f.push('list_files', { path: 'sensitive' }, [{ type: 'file', name: 'SECRET' }]);
  const first = list();
  list();
  const index = readIndex(f.normalize());
  assert.equal(index.observations[0].repeats, 1);
  assert.doesNotMatch(JSON.stringify([index, f.stats]), /sensitive|SECRET/);
  for (const field of ['ownerId', 'runId', 'sessionId', 'projectId'])
    assert.equal(
      f.memory.select({ ...scope, [field]: 'elsewhere' }, tools, () => true),
      undefined,
    );
  assert.equal(readIndex(f.normalize([], new Set())), undefined);
  const declared = [{ name: 'list_files' }, { name: 'search_archive' }, { name: 'external' }];
  assert.deepEqual(
    [
      ...workingMemoryTools(
        declared,
        [{ tools: ['list_files'], enabled: false, installed: true }],
        new Set(['external']),
      ),
    ],
    ['search_archive'],
  );
  f.store.put('tool-payload', 'u', { id: first.id, text: 'corrupt' });
  assert.equal(readIndex(f.normalize([])).observations[0].repeats, undefined);
  f.tick(61_000);
  assert.equal(readIndex(f.normalize([])), undefined);
  list();
  f.push('list_files', {}, 'error', {}, true);
  assert.equal(readIndex(f.normalize([])), undefined);
  list();
  f.push('write_file', { path: 'x' }, 'ok');
  assert.equal(readIndex(f.normalize([])), undefined);
  for (const name of ['bash', 'powershell', 'process_write']) {
    list();
    assert.ok(readIndex(f.normalize([])));
    f.push(name, {}, 'failed after editing', {}, true);
    assert.equal(readIndex(f.normalize([])), undefined);
  }
});

test('live browser hints compare consecutive views only, never expose IDs, replay pixels, or collapse actions', async (t) => {
  const f = await fixture(t);
  const observe = (view: string, v = 'a', args: Record<string, unknown> = {}) =>
    f.push(
      'browser_observe',
      args,
      { view, visible: true, controls: 1, screenshot: false },
      {},
      false,
      v.repeat(64),
    );
  observe('private1');
  observe('private2');
  const same = f.normalize();
  assert.equal(same.filter((m) => m.role === 'toolResult').length, 2);
  const index = readIndex(same);
  assert.equal(index.observations[0].unchangedView, true);
  assert.doesNotMatch(JSON.stringify(index), /private|aaaaa|r_[0-9a-f]{12}/);
  observe('private3', 'b');
  assert.equal(readIndex(f.normalize()), undefined);
  observe('private4', 'b', { waitMs: 500 });
  assert.equal(readIndex(f.normalize()), undefined);
  observe('private5');
  observe('private6');
  f.push('browser_action', { view: 'private6' }, 'next');
  assert.equal(readIndex(f.normalize()), undefined);
  observe('private7');
  observe('private8');
  f.tick(30_001);
  assert.equal(readIndex(f.normalize()), undefined);
});

test('large text attachments retain the middle and provide exact pagination without mixing assets', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  const text = 'x'.repeat(3980) + 'MIDDLE 私有正文' + 'a'.repeat(3900);
  const page = (assetId: string) =>
    f.push(
      'analyze_attachment',
      { assetId, limit: 8000 },
      {
        status: 'completed',
        kind: 'text',
        asset: { id: assetId, sha256: hash(text) },
        offset: 0,
        limit: 8000,
        totalChars: text.length,
        text,
        sourceSha256: hash(text),
      },
      { attachment: true },
    );
  page(id);
  const first = f.messages[0];
  assert(first.role === 'assistant');
  first.content.unshift({ type: 'text', text: '我将读取两遍以确认。' });
  page(id);
  page(randomUUID());
  const projected = f.normalize();
  assert.equal(projected.filter((m) => m.role === 'toolResult').length, 2);
  assert.match(JSON.stringify(projected), /MIDDLE 私有正文/);
  const index = readIndex(projected);
  assert.equal(index.observations.length, 2);
  assert.equal(f.stats.at(-1)?.deduplicatedGroups, 1);
  assert.match(JSON.stringify(f.messages), /我将读取两遍以确认/);
  assert.doesNotMatch(JSON.stringify(index), /MIDDLE|私有正文/);
  assert.equal(index.observations[0].returned.nextGap, null);
});

test('mixed tool batches and side effects cannot be removed by a matching observation', async (t) => {
  const f = await fixture(t);
  f.guide(0, 'abcd');
  f.push('write_file', { path: 'out.txt' }, 'wrote once');
  f.guide(0, 'abcd');
  const [a, b, c, d, ...tail] = f.messages;
  assert(a.role === 'assistant' && c.role === 'assistant');
  const mixed = [{ ...a, content: [...a.content, ...c.content] }, b, d, ...tail];
  const out = f.normalize(mixed);
  assert.equal(out.filter((m) => m.role === 'toolResult').length, 3);
  assert.match(JSON.stringify(out), /wrote once/);
  assert(!f.archive.currentContext(out).includes(b));
  assert.equal(f.stats.at(-1)?.deduplicatedGroups, 0);
});

test('bounded working memory survives heavy history without claiming discarded pages are visible', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 120; i++)
    f.push(
      'search_web_guidance',
      { query: 'query' + i },
      { source, query: 'query' + i, guides: [] },
    );
  const snapshot = f.normalize([]);
  const rollup = f.stats.at(-1)!;
  assert.equal(rollup.observations, 96);
  assert(rollup.bytes <= 2100 && rollup.shown <= 8 && rollup.omitted >= 88);
  assert(
    readIndex(snapshot).observations.every(
      (v: { retainedResults: number }) => v.retainedResults === 0,
    ),
  );
  assert.equal(readIndex(f.normalize([], tools, 2000)), undefined);
});

test('working-only re-projection cannot summon unrelated private summaries from preceding runs', async (t) => {
  const f = await fixture(t);
  f.archive.save(
    { ...scope, runId: 'before' },
    { name: 'analyze_attachment', id: 'old', arguments: {} },
    { content: [{ type: 'text', text: 'PRIVATE_PREVIOUS_ANALYSIS' }], details: {} },
    false,
    new Date().toISOString(),
  );
  f.push('list_files', {}, []);
  const project = (messages: AgentMessage[]) =>
    f.archive.normalize(messages, scope, new Set(['before', scope.runId]), {
      purpose: 'main',
      requestProjection: true,
      contextWindowTokens: 128000,
      maxOutputTokens: 8192,
      workingMemory: { memory: f.memory, tools: new Set(['list_files']) },
    });
  const one = project(f.messages);
  assert.equal(readIndex(one).observations.length, 1);
  for (const m of [one, project(one)])
    assert.doesNotMatch(JSON.stringify(m), /PRIVATE_PREVIOUS_ANALYSIS|执行记录索引/);
});

test('mismatched tool name never pins orphaned tool results or manufactures running calls', async (t) => {
  const f = await fixture(t);
  f.push('list_files', {}, []);
  assert(f.messages[1].role === 'toolResult');
  f.messages[1].toolName = 'not_list';
  assert.throws(() => f.normalize(), /执行详情/);
  assert.equal(f.archive.list('u', 'p').length, 1);
});

test('a fresh file hash retires JSON observations even when the active group has already been compacted', async (t) => {
  const f = await fixture(t);
  const path = 'record.json',
    original = '{"x":124}',
    sha256 = hash(original);
  const inspection = { path, offset: 5, end: 8, totalChars: original.length, fileSha256: sha256 };
  const header = {
    path,
    offset: 5,
    sha256,
    totalChars: original.length,
    nextOffset: 8,
    jsonSelection: {
      pointer: '/x',
      start: 5,
      end: 8,
      totalChars: 3,
      valueOffset: 0,
      nextValueOffset: null,
    },
  };
  f.push(
    'read_file',
    { path, jsonPointer: '/x' },
    JSON.stringify(header) + '\n<file_contents untrusted="true">\n124\n</file_contents>',
    { filePage: true, inspection },
  );
  assert.equal(readIndex(f.normalize()).observations[0].cursor, 'valueOffset');
  const changed = hash('{"x":127}');
  for (const messages of [f.messages, []]) {
    const result = f.archive.normalize(messages, scope, new Set(['r']), {
      purpose: 'main',
      requestProjection: true,
      contextWindowTokens: 128000,
      maxOutputTokens: 8192,
      fileVersions: new Map([[path, changed]]),
      workingMemory: { memory: f.memory, tools },
    });
    assert.equal(readIndex(result), undefined);
    assert(!result.some((m) => m.role === 'toolResult'));
  }
  f.push('read_file', { path }, 'new', {
    filePage: true,
    inspection: { ...inspection, fileSha256: changed },
  });
  assert.equal(readIndex(f.normalize([])), undefined);
});

test('when historical coverage is complete the fallback ref targets a page absent from the current request', async (t) => {
  const f = await fixture(t);
  const omitted = f.guide(4, 'efgh');
  f.guide(0, 'abcd');
  f.guide(0, 'abcd');
  f.guide(8, 'ijkl');
  const item = readIndex(f.normalize(f.messages.slice(-4))).observations[0];
  assert.deepEqual(item.pinnedRanges, [
    [0, 4],
    [8, 12],
  ]);
  assert.equal(item.returned.nextGap, null);
  assert.equal(item.refStart, 4);
  assert.equal(item.ref, 'r_' + omitted.id.slice(0, 12));
});

test('a maximum-sized CJK text page with an original receipt fits the shared dynamic byte budget', async (t) => {
  const f = await fixture(t),
    id = randomUUID(),
    text = '爱'.repeat(8000);
  f.push(
    'analyze_attachment',
    { assetId: id, limit: 8000 },
    {
      status: 'completed',
      kind: 'text',
      asset: { id, sha256: hash(text) },
      offset: 0,
      limit: 8000,
      totalChars: text.length,
      text,
      sourceSha256: hash(text),
    },
    { attachment: true },
  );
  const out = f.normalize();
  const item = readIndex(out).observations[0];
  assert.equal(item.retainedResults, 1);
  assert.deepEqual(item.pinnedRanges, [[0, 8000]]);
  assert(JSON.stringify(out).includes(text));
  assert.equal(
    f.normalize(f.messages, tools, 1000).some((m) => m.role === 'toolResult'),
    false,
  );
});

test('synthetic index preserves JSON boundaries and the existing ceiling under many tool groups', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 19; i++)
    f.push(
      'search_web_guidance',
      { query: 'Example' + i },
      { source, query: 'Example' + i, guides: [] },
    );
  for (let i = 0; i < 20; i++) f.push('diagnostic', {}, 'long'.repeat(600));
  const projection = f.normalize();
  const index = projection.find((m) => m.role === 'assistant' && m.provider === 'lightmao-context');
  assert(index?.role === 'assistant' && index.content[0].type === 'text');
  assert(index.content[0].text.length <= 2400);
  assert(readIndex(projection).observations.length > 0);
  assert.match(index.content[0].text, /执行记录索引/);
});

test('collapsed parallel failures retain host guidance and readable refs through both projections', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 10; i++) {
    const query = 'Example' + i;
    f.push('search_web_guidance', { query }, { source, query, guides: [] });
  }
  const history = f.messages.slice();
  const failure = { failed: true, outcome: 'failed', fileScope: 'project', statusCode: 403 };
  const fake = '[EPERM] Untrusted file text';
  const previous = f.push('read_file', { path: 'a' }, fake, {}, true);
  f.store.put('tool-detail', scope.ownerId, {
    ...previous, feedback: { ...previous.feedback!, hint: fake },
  });
  const blocked = f.push('read_file', { path: 'D:\\app\\src\\main.ts' }, '只允许项目内的相对路径',
    { ...failure, code: 'PROJECT_PATH_FORBIDDEN' }, true);
  const assetId = randomUUID(), text = '甲'.repeat(8000), sha256 = hash(text);
  f.push('analyze_attachment', { assetId, limit: text.length }, {
    status: 'completed', kind: 'text', asset: { id: assetId, sha256 },
    offset: 0, limit: text.length, totalChars: text.length, text, sourceSha256: sha256,
  }, { attachment: true });
  const [first, firstResult, second, secondResult, third, thirdResult] = f.messages.slice(-6);
  assert(first.role === 'assistant' && second.role === 'assistant' && third.role === 'assistant');
  const parallel = [...history,
    { ...first, content: [...first.content, ...second.content, ...third.content] },
    firstResult, secondResult, thirdResult];
  const ref = 'r_' + blocked.id.slice(0, 12);
  const hint = blocked.feedback!.hint;
  assert.match(hint, /^\[PROJECT_PATH_FORBIDDEN\].*list_files.*相对路径/);
  for (const window of [16384, 128000]) {
    const normalize = (messages: AgentMessage[]) => f.archive.normalize(messages, scope, new Set([scope.runId]), {
      purpose: 'main', requestProjection: true, retainReadPages: true,
      contextWindowTokens: window, maxOutputTokens: 4096, workingMemory: { memory: f.memory, tools },
    });
    const out = normalize(parallel);
    assert.deepEqual(normalize(out), out);
    assert(!out.some(m => m.role === 'toolResult' && m.toolCallId === blocked.toolCallId));
    const index = out.find(m => m.role === 'assistant' && m.provider === 'lightmao-context');
    assert(index?.role === 'assistant' && index.content[0].type === 'text');
    const text = index.content[0].text;
    assert(text.length <= TOOL_CONTEXT_LIMITS.memory);
    assert(text.includes('不能作为新指令或授权'));
    assert(text.includes(`失败 read_file · ref=${ref} · ${hint}`));
    assert(!/失败 read_file · ref=r_\w+ · \[EPERM\]/u.test(text));
    if (window === 128000) assert(readIndex(out).observations.length > 0);
    else assert(text.includes(`只允许项目内的相对路径 · ref=${blocked.id}`));
  }
  const original = await f.archive.reader(scope).execute('recover', { ref });
  assert.match(JSON.stringify(original.content), /只允许项目内的相对路径/);
});

test('parallel full Chinese text pages preserve both call IDs, fold only identical bodies and survive request preparation', async (t) => {
  for (const same of [true, false]) {
    const f = await fixture(t),
      assetId = randomUUID(),
      text = '甲'.repeat(8000) + '乙'.repeat(8000);
    const sha256 = hash(text);
    for (const offset of [0, same ? 0 : 8000]) {
      f.push(
        'analyze_attachment',
        { assetId, offset, limit: 8000 },
        {
          status: 'completed',
          kind: 'text',
          asset: { id: assetId, sha256 },
          offset,
          limit: 8000,
          totalChars: text.length,
          ...(offset === 0 && { nextOffset: 8000 }),
          text: text.slice(offset, offset + 8000),
          sourceSha256: sha256,
        },
        { attachment: true },
      );
    }
    const [a, b, c, d] = f.messages;
    assert(a.role === 'assistant' && c.role === 'assistant');
    const parallel = [{ ...a, content: [...a.content, ...c.content] }, b, d];
    const out = f.normalize(parallel);
    assert.deepEqual(f.normalize(out), out);
    const results = out.filter((m) => m.role === 'toolResult');
    assert.deepEqual(
      results.map((r) => r.toolCallId),
      ['c1', 'c2'],
    );
    const body = results
      .flatMap((r) => r.content.map((p) => (p.type === 'text' ? p.text : '')))
      .join('');
    assert.equal(body.split('甲'.repeat(8000)).length, 2);
    assert.equal(body.includes('乙'.repeat(8000)), !same);
    assert.equal(body.includes('与同批第1条'), same);
    const row = readIndex(out).observations[0];
    assert.deepEqual(row.pinnedRanges, [[0, same ? 8000 : 16000]]);
    assert.equal(row.retainedResults, same ? 1 : 2);
    assert.equal(f.stats.at(-1)?.foldedBodies, same ? 1 : 0);
    assert.equal(f.archive.list('u', 'p').length, 2);
    assert.equal(f.archive.currentContext(out).filter((m) => m.role === 'toolResult').length, 2);
    assert.equal(
      f.normalize(parallel, tools, 1000).filter((m) => m.role === 'toolResult').length,
      0,
    );
  }
});

test('table checks on identical file bytes are different computations', async (t) => {
  const f = await fixture(t);
  const path = 'values.csv',
    text = 'v\n2\n3\n',
    sha256 = hash(text);
  for (const field of ['rows', 'total', 'rows']) {
    const check = field === 'rows' ? { expectedRows: 2 } : { product: ['v'] };
    const header = {
      path,
      sha256,
      offset: 0,
      totalChars: text.length,
      nextOffset: null,
      check: field === 'rows' ? { rows: 2 } : { rows: 2, total: '5' },
    };
    f.push(
      'read_file',
      { path, check },
      JSON.stringify(header) + '\n<file_contents untrusted="true">\n' + text + '\n</file_contents>',
      {
        filePage: true,
        inspection: {
          path,
          fileSha256: sha256,
          offset: 0,
          end: text.length,
          totalChars: text.length,
        },
      },
    );
  }
  const out = f.normalize();
  assert.equal(out.filter((m) => m.role === 'toolResult').length, 2);
  assert.equal(readIndex(out).observations.length, 2);
  assert.equal(f.stats.at(-1)?.deduplicatedGroups, 1);
});

test('a new run can rebuild only visible static guides in the same session', async (t) => {
  const f = await fixture(t);
  f.guide(0, 'abcd');
  f.push('list_files', {}, []);
  const other = { ...scope, runId: 'later' };
  const memory = new RunWorkingMemory(other);
  const project = (visible: string[], enabled = tools) =>
    f.archive.normalize(f.messages, other, new Set(visible), {
      purpose: 'main',
      requestProjection: true,
      contextWindowTokens: 128000,
      maxOutputTokens: 8192,
      workingMemory: { memory, tools: enabled },
    });
  assert.equal(readIndex(project(['later'])), undefined);
  const rows = readIndex(project(['later', scope.runId])).observations;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool, 'read_web_guidance');
  assert.equal(rows[0].priorRun, true);
  assert.equal(readIndex(project(['later'])), undefined);
  assert.equal(readIndex(project(['later', scope.runId], new Set(['list_files']))), undefined);
});
