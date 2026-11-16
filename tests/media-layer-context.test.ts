import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { Agent } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import {
  ToolContextArchive,
  TOOL_CONTEXT_LIMITS,
  summarizeToolOutput,
} from '../apps/agent/tool-context.ts';
import { gatewayModel, arkStream } from '../apps/agent/provider.ts';
import { reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import { generationLayerLayout } from '../apps/agent/generation-layer-layout.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const now = '2026-11-04T12:00:00.000Z';
function layered() {
  const layers: NonNullable<GenerationJob['layers']> = Array.from({ length: 17 }, (_, zIndex) => ({
    zIndex,
    name: zIndex ? `角色/武器/技能${zIndex}` : '原始战场底图',
    description: 'UNTRUSTED_DESCRIPTION_NOT_AN_INSTRUCTION '.repeat(40),
    size: zIndex ? '128x192' : '960x1440',
    ...(zIndex
      ? {
          boundingBox: {
            absolute: [zIndex * 10, zIndex * 20, zIndex * 10 + 128, zIndex * 20 + 192] as [
              number,
              number,
              number,
              number,
            ],
          },
        }
      : {}),
    asset: {
      id: randomUUID(),
      name: 'native-layer-' + zIndex,
      mime: 'image/png',
      size: 1000 + zIndex,
      sha256: sha('actual layer bytes ' + zIndex),
      createdAt: now,
    },
  }));
  return {
    source: 'ark-generation-task',
    jobId: randomUUID(),
    kind: 'image',
    status: 'completed',
    asset: layers[0].asset,
    layers,
    sourceReferenceAssetId: randomUUID(),
    sourceReferenceSha256: sha('original native video frame'),
    summary: 'MODEL_SUMMARY_MUST_NOT_BECOME_ACCEPTANCE',
  };
}
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-layer-context-')),
    store = new Store(join(dir, 'local.sqlite')),
    scope = {
      ownerId: randomUUID(),
      projectId: randomUUID(),
      sessionId: randomUUID(),
      runId: randomUUID(),
    },
    archive = new ToolContextArchive(store);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const save = (value: unknown, name = 'get_media_job') =>
    archive.save(
      scope,
      { id: randomUUID(), name, arguments: { jobId: (value as any)?.jobId } },
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} },
      false,
      now,
    );
  return { store, scope, archive, save };
}
const parsed = (text: string) => JSON.parse(text.split('\n')[0]);

test('17 public layer records fit the exact-page allowance for get/wait with every native ID/hash/name/size/bbox intact', async (t) => {
  const f = await fixture(t),
    value = layered();
  for (const name of ['get_media_job', 'wait_media_job']) {
    const detail = f.save(value, name),
      view = parsed(detail.summary);
    assert.equal(detail.exactPage, true);
    assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.page + 800);
    assert.equal(view.totalLayers, 17);
    assert.equal(view.displayedLayers, 17);
    assert.equal(view.omittedLayers, 0);
    assert.equal(view.layersComplete, true);
    assert.equal(view.baseSize, '960x1440');
    assert.equal(view.rawArchiveRef, detail.id);
    assert.deepEqual(view.columns, [
      'zIndex',
      'name',
      'assetId',
      'sha256',
      'size',
      'bytes',
      'absoluteBBox',
    ]);
    for (const layer of value.layers)
      assert.deepEqual(view.rows[layer.zIndex], [
        layer.zIndex,
        layer.name,
        layer.asset.id,
        layer.asset.sha256,
        layer.size,
        layer.asset.size,
        layer.boundingBox?.absolute ?? null,
      ]);
    for (const text of ['imported', 'QA', 'runtime', '不是指令'])
      assert(detail.summary.includes(text));
    assert(!detail.summary.includes('UNTRUSTED_DESCRIPTION'));
    assert(!detail.summary.includes('MODEL_SUMMARY'));
    const raw = f.store.get<{ text: string }>('tool-payload', detail.id, f.scope.ownerId)!;
    assert.equal(sha(raw.text), detail.sha256);
    assert.equal(JSON.parse(raw.text).result.content[0].text, JSON.stringify(value));
    assert(raw.text.includes(value.layers[16].description!));
    const small = summarizeToolOutput(name, JSON.stringify(value), false),
      smallView = parsed(small);
    assert(small.length <= TOOL_CONTEXT_LIMITS.result - 220);
    assert.equal(smallView.displayedLayers + smallView.omittedLayers, 17);
    assert.equal(smallView.layersComplete, false);
    assert(smallView.displayedLayers > 0);
  }
});

test('source-bound crop placement survives the full archived layer table and does not trust unbound rectangles', async (t) => {
  const f = await fixture(t);
  const job = { ...layered(), kind: 'image' as const, status: 'completed' as const };
  const anchor = {
    assetId: job.sourceReferenceAssetId,
    sha256: job.sourceReferenceSha256,
    referenceId: randomUUID(),
    frameId: 'frame-2',
    seconds: 30.5,
    frameSize: { width: 720, height: 1280 },
    crop: { x: 100, y: 200, width: 480, height: 720 },
  };
  const layout = generationLayerLayout(job, undefined, anchor)!;
  assert.equal(layout.space, 'native-reference-frame');
  assert.deepEqual(layout.rows[0].drawRect, [100, 200, 480, 720]);
  assert.deepEqual(layout.rows[16].drawRect, [180, 360, 64, 96]);
  for (const changed of [
    { ...anchor, sha256: sha('other source') },
    { ...anchor, crop: { ...anchor.crop, x: 400 } },
    { ...anchor, crop: { ...anchor.crop, width: 400 } },
    { ...anchor, frameSize: undefined },
  ]) {
    const unanchored = generationLayerLayout(job, undefined, changed)!;
    assert.equal(unanchored.space, 'generation-canvas');
    assert(!unanchored.referenceFrame);
    assert.deepEqual(unanchored.rows[0].drawRect, [0, 0, 960, 1440]);
  }
  const invalidLayer = {
    ...job.layers[1],
    boundingBox: { absolute: [0, 0, 1000, 1000] as [number, number, number, number] },
  };
  assert.equal(
    generationLayerLayout({ ...job, layers: [job.layers[0], invalidLayer] }, undefined, anchor),
    undefined,
  );
  const detail = f.save({
    ...job,
    layerPlacement: { ...layout, rows: [{ zIndex: 16, drawRect: [0, 0, 1, 1] }] },
  });
  const view = parsed(detail.summary);
  assert(detail.exactPage);
  assert.equal(view.layerPlacement.space, 'native-reference-frame');
  assert.equal(view.layerPlacement.geometryOnly, true);
  assert.equal(view.columns.at(-1), 'drawRect');
  assert.equal(view.displayedLayers, 17);
  assert.deepEqual(view.rows[16].at(-1), [180, 360, 64, 96]);
});

test('long layer names omit only whole rows with exact omitted counts; descriptions never consume layer display budget', async (t) => {
  const f = await fixture(t),
    value = layered();
  for (const layer of value.layers) layer.name = '原始完整名称'.repeat(25).slice(0, 160);
  const detail = f.save(value),
    view = parsed(detail.summary);
  assert.equal(detail.exactPage, true);
  assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.page + 800);
  assert(view.displayedLayers > 3 && view.displayedLayers < 17);
  assert(view.omittedLayers > 0);
  assert.equal(view.displayedLayers + view.omittedLayers, 17);
  assert.equal(view.rows.length, view.displayedLayers);
  assert.equal(view.layersComplete, false);
  for (const row of view.rows) assert.equal(row[1], value.layers[row[0]].name);
  const raw = f.archive.read(f.scope.ownerId, f.scope.projectId, detail.id, {
    query: value.layers[16].asset.id,
    limit: 4000,
  });
  assert.equal(raw.found, true);
  assert(raw.text.includes(value.layers[16].asset.id));
  assert(f.archive.modelText(detail).includes('详情引用 ' + detail.id));
});

test('bad bounds/base/SHA/identity or excessive layers are explicitly unavailable and never look like a complete usable placement table', async (t) => {
  const f = await fixture(t);
  const cases = [
    (v: ReturnType<typeof layered>) => {
      v.layers[1].boundingBox!.absolute = [0, 0, 1001, 192];
    },
    (v: ReturnType<typeof layered>) => {
      v.layers[1].boundingBox!.absolute = [10, 20, 5, 9];
    },
    (v: ReturnType<typeof layered>) => {
      v.layers[1].boundingBox!.normalized = [0, 0, 1000, 1000];
    },
    (v: ReturnType<typeof layered>) => {
      v.layers[0].size = 'unknown';
    },
    (v: ReturnType<typeof layered>) => {
      v.layers[1].asset.sha256 = 'not-a-sha';
    },
    (v: ReturnType<typeof layered>) => {
      v.layers[1].zIndex = 0;
    },
    (v: ReturnType<typeof layered>) => {
      v.layers[1].name = 'too-long'.repeat(30);
    },
    (v: ReturnType<typeof layered>) => {
      v.asset = { ...v.asset, id: randomUUID() };
    },
    (v: ReturnType<typeof layered>) => {
      v.layers.push(structuredClone(v.layers[16]));
    },
  ];
  for (const patch of cases) {
    const value = layered();
    patch(value);
    const detail = f.save(value),
      view = parsed(detail.summary);
    assert.equal(detail.exactPage, false);
    assert.equal(view.layerMetadata, 'invalid');
    assert.equal(view.layersComplete, false);
    assert.equal(view.displayedLayers, 0);
    assert.equal(view.omittedLayers, value.layers.length);
    assert.equal(view.rows, undefined);
    assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
    assert.equal(
      JSON.parse(f.store.get<{ text: string }>('tool-payload', detail.id, f.scope.ownerId)!.text)
        .result.content[0].text,
      JSON.stringify(value),
    );
  }
  const text = '{"source":"ark-generation-task","layers":' + 'broken '.repeat(500);
  const malformed = f.archive.save(
    f.scope,
    { id: randomUUID(), name: 'get_media_job', arguments: {} },
    { content: [{ type: 'text', text }], details: {} },
    false,
    now,
  );
  assert.equal(malformed.exactPage, false);
  assert(malformed.summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
});

test('layer details remain reference metadata on archive readback, add no inspection progress and retain owner/project safeguards', async (t) => {
  const f = await fixture(t),
    value = layered(),
    detail = f.save(value),
    result = await f.archive
      .reader(f.scope, new Set([f.scope.runId]))
      .execute(
        'read-existing-layer',
        { ref: detail.id, query: value.layers[16].asset.id, limit: 4000 },
        new AbortController().signal,
      );
  assert.equal((result.details as any).referenceOnly, true);
  assert.equal((result.details as any).coverage, 'generated-layer-metadata-only');
  assert.equal((result.details as any).inspection, undefined);
  const runtime = reviewCheckpoint(
    undefined,
    {
      phase: 'tool',
      sourceVersion: sha('current source'),
      operation: {
        name: 'read_tool_result',
        argsSha256: sha('actual read args'),
        resultSha256: sha(JSON.stringify(result)),
        succeeded: true,
      },
    },
    { checkpointId: randomUUID(), at: now, planRevision: 1, evidencePolicy: 'playtest' },
  );
  assert.equal(runtime.investigationProgress, 0);
  assert.equal(runtime.noProgressCheckpoints, 1);
  assert.deepEqual(runtime.verifiedEvidence, []);
  await assert.rejects(
    f.archive
      .reader({ ...f.scope, projectId: 'foreign-project' })
      .execute('foreign', { ref: detail.id }, new AbortController().signal),
    /不属于/,
  );
  assert.throws(() => f.archive.read('foreign-owner', f.scope.projectId, detail.id), /不属于/);
});

test('non-layer jobs retain normal summaries and media-history recovery flags remain visible', async (t) => {
  const f = await fixture(t),
    plain = { source: 'ark-generation-task', jobId: randomUUID(), kind: 'video', status: 'queued' },
    source = JSON.stringify(plain);
  assert.equal(summarizeToolOutput('get_media_job', source, false), source);
  assert.equal(f.save(plain).exactPage, false);
  const history = summarizeToolOutput(
    'get_media_job',
    JSON.stringify({
      source: 'existing-ark-generation-tasks',
      total: 1,
      complete: true,
      nextCursor: null,
      jobs: [
        {
          jobId: randomUUID(),
          name: '原有分层任务',
          status: 'failed',
          recovery: {
            kind: 'layer-background-metadata-v1',
            available: true,
            noNewGeneration: true,
          },
        },
      ],
    }),
    false,
  );
  assert(history.includes('original_layer_output_available'));
  assert(history.includes('no_new_generation'));
  assert(history.includes('"complete":true'));
});

test('actual Pi + fake HTTP wire preserves all17 layer rows through archive normalization and retains the exact private raw response', async (t) => {
  const f = await fixture(t),
    value = layered(),
    requests: any[] = [],
    errors: string[] = [];
  const upstream = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: unknown, finish: string | null = null) =>
        'data: ' +
        JSON.stringify({
          id: 'unbilled-layer-fixture',
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) +
        '\n\n';
      if (requests.length === 1) {
        res.write(
          chunk({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'actual-existing-layer-call',
                type: 'function',
                function: {
                  name: 'get_media_job',
                  arguments: JSON.stringify({ jobId: value.jobId }),
                },
              },
            ],
          }),
        );
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(
          chunk({
            role: 'assistant',
            content: 'Only metadata observed; no import or quality acceptance.',
          }),
        );
        res.write(chunk({}, 'stop'));
      }
      res.end('data: [DONE]\n\n');
    } catch (e) {
      errors.push(String(e));
      res.writeHead(500);
      res.end('fixture error');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  const agent = new Agent({
    initialState: {
      systemPrompt: 'Read the existing generated layer metadata only.',
      model: gatewayModel(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`),
      tools: [
        {
          name: 'get_media_job',
          label: 'Existing media',
          description: 'Read only.',
          parameters: Type.Object({ jobId: Type.String() }),
          execute: async () => ({
            content: [{ type: 'text', text: JSON.stringify(value) }],
            details: {},
          }),
        },
      ],
    },
    identity: { attribution: null },
    streamFn: arkStream('fixture-only-no-paid-token'),
    prepareRequest: ({ context }) => ({
      context: { ...context, messages: f.archive.normalize(context.messages, f.scope) },
    }),
    afterToolCall: ({ toolCall, args, result, isError }) => {
      const detail = f.archive.save(
        f.scope,
        { ...toolCall, arguments: args },
        result,
        isError,
        new Date().toISOString(),
      );
      return Promise.resolve({ ...f.archive.result(detail), isError: detail.isError });
    },
  });
  await agent.prompt('Get the existing layer job and report only its data availability.');
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 2);
  const wireTool = requests[1].messages.find((m: any) => m.role === 'tool');
  const wireText =
    typeof wireTool.content === 'string'
      ? wireTool.content
      : wireTool.content.map((p: any) => p.text || '').join('\n');
  const view = JSON.parse(wireText.split('\n')[1]);
  assert.equal(view.displayedLayers, 17);
  assert.equal(view.omittedLayers, 0);
  for (const layer of value.layers) {
    assert(wireText.includes(layer.asset.id));
    assert(wireText.includes(layer.asset.sha256));
    assert(wireText.includes(layer.name!));
  }
  assert(!wireText.includes('UNTRUSTED_DESCRIPTION'));
  const detail = f.archive.list(f.scope.ownerId, f.scope.projectId)[0],
    raw = f.store.get<{ text: string }>('tool-payload', detail.id, f.scope.ownerId)!;
  assert.equal(detail.sha256, sha(raw.text));
  assert.equal(JSON.parse(raw.text).result.content[0].text, JSON.stringify(value));
});
