import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolCall } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import sharp from 'sharp';
import { Store } from '../packages/shared/store.ts';
import type { ToolDetail } from '../packages/shared/types.ts';
import {
  TOOL_CONTEXT_LIMITS,
  ToolContextArchive,
  summarizeToolOutput,
} from '../apps/agent/tool-context.ts';
import { directImageReadResult } from '../apps/agent/direct-image-read.ts';

const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
const at = new Date().toISOString();
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lm-receipt-'));
  const store = new Store(join(root, 'store.db'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const archive = new ToolContextArchive(store);
  const save = (id: string, context = scope) =>
    archive.save(
      context,
      { id, name: 'tool_' + id, arguments: { query: 'private' } },
      { content: [{ type: 'text', text: 'evidence-' + id + 'x'.repeat(5000) }], details: {} },
      false,
      at,
    );
  return { archive, save, store };
}

function assistant(call: ToolCall): AssistantMessage {
  return {
    role: 'assistant',
    provider: 'test',
    api: 'openai-completions',
    model: 'test',
    content: [call],
    timestamp: Date.parse(at),
    stopReason: 'toolUse',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

test('short tool refs are resolved before validation and archived with both wire and canonical arguments', async (t) => {
  const { save, archive } = await fixture(t);
  const original = save('initial');
  const ref = /ref=(r_[a-f0-9]{12})/.exec(archive.modelText(original))![1];
  const runs = new Set([scope.runId]);
  const reader = archive.reader(scope, runs),
    searcher = archive.searcher(scope, runs);
  const tools = [reader, searcher];
  const call: ToolCall = {
    type: 'toolCall',
    id: 'read',
    name: reader.name,
    arguments: { ref, limit: 9000 },
  };
  let saved: ToolDetail | undefined;
  const outcome = await runToolCall(call, {
    tools,
    context: { messages: [], tools },
    assistantMessage: assistant(call),
    afterToolCall: async ({ toolCall, args, result, isError }) => {
      assert.deepEqual(args, { ref: original.id, limit: 4000 });
      saved = archive.save(
        scope,
        { ...toolCall, arguments: args },
        result,
        isError,
        at,
        toolCall.arguments,
      );
      return undefined;
    },
  });
  assert.equal(outcome.isError, false);
  assert(saved);
  const page = archive.read(scope.ownerId, scope.projectId, saved.id, { limit: 1000 });
  assert(page.text.includes('"ref": "' + ref + '"'));
  assert(page.text.includes('"ref": "' + original.id + '"'));
  assert.match(archive.modelText(saved), /"offset":4000/);
  assert.deepEqual(searcher.prepareArguments?.({ ref, query: 'evidence' }), {
    ref: original.id,
    query: 'evidence',
  });
  const search = await searcher.execute('search', { ref, query: 'evidence' });
  assert(search.content[0].type === 'text');
  assert.equal(JSON.parse(search.content[0].text).ref, original.id);
  const short = await reader.execute('short', { ref });
  const full = await reader.execute('full', { ref: original.id });
  assert.deepEqual(short, full);
  const recent = await reader.execute('list', {});
  assert(recent.content[0].type === 'text');
  assert.equal(JSON.parse(recent.content[0].text)[0].shortRef, ref);
  runs.clear();
  await assert.rejects(reader.execute('revoked', { ref }), { statusCode: 404 });
  await assert.rejects(searcher.execute('revoked', { ref, query: 'evidence' }), {
    statusCode: 404,
  });
});

test('a unique bare 12-digit tool ref resolves to the same receipt before dispatch and on direct reads', async (t) => {
  const { save, archive } = await fixture(t);
  const original = save('initial');
  const ref = original.id.slice(0, 12);
  const runs = new Set([scope.runId]);
  const reader = archive.reader(scope, runs);
  const searcher = archive.searcher(scope, runs);
  for (const tool of [reader, searcher]) {
    const args = { ref, query: 'evidence' };
    const canonical = { ...args, ref: original.id };
    assert.deepEqual(tool.prepareArguments?.(args), canonical);
    assert.equal(args.ref, ref);
    assert.deepEqual(await tool.execute('bare', args), await tool.execute('full', canonical));
  }
  runs.clear();
  for (const tool of [reader, searcher]) {
    const args = { ref, query: 'evidence' };
    assert.throws(() => tool.prepareArguments?.(args), { statusCode: 404 });
    await assert.rejects(tool.execute('revoked', args), { statusCode: 404 });
  }
});

test('invalid refs recover only from authorized records, ambiguous aliases and changed payloads fail closed', async (t) => {
  const { archive, save, store } = await fixture(t);
  const visible = save('visible');
  const foreign = [
    save('hiddenRun', { ...scope, runId: 'other' }),
    save('hiddenOwner', { ...scope, ownerId: 'other' }),
    save('hiddenProject', { ...scope, projectId: 'other' }),
  ];
  const reader = archive.reader(scope);
  const failure = async (ref: string) => {
    const error = await reader.execute('read', { ref }).then(
      () => assert.fail(),
      (e) => e,
    );
    assert.equal(error.statusCode, 404);
    assert.match(error.message, /read_tool_result\(\{\}\)/);
    assert(error.message.includes(visible.id));
    assert.doesNotMatch(error.message, /hidden|private|evidence-/);
    return error.message;
  };
  const unknown = await failure('f'.repeat(64));
  for (const d of foreign) {
    assert.equal(await failure(d.id), unknown);
    assert.equal(await failure('r_' + d.id.slice(0, 12)), unknown);
    assert.equal(await failure(d.id.slice(0, 12)), unknown);
  }
  assert.equal(await failure(visible.sha256), unknown);
  for (const bad of [
    visible.toolCallId,
    visible.id.slice(0, 11),
    visible.id.slice(0, 13),
    './path/file.txt',
  ])
    assert.match(await failure(bad), /短引用/);
  const alias = 'r_' + visible.id.slice(0, 12);
  const id = visible.id.slice(0, 12) + 'a'.repeat(52);
  store.put('tool-detail', scope.ownerId, { ...visible, id });
  assert.match(await failure(alias), /多个匹配/);
  assert.match(await failure(alias.slice(2)), /多个匹配/);
  assert.throws(() => reader.prepareArguments?.({ ref: alias.slice(2) }), /多个匹配/);
  await reader.execute('disambiguated', { ref: visible.id });
  store.put('tool-detail', scope.ownerId, { ...visible, id, runId: 'other' });
  await reader.execute('ok', { ref: alias });
  await reader.execute('ok', { ref: alias.slice(2) });
  store.put('tool-payload', scope.ownerId, { id: visible.id, text: 'altered' });
  await assert.rejects(reader.execute('tampered', { ref: alias }), { statusCode: 404 });
  await assert.rejects(reader.execute('tampered', { ref: alias.slice(2) }), { statusCode: 404 });
});

test('recent receipt recovery stays valid JSON under escaping and only loads visible tool details', async (t) => {
  const { archive, store, save } = await fixture(t);
  const expected = [];
  for (let n = 0; n < 7; n++) {
    const d = save(String(n));
    store.put('tool-detail', scope.ownerId, { ...d, summary: '\u0000'.repeat(300) });
    expected.unshift(d.id);
    save('other-' + n, { ...scope, runId: 'outside' });
  }
  store.list = () => assert.fail('recovery should not decode unrelated history');
  const result = await archive.reader(scope).execute('recent', {});
  const d = archive.save(
    scope,
    { id: 'recent', name: 'read_tool_result', arguments: {} },
    result,
    false,
    at,
  );
  const list = JSON.parse(d.summary) as Array<{ ref: string; shortRef: string }>;
  assert.deepEqual(
    list.map((item) => item.ref),
    expected.slice(0, 5),
  );
  assert(list.every((item) => item.shortRef === 'r_' + item.ref.slice(0, 12)));
});

test('compact visual receipts keep every viewport, whole action IDs and canonical handoff fields', () => {
  const id = randomUUID();
  const frames = [1, 2, 3].map((i) => ({
    id: 'frame-' + i,
    width: 900,
    height: 600,
    errors: ['diagnostic'.repeat(70)],
    availableActionIds: ['node-' + i + ':click', 'wait'],
    untrustedControlLabels: { ['node-' + i + ':click']: 'Play' },
    browser: { actions: 1, lastActionChanged: true },
  }));
  for (const candidate of [true, false]) {
    const name = candidate ? 'create_visual_experiment' : 'capture_visual_output';
    const result = {
      id,
      kind: candidate ? 'candidate' : 'baseline',
      frames,
      input: { path: 'index.html' },
    };
    const summary = summarizeToolOutput(name, JSON.stringify(result), false);
    assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
    const page = JSON.parse(summary);
    assert.equal(page.artifactId, id);
    assert.equal(page.candidateId, candidate ? id : undefined);
    assert.equal(page.grantsAcceptance, false);
    for (const [i, f] of frames.entries()) {
      assert.equal(page.frames[i].frameId, f.id);
      assert.equal(page.frames[i].errorCount, f.errors.length);
      assert.deepEqual(page.frames[i].availableActionIds, f.availableActionIds);
      assert.equal(page.frames[i].browser.lastActionChanged, true);
    }
    const crowded = frames.map((f) => ({
      ...f,
      availableActionIds: Array.from({ length: 48 }, (_, i) => 'node-' + i + ':click'),
    }));
    const crowdedPage = JSON.parse(
      summarizeToolOutput(name, JSON.stringify({ ...result, frames: crowded }), false),
    );
    for (const f of crowdedPage.frames) {
      assert(f.availableActionIds.length > 0 && f.availableActionIds.length < f.actionCount);
      assert(f.availableActionIds.every((a: string) => crowded[0].availableActionIds.includes(a)));
    }
    assert.match(crowdedPage.summary, /read_tool_result/);
  }
});

test('direct image replay binds the resolved frame to its exact original alias and visible run', async (t) => {
  const { archive } = await fixture(t);
  const bytes = await sharp({ create: { width: 12, height: 12, channels: 3, background: 'teal' } })
    .jpeg()
    .toBuffer();
  const hash = createHash('sha256').update(bytes).digest('hex');
  const ids = { artifactId: randomUUID(), frameId: 'frame-1' };
  const result = directImageReadResult(
    {
      kind: 'visual-frame',
      ...ids,
      projectSourceSha256: 'b'.repeat(64),
      pixelsSha256: hash,
    },
    {
      pipelineVersion: 'attachment-visible-v2',
      sourceSha256: hash,
      sampleSha256: hash,
      width: 12,
      height: 12,
      mime: 'image/jpeg',
      bytes: bytes.length,
      firstFrameOnly: true,
      decoderSha256: hash,
    },
    bytes,
  );
  const call: ToolCall = {
    type: 'toolCall',
    id: 'frame',
    name: 'inspect_visual_frame',
    arguments: { artifactId: 'latest' },
  };
  const d = archive.save(scope, { ...call, arguments: ids }, result, false, at, call.arguments);
  const normalize = (input: ToolCall, active = scope) =>
    archive.normalize(
      [
        assistant(input),
        {
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          ...archive.result(d),
          timestamp: Date.parse(at) + 1,
          isError: false,
        },
      ],
      active,
      new Set([active.runId]),
    );
  assert(
    normalize(call).some(
      (m) => m.role === 'toolResult' && m.content.some((c) => c.type === 'image'),
    ),
  );
  assert.throws(() => normalize({ ...call, arguments: { artifactId: 'latest', frameId: '2' } }));
  assert.throws(() => normalize(call, { ...scope, runId: 'other' }));
});
