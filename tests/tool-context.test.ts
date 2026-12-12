import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { inspectGridAlpha } from '../apps/agent/game-asset-pixels.ts';
import {
  ToolContextArchive,
  TOOL_CONTEXT_LIMITS,
  summarizeToolOutput,
} from '../apps/agent/tool-context.ts';

test('large asset QA keeps late named invisible tiles and the original source binding in the model summary', () => {
  const summary = summarizeToolOutput(
    'inspect_game_asset_pixels',
    JSON.stringify({
      inspected: true,
      source: { assetId: 'actual-asset-id', sha256: 'a'.repeat(64), width: 2048, height: 2048 },
      qa: {
        tiles: Array.from({ length: 128 }, (_, index) => ({
          index,
          name: 'tile-' + index,
          visiblePixels: 1000,
          evidence: 'actual pixel metadata '.repeat(10),
        })),
        unexpectedEmptyTiles: [
          { index: 95, name: 'invisible-lightning', hiddenRgbPixels: 1048576 },
        ],
        visibilityPassed: false,
        ignoredTrailingIndices: [128],
      },
    }),
    true,
  );
  assert(summary.includes('invisible-lightning'));
  assert(summary.includes('95'));
  assert(summary.includes('1048576'));
  assert(summary.includes('false'));
  assert(summary.includes('a'.repeat(64)));
  assert(summary.includes('2048×2048'));
  assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
  const prepared = summarizeToolOutput(
    'prepare_game_asset',
    JSON.stringify({
      manifestPath: 'assets/fx/manifest.json',
      sourceSha256: 'b'.repeat(64),
      technicalPassed: false,
      files: Array.from({ length: 80 }, (_, index) => ({ path: 'frame-' + index + '.png' })),
      partialTiles: {
        passing: [{ index: 0, name: 'ice-icon', path: 'assets/fx/ice-icon.png' }],
        failed: [15],
      },
      qaSummary: {
        failedTiles: [{ index: 15, name: 'missing-ultimate', empty: true, alphaMax: 0 }],
      },
    }),
    true,
  );
  assert(prepared.includes('missing-ultimate'));
  assert(prepared.includes('assets/fx/ice-icon.png'));
  assert(prepared.includes('false'));
});

test('one checked PNG layer keeps the named tile geometry and alpha in the first receipt', () => {
  const image = { width: 32, height: 16, data: new Uint8Array(32 * 16 * 4) };
  image.data[(3 * image.width + 2) * 4 + 3] = 128;
  const qa = inspectGridAlpha(image, { columns: 1, rows: 1, names: ['card-portrait'] });
  const source = JSON.stringify({
    inspected: true,
    source: {
      assetId: 'asset-portrait', name: 'portrait-from-reference-'.repeat(12),
      sha256: 'a'.repeat(64), width: 32, height: 16, byteVerification: 'sha256-and-size',
      binding: { kind: 'completed-session-generation', jobId: 'generation-job', layerZIndex: 6 },
    },
    qa,
  });
  assert(source.length > TOOL_CONTEXT_LIMITS.result - 220);
  const summary = summarizeToolOutput('inspect_game_asset_pixels', source, false);
  const row = summary.split('\n').find((line) => line.startsWith('格 '));
  assert(row);
  const { name, sourceRect, visibleBounds, alpha } = JSON.parse(row.slice(2));
  assert.equal(name, qa.tiles[0].name);
  assert.deepEqual(sourceRect, qa.tiles[0].sourceRect);
  assert.deepEqual(visibleBounds, qa.tiles[0].visibleBounds);
  assert.deepEqual(alpha, [0, 128]);
  assert(summary.includes('"jobId":"generation-job","layerZIndex":6'));
  assert(summary.includes('格位 1/1'));
  assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
});

const scope = { ownerId: 'alice', projectId: 'forest', sessionId: 'design', runId: 'run-1' };

test('oversized SDK validation keeps the exact field constraint ahead of echoed code', () => {
  const source =
    'Validation failed for tool "write_file":\n  - content: must not have more than 32000 characters\n\nReceived arguments:\n' +
    JSON.stringify(
      { path: 'main.js', content: 'echoed code is not a diagnostic; '.repeat(1800) },
      null,
      2,
    );
  const summary = summarizeToolOutput('write_file', source, true);
  assert(summary.includes('content: must not have more than 32000 characters'));
  assert(summary.includes('edit_file'));
  assert(summary.includes('冻结契约'));
  assert(!summary.includes('echoed code'));
  assert(!summary.includes('Received arguments'));
  assert(summary.length < TOOL_CONTEXT_LIMITS.result);
  assert(!summarizeToolOutput('read_file', source, true).startsWith('工具参数校验失败'));
});

test('prepared asset summaries retain exact zero counts and never turn missing or malformed QA into zero', () => {
  const payload = {
    frameCount: 8,
    technicalPassed: true,
    sourceSha256: 'a'.repeat(64),
    manifestSha256: 'b'.repeat(64),
    committedFiles: Array.from({ length: 128 }, (_, i) => ({
      path: `assets/frame-${i}.png`,
      sha256: 'c'.repeat(64),
    })),
    qaSummary: { emptyFrames: [], edgeTouchFrames: [], clippedFrames: [], opaqueFrames: [] },
  };
  const summary = summarizeToolOutput('prepare_game_asset', JSON.stringify(payload), true);
  for (const key of Object.keys(payload.qaSummary)) assert(summary.includes(`"${key}":0`));
  assert(summary.includes('"frameCount":8'));
  assert(summary.includes('manifest SHA ' + payload.manifestSha256));
  assert(summary.includes('不代表角色相似、动画或游戏验收'));
  const malformed = summarizeToolOutput(
    'prepare_game_asset',
    JSON.stringify({
      ...payload,
      qaSummary: { emptyFrames: [0, 0], edgeTouchFrames: [8], clippedFrames: '0' },
    }),
    true,
  );
  for (const key of Object.keys(payload.qaSummary))
    assert(malformed.includes(`"${key}":"unknown"`));
});

test('bounded asset history retains actionable matte evidence ahead of bulky file and tile lists without granting acceptance', () => {
  const payload = JSON.stringify({
    manifestPath: 'assets/attack/manifest.json',
    sourceSha256: 'c'.repeat(64),
    technicalPassed: false,
    committedFiles: Array.from({ length: 128 }, (_, i) => ({
      path: `frame-${i}.png`,
      sha256: 'a'.repeat(64),
    })),
    qaSummary: {
      failedTiles: Array.from({ length: 128 }, (_, index) => ({
        index,
        name: 'tile-' + index,
        edgeTouchPixels: 2000,
        ...(index === 95
          ? {
              matteDiagnostics: {
                version: 'boundary-matte-v1',
                outcome: 'possible_key_mismatch',
                requestedKeyColor: '#00ff00',
                observedBoundaryColor: '#03c141',
                suggestedKeyColor: '#03c141',
              },
            }
          : {}),
      })),
    },
  });
  const summary = summarizeToolOutput('prepare_game_asset', payload, true);
  assert(summary.includes('格 95'));
  assert(summary.includes('keyColor=#03c141'));
  assert(summary.includes('margin裁掉源图边缘'));
  assert(summary.includes('未自动修复'));
  assert(summary.includes('技术检查 false'));
  assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
  assert(!summary.includes('frame-127.png'));
  assert.doesNotThrow(() =>
    summarizeToolOutput(
      'prepare_game_asset',
      JSON.stringify({ qaSummary: { failedTiles: 'malformed external metadata' } }),
      true,
    ),
  );
});

test('reference motion summaries retain decoded timestamps and partial coverage on initial and later perception reads', () => {
  const refused = summarizeToolOutput(
    'analyze_reference',
    JSON.stringify({
      error: '当前恢复状态不允许提交' + '附加诊断。'.repeat(1500),
      code: 'GOAL_PERCEPTION_DRAFT_NOT_STARTED',
      submission: 'not_started',
      notStarted: true,
    }),
    true,
  );
  assert(refused.includes('本次模型请求未发送'));
  assert(refused.includes('不代表旧未决请求已解除'));
  for (const name of ['analyze_reference', 'get_perception_result']) {
    const summary = summarizeToolOutput(
      name,
      JSON.stringify({
        id: 'actual-window-job',
        requestId: 'reference-window:' + 'a'.repeat(64),
        status: 'completed',
        purpose: 'vision',
        sourceVersion: 'b'.repeat(64),
        model: 'vision-model',
        inputManifest: Array.from({ length: 12 }, (_, i) => ({
          id: 'reference-motion-' + i,
          kind: 'image',
          seconds: 30 + i / 10,
          sha256: 'c'.repeat(64),
          bytes: 123,
        })),
        result: {
          summary: 'Only sampled body and VFX are visible. '.repeat(80),
          observations: [],
          unknowns: ['Effect ownership remains unknown'],
        },
        ...(name === 'analyze_reference'
          ? { referenceWindow: { window: { crop: { x: 300, y: 1000, width: 200, height: 300 } } } }
          : {}),
      }),
      true,
    );
    assert(summary.includes('原片短时采样 12 帧'));
    assert(summary.includes('30,30.1,30.2'));
    assert(summary.includes('不证明完整动作、特效归属或声音'));
    assert(summary.includes('windowIntentId=' + 'a'.repeat(64)));
    assert(summary.includes('frameId=frame-N'));
    assert(summary.includes('observation:{jobId:上面的实际任务ID,evidenceId:该条观察的实际ID}'));
    assert(summary.includes('原片版本 ' + 'b'.repeat(64)));
    assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
  }
});

test('asset summaries distinguish low-alpha residue from strong clipping and preserve explicit cleanup costs', () => {
  const payload = {
    technicalPassed: false,
    files: Array.from({ length: 128 }, (_, i) => 'assets/generated/frame-' + i + '.png'),
    qaSummary: {
      failedTiles: [
        { index: 0, edgeTouchPixels: 1, edgeAlphaMax: 6, clippedPixels: 0 },
        { index: 1, edgeTouchPixels: 8, edgeAlphaMax: 255, clippedPixels: 0 },
        { index: 2, edgeTouchPixels: 1, edgeAlphaMax: 6, clippedPixels: 3 },
      ],
      alphaCleanups: [{ index: 3, floor: 6, removedPixels: 9, removedEdgePixels: 1 }],
    },
  };
  const summary = summarizeToolOutput('prepare_game_asset', JSON.stringify(payload), false);
  assert(summary.includes('格0触边最大Alpha=6/255'));
  assert(!summary.includes('格1触边最大Alpha='));
  assert(!summary.includes('格2触边最大Alpha='));
  assert(summary.includes('显式alphaFloor=6：格3移除9像素'));
  assert(summary.includes('不能证明原图未裁切'));
  assert(summary.includes('技术检查 false'));
  assert(!summary.includes('视频有高Alpha像素触边'));
  assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
  const video = summarizeToolOutput(
    'prepare_game_asset',
    JSON.stringify({
      ...payload,
      kind: 'ultimate_video',
      motionReviewWindows: [{
        peakFrame: 24,
        candidateWindow: { startSeconds: 1.76, durationSeconds: 0.48, frameCount: 8 },
      }],
    }),
    false,
  );
  assert.match(video, /视频有高Alpha像素触边.+源视频裁掉的内容无法靠增加输出留白/);
  assert(video.includes('复查触边峰值帧24'));
  assert(video.includes('candidateWindow={"startSeconds":1.76,"durationSeconds":0.48,"frameCount":8}'));
  const residueOnly = summarizeToolOutput(
    'prepare_game_asset',
    JSON.stringify({
      kind: 'ultimate_video',
      qaSummary: { failedTiles: [payload.qaSummary.failedTiles[0]] },
    }),
    false,
  );
  assert(!residueOnly.includes('视频有高Alpha像素触边'));
  const inspected = summarizeToolOutput(
    'inspect_game_asset_pixels',
    JSON.stringify({
      files: payload.files,
      qa: {
        visibilityPassed: true,
        unexpectedEmptyTiles: [],
        tiles: payload.qaSummary.failedTiles,
      },
    }),
    false,
  );
  assert(inspected.includes('格0触边最大Alpha=6/255'));
  assert(inspected.includes('可见性检查 true'));
  assert(!inspected.includes('格1触边最大Alpha='));
  assert(!inspected.includes('格2触边最大Alpha='));
});
const stamp = Date.parse('2026-11-01T00:00:00Z');

test('the actual native frame export keeps its full asset, native source and ROI handoff in model context and its raw archive unchanged', async () => {
  const fixture = JSON.parse(
    await readFile(
      new URL('./fixtures/reference-native-frame-export.json', import.meta.url),
      'utf8',
    ),
  );
  const root = await mkdtemp(join(tmpdir(), 'lm-native-export-context-')),
    store = new Store(join(root, 'db.sqlite'));
  try {
    const archive = new ToolContextArchive(store),
      raw = fixture.payload;
    const source = raw.result.content.find((c: { type: string }) => c.type === 'text').text;
    assert(source.length > TOOL_CONTEXT_LIMITS.result - 220);
    const original = JSON.parse(source);
    assert.equal(original.asset.id, 'e914c902-4322-5360-ad27-9f7fbcbea515');
    assert.equal(original.manifest.resolution, 'native');
    const detail = archive.save(
      scope,
      { id: 'actual-native-export', name: 'export_reference_frame', arguments: raw.arguments },
      raw.result,
      raw.isError,
      new Date(stamp).toISOString(),
    );
    assert.equal(detail.exactPage, true);
    assert.equal(detail.state, 'completed');
    assert.equal(detail.summary, source);
    assert.equal(
      detail.sha256,
      fixture.payloadSha256,
      'the original tool payload is retained byte for byte',
    );
    const text = archive
      .result(detail)
      .content.filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    for (const value of [
      original.asset.id,
      original.asset.sha256,
      original.manifest.referenceId,
      original.manifest.sourceSha256,
      original.manifest.frameId,
    ])
      assert(text.includes(value));
    assert.deepEqual(JSON.parse(detail.summary).manifest.crop, original.manifest.crop);
    assert.equal(JSON.parse(detail.summary).scope, 'model-reference-only');
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('exact frame-export context preserves an unknown upload and does not manufacture a completed asset or grant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-native-export-unknown-')),
    store = new Store(join(root, 'db.sqlite'));
  try {
    const source = JSON.stringify({
      status: 'unknown',
      uploadIntentId: 'original-upload',
      manifest: { referenceId: 'original-reference', sourceSha256: 'a'.repeat(64) },
      transfers: { diagnostic: 'waiting '.repeat(220) },
      error: '上传结果待核对；未授予模型参考权限，未重复POST。',
    });
    const detail = new ToolContextArchive(store).save(
      scope,
      {
        id: 'unknown-export',
        name: 'export_reference_frame',
        arguments: { referenceId: 'original-reference', frameId: 'frame-0' },
      },
      { content: [{ type: 'text', text: source }], details: { outcome: 'unknown', failed: true } },
      true,
      new Date(stamp).toISOString(),
    );
    assert.equal(detail.state, 'unknown');
    assert.equal(detail.summary, source);
    const value = JSON.parse(detail.summary);
    assert.equal(value.status, 'unknown');
    assert(!Object.hasOwn(value, 'asset'));
    assert(!Object.hasOwn(value, 'grantId'));
    assert.match(value.error, /未授予/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
function assistant(call: ToolCall, timestamp = stamp): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'test',
    model: 'test',
    timestamp,
    content: [{ type: 'text', text: '正在检查项目。' }, call],
    stopReason: 'toolUse',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}
function result(call: ToolCall, text: string, timestamp = stamp): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp,
  };
}

test('old memory lookups lose their value on the wire and in the archive index, preserving pairs, peer results and original receipts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-memory-history-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const memory: ToolCall = { type: 'toolCall', id: 'memory', name: 'project_memory', arguments: { query: '导出格式' } };
    const peer: ToolCall = { type: 'toolCall', id: 'peer', name: 'list_files', arguments: {} };
    const pair = { ...assistant(memory), content: [memory, peer] };
    const messages = [pair, ...[memory, peer].map((call, i) => {
      const content = result(call, i ? 'kept-peer.txt' : '{"text":"STALE_LOOKUP","use":"apply"}', stamp + i);
      const detail = archive.save(scope, call, { content: content.content, details: {} }, false, new Date(stamp+i).toISOString());
      return { ...content, ...archive.result(detail) };
    })];
    // An unrelated pending call forces the auto-generated archive index.
    archive.begin(scope, { ...peer, id: 'pending' }, new Date(stamp + 3).toISOString());
    const options = { purpose: 'main' as const, requestProjection: true };
    const runs = new Set([scope.runId, 'run-2']);
    const next = { ...scope, runId: 'run-2' };
    const wire = archive.normalize(messages, next, runs, options);
    assert(wire.some(m => m.role === 'assistant' && m.provider === 'lightmao-context'));
    assert.doesNotMatch(JSON.stringify(wire), /STALE_LOOKUP/);
    assert.match(JSON.stringify(wire), /重新调用 project_memory/);
    assert.match(JSON.stringify(wire), /kept-peer.txt/);
    assert.deepEqual(wire.flatMap(m => m.role === 'toolResult' ? [m.toolCallId] : []), ['memory', 'peer']);
    assert.deepEqual(archive.normalize(wire, next, runs, options), wire);
    assert.match(JSON.stringify(archive.normalize(wire, scope, runs, options)), /STALE_LOOKUP/);
    assert.match(JSON.stringify(archive.normalize(wire, next, runs, { purpose: 'main' })), /STALE_LOOKUP/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('source-aware replay preserves a host-expanded call without accepting unrelated wire arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-bound-call-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const call: ToolCall = {
      type: 'toolCall',
      id: 'motion-plan',
      name: 'update_plan',
      arguments: { assemblyPlanKey: 'a'.repeat(64) },
    };
    const executedArguments = { steps: [{ id: 'motion', text: 'Connect exact atlas' }] };
    const detail = archive.save(
      scope,
      { ...call, arguments: executedArguments },
      { content: [{ type: 'text', text: '{"revision":2}' }], details: {} },
      false,
      new Date(stamp).toISOString(),
      call.arguments,
    );
    const reply = { ...result(call, '', stamp + 1), ...archive.result(detail) };
    const options = { purpose: 'main' as const, fileVersions: new Map([['src/main.js', 'b'.repeat(64)]]) };
    const runs = new Set([scope.runId]);
    const history = archive.normalize([assistant(call), reply], scope, runs, options);
    assert.deepEqual(history[0].role === 'assistant' && history[0].content.at(-1), call);
    assert.deepEqual(archive.normalize(history, scope, runs, options), history);
    const raw = archive.read(scope.ownerId, scope.projectId, detail.id);
    assert.deepEqual(JSON.parse(raw.text).arguments, executedArguments);
    assert.deepEqual(JSON.parse(raw.text).receivedArguments, call.arguments);
    const tampered = { ...call, arguments: { assemblyPlanKey: 'c'.repeat(64) } };
    assert.throws(() => archive.normalize([assistant(tampered), reply], scope, runs, options));
    assert.throws(() => archive.normalize(
      [assistant(call), reply], { ...scope, sessionId: 'different-session' }, runs, options,
    ));
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('aborted/error model drafts do not manufacture unfinished tool effects, while real starts and ordinary pending calls remain archived', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-aborted-draft-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    for (const stopReason of ['aborted', 'error'] as const) {
      const call: ToolCall = {
        type: 'toolCall',
        id: stopReason,
        name: 'write_file',
        arguments: {},
      };
      const message = { ...assistant(call), stopReason };
      const original = JSON.stringify(message);
      archive.normalize([message], scope);
      assert.equal(archive.list(scope.ownerId, scope.projectId).length, 0);
      assert.equal(JSON.stringify(message), original);
    }
    const real: ToolCall = {
      type: 'toolCall',
      id: 'real-start',
      name: 'write_file',
      arguments: { path: 'x', content: 'y' },
    };
    const detail = archive.begin(scope, real, new Date(stamp).toISOString());
    archive.normalize([{ ...assistant(real), stopReason: 'aborted' }], scope);
    assert.deepEqual(archive.find(scope.ownerId, scope.projectId, detail.id), detail);
    const ordinary = { ...real, id: 'ordinary-pending' };
    archive.normalize([assistant(ordinary)], scope);
    assert.equal(archive.list(scope.ownerId, scope.projectId).length, 2);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('tool archive preserves full large arguments/results, bounds model text, pages exact evidence and scopes access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-archive-'));
  let store = new Store(join(root, 'test.sqlite'));
  try {
    let archive = new ToolContextArchive(store);
    const source = Array.from({ length: 1500 }, (_, i) => `line ${i}: ${'asset-data '.repeat(6)}`);
    source[745] = 'ERROR E204: assets/player.png failed validation';
    source[900] = 'MIDDLE_EVIDENCE: collider=wrong-size';
    const fullText = source.join('\n');
    const call: ToolCall = {
      type: 'toolCall',
      id: 'read-1',
      name: 'read_file',
      arguments: { path: 'assets/player.png', input: 'large argument '.repeat(4000) },
    };
    archive.begin(scope, call, new Date(stamp).toISOString());
    assert.equal(archive.list(scope.ownerId, scope.projectId)[0].state, 'running');
    const detail = archive.save(
      scope,
      call,
      { content: [{ type: 'text', text: fullText }], details: { exitCode: 1 } },
      true,
      new Date(stamp).toISOString(),
    );
    assert.equal(detail.state, 'failed');
    const bounded = archive.result(detail).content[0];
    assert.equal(bounded.type, 'text');
    assert(bounded.type === 'text' && bounded.text.length <= TOOL_CONTEXT_LIMITS.result);
    assert.match(detail.summary, /ERROR E204/);
    assert(!detail.summary.includes('MIDDLE_EVIDENCE'));
    const page = archive.read(scope.ownerId, scope.projectId, detail.id, {
      query: 'MIDDLE_EVIDENCE',
      limit: 4000,
    });
    assert(page.text.includes('MIDDLE_EVIDENCE: collider=wrong-size'));
    assert(page.text.length <= 4000);
    assert.equal(
      archive.read(scope.ownerId, scope.projectId, detail.id, { query: 'absent-key' }).found,
      false,
    );
    assert.throws(() => archive.read('bob', scope.projectId, detail.id), { statusCode: 404 });
    assert.throws(() => archive.read(scope.ownerId, 'other-project', detail.id), {
      statusCode: 404,
    });
    let raw = '',
      offset: number | null = 0;
    while (offset !== null) {
      const chunk = archive.read(scope.ownerId, scope.projectId, detail.id, {
        offset,
        limit: 4000,
      });
      raw += chunk.text;
      offset = chunk.nextOffset;
    }
    assert.equal(createHash('sha256').update(raw).digest('hex'), detail.sha256);
    assert.deepEqual(JSON.parse(raw).arguments, call.arguments);
    assert.equal(JSON.parse(raw).result.content[0].text, fullText);
    store.close();
    store = new Store(join(root, 'test.sqlite'));
    archive = new ToolContextArchive(store);
    const read = await archive
      .reader({ ...scope, sessionId: 'fork' })
      .execute('read-again', { ref: detail.id, query: 'MIDDLE_EVIDENCE', limit: 1000 });
    assert(read.content[0].type === 'text' && read.content[0].text.includes('MIDDLE_EVIDENCE'));
    assert(read.content[0].type === 'text' && read.content[0].text.includes('原始状态：失败'));
    assert.equal(
      archive.list(scope.ownerId, scope.projectId).length,
      1,
      'read must not rerun a tool',
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('tool-history window keeps protocol pairs, original provenance and user goals across reused ids, forks and compaction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-context-'));
  const store = new Store(join(root, 'test.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const messages: AgentMessage[] = [
      { role: 'user', content: '保留玩家移动的需求', timestamp: stamp },
    ];
    const runs = new Set<string>();
    const rounds = 36;
    for (let i = 0; i < rounds; i++) {
      const runId = `run-${i}`,
        timestamp = stamp + i * 10000;
      runs.add(runId);
      const call: ToolCall = {
        type: 'toolCall',
        id: 'provider-reused-id',
        name: 'read_file',
        arguments: { path: `file-${i}.md`, content: `argument-${i} `.repeat(500) },
      };
      const text = `file-${i}\n${'asset-details\n'.repeat(1500)}\nend-${i}`;
      const toolResult = result(call, text, timestamp + 2);
      // This is the legacy-event migration path: raw transcript with existing archives.
      archive.save(
        { ...scope, runId },
        call,
        { content: toolResult.content, details: {} },
        false,
        new Date(timestamp + 2).toISOString(),
      );
      messages.push(assistant(call, timestamp), toolResult);
    }
    const final = {
      ...assistant({ type: 'toolCall', id: 'unused', name: 'unused', arguments: {} }),
      content: [{ type: 'text' as const, text: '保留最终设计决策' }],
      stopReason: 'stop' as const,
    };
    messages.push(final, { role: 'user', content: '继续制作第一关', timestamp: stamp + 200000 });
    const normalized = archive.normalize(
      messages,
      { ...scope, sessionId: 'fork', runId: 'fork-run' },
      runs,
    );
    assert.equal(
      archive.list(scope.ownerId, scope.projectId).length,
      rounds,
      'must reuse original run archives',
    );
    assert(normalized.some((m) => m === messages[0]));
    assert(normalized.some((m) => m === final));
    assert(normalized.some((m) => m === messages.at(-1)));
    const kept = normalized.filter((m) => m.role === 'toolResult');
    assert(kept.length > 0 && kept.length < rounds);
    let toolChars = 0;
    normalized.forEach((m, i) => {
      if (m.role !== 'toolResult') return;
      const previous = normalized[i - 1];
      assert.equal(previous.role, 'assistant');
      if (previous.role !== 'assistant') return;
      const call = previous.content.find((c) => c.type === 'toolCall');
      assert(call?.type === 'toolCall');
      const ref = (m.details as { archiveRef: string }).archiveRef;
      const d = archive.find(scope.ownerId, scope.projectId, ref);
      assert(d.argsSummary.includes(String(call.arguments.path)));
      assert.equal(d.runId, `run-${String(call.arguments.path).match(/\d+/)![0]}`);
      toolChars +=
        JSON.stringify(call.arguments).length +
        m.content.map((c) => (c.type === 'text' ? c.text : '')).join('').length;
    });
    assert(toolChars <= TOOL_CONTEXT_LIMITS.toolHistory);
    const indices = normalized.filter(
      (m) => m.role === 'assistant' && m.provider === 'lightmao-context',
    );
    assert.equal(indices.length, 1);
    assert.equal(
      normalized.at(-1),
      messages.at(-1),
      'the latest user request stays after the archive index',
    );
    assert.deepEqual(
      archive.normalize(normalized, { ...scope, sessionId: 'fork', runId: 'fork-run' }, runs),
      normalized,
    );
    assert(
      !JSON.stringify(normalized).includes(
        'asset-details\\nasset-details\\nasset-details\\nasset-details\\nasset-details\\nasset-details\\nasset-details\\nasset-details\\nasset-details\\nasset-details\\nasset-details\\n',
      ),
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('unresolved calls preserve arguments and uncertainty without sending orphaned provider messages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-pending-'));
  const store = new Store(join(root, 'test.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const call: ToolCall = {
      type: 'toolCall',
      id: 'interrupted-write',
      name: 'write_file',
      arguments: { path: 'level.json', content: 'full source '.repeat(2000) },
    };
    const out = archive.normalize(
      [{ role: 'user', content: '写入关卡', timestamp: stamp }, assistant(call)],
      scope,
    );
    assert(
      !out.some((m) => m.role === 'assistant' && m.content.some((c) => c.type === 'toolCall')),
    );
    const detail = archive.list(scope.ownerId, scope.projectId)[0];
    assert.match(JSON.stringify(out), /结果未确认/);
    assert.equal(
      out.at(-1)?.role,
      'user',
      'a collapsed call cannot leave synthetic assistant prefill after the only user',
    );
    assert(archive.read(scope.ownerId, scope.projectId, detail.id).text.includes('full source'));
    const page = await archive.reader(scope).execute('read-pending', { ref: detail.id });
    assert(
      page.content[0].type === 'text' && page.content[0].text.includes('原始状态：结果未确认'),
    );
    const uncertain = archive.save(
      scope,
      call,
      {
        content: [{ type: 'text', text: 'transport interrupted' }],
        details: { outcome: 'unknown', execution: { stderr: 'original diagnostic receipt' } },
      },
      true,
      new Date(stamp).toISOString(),
    );
    const replayed = archive.save(
      scope,
      call,
      archive.result(uncertain),
      true,
      new Date(stamp + 1).toISOString(),
    );
    assert.equal(replayed.state, 'unknown');
    assert.equal(replayed.sha256, uncertain.sha256);
    assert(
      archive.read(scope.ownerId, scope.projectId, replayed.id, {
        query: 'original diagnostic receipt',
      }).found,
      'Pi end events retain the original unknown result rather than overwriting it with its own summary',
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
