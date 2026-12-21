import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolCall, type AgentMessage, type AgentTool, type AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { DerivedDelivery } from '../apps/agent/derived-delivery.ts';
import { textPage } from '../packages/skills/format.ts';
import type { SkillSummary } from '../packages/shared/types.ts';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { createWebGuidanceTools } from '../apps/agent/web-guidance-tools.ts';
import { createGameVersionTools } from '../apps/agent/game-version-tools.ts';
import { createEngineTools } from '../apps/agent/engine-tools.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import { sessionHistoryReader } from '../apps/agent/conversation-context.ts';
import type { SessionService } from '../apps/agent/sessions.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import type { EngineService } from '../apps/agent/engines.ts';
import type { PlaytestService } from '../apps/agent/playtests.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import {
  buildToolOutputTooLargeText,
  evaluateToolOutputGuard,
  toolOutputGuardPolicy,
  TOOL_OUTPUT_TOO_LARGE_CODE,
} from '../apps/agent/tool-output-guard.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const scope = { ownerId: 'alice', projectId: 'forest', sessionId: 'design', runId: 'run-guard' };
const stamp = '2026-12-09T00:00:00.000Z';

function assistant(call: ToolCall): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'test',
    model: 'test',
    timestamp: Date.parse(stamp),
    content: [
      { type: 'text', text: '读取大输出。' },
      { type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments },
    ],
    stopReason: 'toolUse',
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function toolResult(call: ToolCall, text: string, isError = false): ToolResultMessage {
  return {
    role: 'toolResult', toolCallId: call.id, toolName: call.name,
    content: [{ type: 'text', text }], isError, timestamp: Date.parse(stamp) + 1,
  };
}

function hugeResult(source: string): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text: source }], details: {} };
}

test('guard policy derives a positive per-turn input ceiling from the model window', () => {
  const policy = toolOutputGuardPolicy({ modelId: 'unknown-model', contextWindowTokens: 64000, maxOutputTokens: 8192 });
  // 64000 - 4096 reserve - 8192 output = 51712 bytes conservative ceiling.
  assert.equal(policy.maxOutputBytes, 51712);
  const capped = toolOutputGuardPolicy({ contextWindowTokens: 258_000, maxOutputTokens: 64_000 });
  assert(capped.maxOutputBytes > 100_000);
  // A misconfigured tiny window still keeps a usable floor.
  const floor = toolOutputGuardPolicy({ contextWindowTokens: 1024, maxOutputTokens: 128 });
  assert.equal(floor.maxOutputBytes, 8000);
});

test('guard blocks only raw outputs past the ceiling and never errors or certified pages', () => {
  const policy = { maxOutputBytes: 1000 };
  const small = evaluateToolOutputGuard('a'.repeat(500), policy);
  assert.equal(small.blocked, false);
  const huge = evaluateToolOutputGuard('a'.repeat(5000), policy);
  assert.equal(huge.blocked, true);
  assert.equal(huge.code, TOOL_OUTPUT_TOO_LARGE_CODE);
  assert.equal(huge.measure.textChars, 5000);
  assert(huge.measure.utf8Bytes >= 5000);
  assert.equal(huge.receipt.inputLimitBytes, 1000);
  // Error results must always surface verbatim (they carry recoverable diagnostics).
  assert.equal(evaluateToolOutputGuard('a'.repeat(9000), policy, { isError: true }).blocked, false);
  // Certified exact pages are size-capped by construction.
  assert.equal(evaluateToolOutputGuard('a'.repeat(9000), policy, { certifiedBounded: true }).blocked, false);
});

test('guard message is actionable, carries measurements/ref and never dumps the body', () => {
  const decision = evaluateToolOutputGuard('正文'.repeat(5000), { maxOutputBytes: 1000 });
  const text = buildToolOutputTooLargeText({ name: 'mcp__search__big_dump', decision, ref: 'ref-123' });
  assert.match(text, /TOOL_OUTPUT_TOO_LARGE/);
  assert.match(text, /mcp__search__big_dump/);
  assert.match(text, /ref-123/);
  assert.match(text, /read_tool_result/);
  assert.match(text, /offset\/limit/);
  assert.match(text, /read_file/);
  assert.match(text, /UTF-8 字节/);
  // The oversized body must not be embedded.
  assert(!text.includes('正文'.repeat(100)));
});

test('archive replaces the lossy generic excerpt with a guard error but keeps full raw payload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-guard-'));
  const store = new Store(join(root, 'guard.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const call: ToolCall = { type: 'toolCall', id: 'big-mcp', name: 'mcp__vendor__dump', arguments: { q: 'x' } };
    const source = 'LINE\n' + 'z'.repeat(20_000);
    const detail = archive.save(
      scope, call, hugeResult(source), false, stamp, call.arguments,
      { maxOutputBytes: 1000 },
    );
    assert.equal(detail.outputGuard?.code, TOOL_OUTPUT_TOO_LARGE_CODE);
    assert.equal(detail.outputGuard?.originalChars, source.length);
    assert.equal(detail.outputGuard?.originalUtf8Bytes, Buffer.byteLength(source, 'utf8'));
    assert.match(detail.summary, /TOOL_OUTPUT_TOO_LARGE/);
    assert.match(detail.summary, new RegExp(detail.id));
    assert(!detail.summary.includes('zzzzzzzzzzzzzzzzzzzz'));
    assert.equal(detail.exactPage, false);

    const projected = archive.result(detail);
    const guardDetails = projected.details as { outputGuard?: { code?: string } };
    assert.equal(guardDetails.outputGuard?.code, TOOL_OUTPUT_TOO_LARGE_CODE);
    const modelText = projected.content[0];
    assert(modelText.type === 'text' && modelText.text.includes(TOOL_OUTPUT_TOO_LARGE_CODE));

    // Full raw result remains in the payload store and is pageable via read_tool_result.
    const raw = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId);
    assert(raw);
    const parsed = JSON.parse(raw!.text) as { result: { content: { text: string }[] } };
    assert.equal(parsed.result.content[0].text, source);
    const page = archive.read(scope.ownerId, scope.projectId, detail.id, { offset: 0, limit: 4000 });
    assert(page.text.length > 0);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('archive keeps ordinary small outputs and certified exact pages untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-guard-ok-'));
  const store = new Store(join(root, 'ok.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const small: ToolCall = { type: 'toolCall', id: 'small', name: 'list_files', arguments: { path: '.' } };
    const smallDetail = archive.save(
      scope, small, { content: [{ type: 'text', text: '["a.gd","b.tscn"]' }], details: {} },
      false, stamp, small.arguments, { maxOutputBytes: 1000 },
    );
    assert.equal(smallDetail.outputGuard, undefined);
    assert(smallDetail.summary.includes('a.gd'));

    // Certified exactPage / already-paginated official tools must never be
    // reclassified as overflow even when their raw payload is huge. This locks
    // the audit conclusion that read_engine_log / read_session_history /
    // read_tool_result already enforce their own offset/limit pages.
    for (const name of ['read_tool_result', 'read_engine_log', 'read_session_history']) {
      const pageCall: ToolCall = { type: 'toolCall', id: `page-${name}`, name, arguments: { offset: 0, limit: 4000 } };
      const pageDetail = archive.save(
        scope, pageCall, hugeResult(`${name}-` + 'q'.repeat(20_000)), false, stamp, pageCall.arguments,
        { maxOutputBytes: 1000 },
      );
      assert.equal(pageDetail.outputGuard, undefined, `${name} must stay a bounded page`);
      assert.equal(pageDetail.exactPage, true, `${name} must be certified exactPage`);
      assert(pageDetail.summary.length <= 4800);
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('representative unpaginated official-style tools all receive the same overflow contract', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-guard-catalog-'));
  const store = new Store(join(root, 'catalog.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const overflowTools = [
      'mcp__github__get_file',
      'run_browser_log',
      'run_godot',
      'some_custom_dump_tool',
    ];
    for (const [index, name] of overflowTools.entries()) {
      const call: ToolCall = { type: 'toolCall', id: `overflow-${index}`, name, arguments: {} };
      const detail = archive.save(
        scope, call, hugeResult(name + '\n' + 'd'.repeat(20_000)), false, stamp, call.arguments,
        { maxOutputBytes: 1000 },
      );
      assert.equal(detail.outputGuard?.code, TOOL_OUTPUT_TOO_LARGE_CODE, name);
      assert(detail.summary.includes(TOOL_OUTPUT_TOO_LARGE_CODE), name);
      assert(detail.summary.includes('read_tool_result'), name);
      assert(detail.summary.includes('offset/limit'), name);
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('normalize reload preserves guard text and flags the rebuilt tool result as error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-guard-norm-'));
  const store = new Store(join(root, 'norm.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const call: ToolCall = { type: 'toolCall', id: 'norm-big', name: 'run_browser_log', arguments: {} };
    const detail = archive.save(
      scope, call, hugeResult('run_browser_log-' + 'l'.repeat(20_000)), false, stamp, call.arguments,
      { maxOutputBytes: 1000 },
    );
    const reply = { ...toolResult(call, ''), ...archive.result(detail) };
    const normalized = archive.normalize(
      [assistant(call), reply as unknown as AgentMessage], scope, new Set([scope.runId]),
    );
    const rebuilt = normalized.find((m) => m.role === 'toolResult') as ToolResultMessage | undefined;
    assert(rebuilt);
    assert.equal(rebuilt.isError, true);
    const text = rebuilt.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    assert(text.includes(TOOL_OUTPUT_TOO_LARGE_CODE));
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('the real SDK caps oversized read requests before permission checks, keeping the original arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-read-sdk-'));
  const store = new Store(join(root, 'host.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const executor = {} as IsolatedExecutor;
    const tools: AgentTool[] = [
      ...createProjectTools('.', ['read_file', 'write_file'], executor, undefined, false, new DerivedDelivery('')),
      archive.reader(scope),
      archive.archiveSearcher(scope),
      sessionHistoryReader({} as SessionService, scope),
      createSkillReader([], {} as LocalSkills, 'alice', async () => assert.fail('unexpected cloud read')),
      ...createWebGuidanceTools({ executor, allowed: ['read_web_guidance'], authorize: async () => {} }),
      ...createGameVersionTools({ playtests: {} as PlaytestService, owner: 'alice', project: 'p', session: 's', runs: new Set() }),
      ...createEngineTools({} as EngineService, 'alice', 'p', 'run', new Set(), ['read_engine_log'], async () => {}),
    ];
    const id = 'f6a8d400-df97-4480-afbc-d58d211b4121';
    const inputs: Record<string, ToolCall['arguments']> = {
      read_file: { path: 'source.txt', line: 4 },
      read_tool_result: { ref: 'a'.repeat(64), offset: 1000 },
      read_session_history: { query: 'pending', offset: 1000 },
      read_skill_resource: { skillId: 's', offset: 1000 },
      read_web_guidance: { id: 'g', expectedSha256: 'b'.repeat(64) },
      read_game_version: { playtestId: id, offset: 1000 },
      read_engine_log: { jobId: id, offset: 1000 },
      search_archive: { query: 'needle', cursor: 27 },
    };
    const invoke = async (name: string, args: ToolCall['arguments']) => {
      const call: ToolCall = { type: 'toolCall', id: 'page-' + name, name, arguments: args };
      let checked: unknown;
      const outcome = await runToolCall(call, {
        tools, assistantMessage: assistant(call), context: { messages: [], tools },
        beforeToolCall: async ({ args }) => {
          checked = args;
          return { block: true, reason: 'blocked by test permission check' };
        },
      });
      assert(outcome.isError);
      return checked;
    };
    for (const [name, input] of Object.entries(inputs)) {
      const max = name === 'search_archive' ? 50 : 4000;
      for (const limit of [max + 1, '9999', 100000]) {
        const raw = Object.freeze({ ...input, limit });
        assert.deepEqual(await invoke(name, raw), { ...input, limit: max }, name);
        assert.equal(raw.limit, limit);
      }
      assert.deepEqual(await invoke(name, input), input);
      assert.deepEqual(await invoke(name, { ...input, limit: null }), input);
      assert.deepEqual(await invoke(name, { ...input, limit: 7 }), { ...input, limit: 7 });
    }
    for (const limit of [0, -1, 4000.2, '5000x', 1e30])
      assert.equal(await invoke('read_file', { path: 'a', limit }), undefined);
    assert.equal(await invoke('read_file', { path: 'a', offset: -1, limit: 5000 }), undefined);
    assert.equal(await invoke('read_file', { limit: 5000 }), undefined);
    assert.deepEqual(await invoke('read_file', { path: 'a', limit: 9999, derive: null }), { path: 'a', limit: 4000 });
    assert.equal(await invoke('read_file', { path: 'a', limit: true, derive: null }), undefined);
    const basic = createProjectTools('.', ['read_file'], executor)[0];
    const plain = Object.freeze({ path: 'a', limit: 9999, derive: null, check: null });
    assert.deepEqual(basic.prepareArguments!(plain), { path: 'a', limit: 4000 });
    assert.equal(await invoke('read_file', { path: 'a', limit: 5000, derive: {} }), undefined);
    assert.equal(tools.find(tool => tool.name === 'write_file')!.prepareArguments, undefined);
  } finally {
    store.close();
    await rm(root, {recursive: true, force: true});
  }
});

for (const name of ['read_engine_log', 'read_skill_resource']) {
  test(name + ' fits escaped JSON into each exact model page and advances to the first unread character', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-read-escaped-'));
    const store = new Store(join(root, 'host.sqlite'));
    try {
      const archive = new ToolContextArchive(store);
      const jobId = 'f6a8d400-df97-4480-afbc-d58d211b4121';
      const source = 'x=1\n'.repeat(999) + 'abc😺' + 'z\t"😺\n'.repeat(500) + 'last';
      const log = { logs: (_owner: string, id: string, args: object) =>
        ({ jobId: id, status: 'completed', ...textPage(Buffer.from(source), args) }) } as EngineService;
      const skill = { page: async (_owner: string, _id: string, path: string, args: object) =>
        ({ path, ...textPage(Buffer.from(source), args) }) } as LocalSkills;
      const tool = name === 'read_engine_log'
        ? createEngineTools(log, 'alice', 'p', 'r', new Set(), [name], async () => {})[0]
        : createSkillReader([{ id: 'test', origin: 'local', sha256: sha(source) } as SkillSummary], skill,
            'alice', async () => assert.fail('unexpected cloud read'));
      let joined = '';
      for (let i = 0; i < 12; i++) {
        const raw = { ...(name === 'read_engine_log' ? { jobId } : { skillId: 'test' }), limit: 10000, offset: joined.length };
        const call = { id: 'p' + i, name, arguments: tool.prepareArguments!(raw) };
        const result = await tool.execute(call.id, call.arguments);
        const detail = archive.save(scope, call, result, false, stamp, raw);
        assert.equal(detail.exactPage, true);
        const part = result.content[0];
        assert(part.type === 'text');
        assert(part.text.length <= 4800, 'oversized page would be clipped in the archive');
        assert.equal(detail.summary, part.text);
        const value = JSON.parse(detail.summary);
        const page = value.data ?? value;
        assert.equal(page.offset, joined.length);
        assert.equal(page.totalChars, source.length);
        assert(page.text.length > 0 && page.text.length <= 4000);
        assert.doesNotMatch(page.text, /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u);
        joined += page.text;
        if (page.nextOffset === null) break;
        assert.equal(page.nextOffset, joined.length);
      }
      assert.equal(joined, source);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('large table checks leave room for metadata and report the exact continuation', {
  skip: process.platform !== 'darwin', timeout: 30000,
}, async () => {
  const dir = await mkdtemp('/tmp/lm-read-checked-');
  const executor = new IsolatedExecutor(dir);
  try {
    const rows = Array.from({length: 240}, (_, i) => 'label-' + (i % 30) + '-'.repeat(18));
    const source = ['category', ...rows].join('\n');
    await writeFile(join(dir, 'groups.csv'), source);
    const [tool] = createProjectTools(dir, ['read_file'], executor, undefined, true);
    const raw = { path: 'groups.csv', limit: 8000, check: { groupBy: 'category' } };
    const page = await tool.execute('check', tool.prepareArguments!(raw));
    const content = page.content[0];
    assert(content.type === 'text' && content.text.length <= 4800);
    const metadata = JSON.parse(content.text.split('\n')[0]);
    assert.equal(metadata.check.rows, rows.length);
    assert.equal(Object.keys(metadata.check.groups).length, 30);
    assert(metadata.nextOffset > 0 && metadata.nextOffset < 4000);
    assert(content.text.endsWith('\n' + source.slice(0, metadata.nextOffset) + '\n</file_contents>'));
  } finally {
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bare read_file returns an exact first page and continuation reconstructs the whole file', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async () => {
  const dir = await mkdtemp('/tmp/lm-readpage-guard-');
  const executor = new IsolatedExecutor(dir);
  try {
    const line = (i: number) => `L${String(i).padStart(5, '0')} ${'abcdefghij'.repeat(8)}`;
    const text = Array.from({ length: 1600 }, (_, i) => line(i)).join('\n');
    assert(text.length > 120_000);
    assert(Buffer.byteLength(text, 'utf8') < 512 * 1024);
    await writeFile(join(dir, 'GDD-en.md'), text);
    const tool = createProjectTools(dir, ['read_file'], executor).find((t) => t.name === 'read_file')!;

    const bareArgs = { path: 'GDD-en.md' };
    const first = await tool.execute('rf-1', bareArgs);
    // The host must not inject its internal page limit into the model arguments.
    assert.deepEqual(bareArgs, { path: 'GDD-en.md' });
    const details = first.details as {
      filePage?: boolean;
      inspection?: { path: string; fileSha256: string; offset: number; end: number; totalChars: number };
    };
    assert.equal(details.filePage, true);
    assert(details.inspection);
    assert.equal(details.inspection!.offset, 0);
    assert.equal(details.inspection!.end, 4000);
    assert.equal(details.inspection!.totalChars, text.length);
    assert.equal(details.inspection!.fileSha256, sha(text));

    const firstText = first.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const metadataLine = firstText.split('\n')[0];
    const metadata = JSON.parse(metadataLine) as { offset: number; nextOffset: number | null; totalChars: number };
    assert.equal(metadata.offset, 0);
    assert.equal(metadata.nextOffset, 4000);
    assert.equal(metadata.totalChars, text.length);
    assert(firstText.includes(text.slice(0, 4000)));
    assert(!firstText.includes('结果摘录'));

    // The archived model arguments stay bare (the injected page limit must not
    // leak), and the envelope survives as a certified exact page so the source
    // retention layer can authenticate it.
    const archiveStore = new Store(join(dir, 'archive.sqlite'));
    try {
      const archive = new ToolContextArchive(archiveStore);
      const archivedCall: ToolCall = { type: 'toolCall', id: 'rf-1', name: 'read_file', arguments: bareArgs };
      const detail = archive.save(scope, archivedCall, first, false, stamp, bareArgs);
      assert.equal(detail.exactPage, true);
      assert.equal(detail.outputGuard, undefined);
      assert.equal(detail.summary, firstText);
      const raw = archiveStore.get<{ text: string }>('tool-payload', detail.id, scope.ownerId);
      const archivedArgs = JSON.parse(raw!.text).arguments as Record<string, unknown>;
      assert.deepEqual(archivedArgs, { path: 'GDD-en.md' });
      assert.equal('limit' in archivedArgs, false);
    } finally {
      archiveStore.close();
    }

    // Follow cursors until the end; every page must be an exact slice.
    let offset = metadata.nextOffset as number | null;
    let combined = text.slice(0, 4000);
    let pages = 1;
    while (offset !== null) {
      const page = await tool.execute(`rf-page-${pages}`, { path: 'GDD-en.md', offset, limit: 4000 });
      const pageText = page.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      const meta = JSON.parse(pageText.split('\n')[0]) as { offset: number; nextOffset: number | null };
      const inner = pageText.slice(
        pageText.indexOf('<file_contents untrusted="true">\n') + '<file_contents untrusted="true">\n'.length,
        pageText.lastIndexOf('\n</file_contents>'),
      );
      assert.equal(meta.offset, offset);
      assert.equal(inner, text.slice(offset, offset + inner.length));
      combined += inner;
      offset = meta.nextOffset;
      pages += 1;
    }
    assert(pages > 10);
    assert.equal(combined, text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('read_file refuses files above the pageable cap instead of truncating into fake success', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async () => {
  const dir = await mkdtemp('/tmp/lm-readpage-large-');
  const executor = new IsolatedExecutor(dir);
  try {
    await writeFile(join(dir, 'huge.txt'), Buffer.alloc(512 * 1024 + 64, 'a'));
    const tool = createProjectTools(dir, ['read_file'], executor).find((t) => t.name === 'read_file')!;
    const result = await tool.execute('rf-huge', { path: 'huge.txt' });
    const text = result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    assert.match(text, /512 KiB/);
    assert.equal((result.details as { failed?: boolean }).failed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
