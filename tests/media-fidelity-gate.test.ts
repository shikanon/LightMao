import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { GenerationJob } from '../packages/shared/types.ts';

async function fixture(
  run: (f: {
    make: (
      overrides: Partial<Parameters<typeof createMediaTools>[0]>,
    ) => ReturnType<typeof createMediaTools>;
    requests: { method: string; url: string }[];
    referenceAssetId: string;
  }) => Promise<void>,
) {
  const projectId = randomUUID(),
    sessionId = randomUUID(),
    runId = randomUUID(),
    referenceAssetId = randomUUID();
  const requests: { method: string; url: string }[] = [];
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method!, url: req.url! });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      res.end('[]');
      return;
    }
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw),
      at = new Date().toISOString();
    const job: GenerationJob = {
      id: randomUUID(),
      projectId,
      sessionId,
      requestId: body.requestId,
      name: body.name,
      kind: body.kind,
      status: 'created',
      model: 'no-paid-provider',
      createdAt: at,
      updatedAt: at,
    };
    res.writeHead(202).end(JSON.stringify(job));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const make = (overrides: Partial<Parameters<typeof createMediaTools>[0]>) =>
    createMediaTools({
      apiUrl: `http://127.0.0.1:${port}`,
      token: 'fixture',
      projectId,
      sessionId,
      runId,
      allowed: ['generate_image', 'generate_video', 'decompose_reference_image'],
      runIds: new Set([runId]),
      requireReferenceAsset: true,
      assetIds: new Set([referenceAssetId]),
      report: () => {},
      root: '/unused',
      executor: {} as IsolatedExecutor,
      ...overrides,
    });
  try {
    await run({ make, requests, referenceAssetId });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
async function invoke(
  tools: ReturnType<typeof createMediaTools>,
  name: string,
  referenceAssetId: string,
  signal = new AbortController().signal,
  args: Record<string, unknown> = {},
) {
  const r = await tools
    .find((t) => t.name === name)!
    .execute(
      'call-' + randomUUID(),
      { name: 'faithful asset', prompt: '保留实际参考造型', referenceAssetId, ...args },
      signal,
    );
  return JSON.parse(
    r.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n'),
  );
}

test('isolated sprite generation rejects an exported original in either locked frame before review or submission', async () =>
  fixture(async (f) => {
    const cleanAnchor = randomUUID(),
      rawTail = randomUUID();
    const tools = f.make({
      videoLastFrame: true,
      assetIds: new Set([f.referenceAssetId, cleanAnchor]),
      authorizeReferenceAsset: (id) => id === f.referenceAssetId || id === rawTail,
      reviewPrompt: async () => assert.fail('invalid sprite anchors must not spend a vision request'),
    });
    const oldCall = await invoke(tools, 'generate_video', f.referenceAssetId, undefined, {
      prompt: '请在纯绿幕（#00FF00）背景上生成该单一角色的一段4秒动作素材',
      lastFrameAssetId: rawTail,
    });
    assert.equal(oldCall.code, 'MEDIA_SPRITE_RAW_FRAME_ANCHOR');
    assert.equal(oldCall.outcome, 'not_submitted');
    assert.deepEqual(oldCall.invalidReferenceAssetIds, [f.referenceAssetId, rawTail]);

    const typedCall = await invoke(tools, 'generate_video', cleanAnchor, undefined, {
      videoPurpose: 'chroma_sprite',
      lastFrameAssetId: rawTail,
    });
    assert.equal(typedCall.code, 'MEDIA_SPRITE_RAW_FRAME_ANCHOR');
    assert.deepEqual(typedCall.invalidReferenceAssetIds, [rawTail]);
    assert.deepEqual(f.requests, []);
  }));

test('scene clips still use original frames and sprite calls with separate anchors still use the normal review gate', async () =>
  fixture(async (f) => {
    const cleanAnchor = randomUUID();
    const reviewed: (string | undefined)[] = [];
    const tools = f.make({
      assetIds: new Set([cleanAnchor]),
      authorizeReferenceAsset: (id) => id === f.referenceAssetId,
      reviewPrompt: async ({ referenceAssetId }) => {
        reviewed.push(referenceAssetId);
        return { decision: 'aligned' };
      },
    });
    const scene = await invoke(tools, 'generate_video', f.referenceAssetId, undefined, {
      prompt: '完整保留原场景、地面和战斗界面',
    });
    const sprite = await invoke(tools, 'generate_video', cleanAnchor, undefined, {
      videoPurpose: 'chroma_sprite',
    });
    assert.equal(scene.status, 'created');
    assert.equal(sprite.status, 'created');
    assert.deepEqual(reviewed, [f.referenceAssetId, cleanAnchor]);
    assert.equal(f.requests.filter((r) => r.method === 'POST').length, 2);
  }));
for (const decision of [
  'revise',
  'uncertain',
  'pending',
  'unknown',
  'unavailable',
  'not_started',
]) {
  test(`fidelity ${decision} returns original review evidence without any generation or budget-list request`, async () =>
    fixture(async (f) => {
      let submits = 0;
      const tools = f.make({
        reviewPrompt: async (input) => {
          assert.equal(input.referenceAssetId, f.referenceAssetId);
          return {
            decision,
            jobId: 'original-review',
            requestId: 'original-request',
            review: {
              deviations: [
                {
                  observed: '原场景木地与冰台',
                  requested: '新建夜景金殿',
                  reason: '未获授权的场景替换',
                },
              ],
            },
          };
        },
        beforeSubmit: async () => {
          submits++;
        },
      });
      const result = await invoke(tools, 'generate_image', f.referenceAssetId);
      assert.equal(result.outcome, 'not_submitted');
      assert.equal(result.code, 'ASSET_PROMPT_REVIEW_REQUIRED');
      assert.equal(result.promptReview.jobId, 'original-review');
      assert.match(result.error, /未获授权/);
      assert.equal(submits, 0);
      assert.deepEqual(f.requests, []);
    }));
}
test('aligned review precedes a fresh permission check and exactly one provider generation submission', async () =>
  fixture(async (f) => {
    const order: string[] = [];
    const tools = f.make({
      reviewPrompt: async () => {
        order.push('review');
        return { decision: 'aligned', grantsAcceptance: false };
      },
      beforeSubmit: async (input) => {
        assert.equal(input.kind, 'video');
        assert.equal(input.referenceAssetId, f.referenceAssetId);
        order.push('authorize');
      },
    });
    const result = await invoke(tools, 'generate_video', f.referenceAssetId);
    assert.equal(result.status, 'created');
    assert.deepEqual(order, ['review', 'authorize']);
    assert.equal(
      f.requests.filter((r) => r.method === 'POST' && r.url === '/api/generations').length,
      1,
    );
  }));
test('permission withdrawal after an aligned judgement prevents all generation calls', async () =>
  fixture(async (f) => {
    const tools = f.make({
      reviewPrompt: async () => ({ decision: 'aligned' }),
      beforeSubmit: async () => {
        throw Error('permission withdrawn');
      },
    });
    const result = await invoke(tools, 'generate_image', f.referenceAssetId);
    assert.equal(result.outcome, 'not_submitted');
    assert.match(result.error, /withdrawn/);
    assert.deepEqual(f.requests, []);
  }));
test('cancellation after review never reserves or submits the image, including reference decomposition', async () =>
  fixture(async (f) => {
    const controller = new AbortController();
    let auth = 0;
    const tools = f.make({
      reviewPrompt: async () => {
        controller.abort();
        return { decision: 'aligned' };
      },
      beforeSubmit: async () => {
        auth++;
      },
    });
    const result = await invoke(
      tools,
      'decompose_reference_image',
      f.referenceAssetId,
      controller.signal,
    );
    assert.equal(result.outcome, 'not_submitted');
    assert.equal(auth, 0);
    assert.deepEqual(f.requests, []);
  }));

test('invalid reference IDs and transparent multi-image requests return distinct corrective preflight evidence', async () =>
  fixture(async (f) => {
    let reviews = 0;
    const missing = randomUUID();
    const tools = f.make({
      imageMultipleReferences: true,
      allowed: ['generate_image', 'list_references'],
      reviewPrompt: async () => {
        reviews++;
        return { decision: 'pending' };
      },
    });
    const tool = tools.find((t) => t.name === 'generate_image')!;
    const args = {
      name: 'faithful asset',
      prompt: '保留真实参考造型',
      referenceAssetId: f.referenceAssetId,
      additionalReferenceAssetIds: [missing],
    };
    const transparent = await tool.execute('transparent-multi', {
      ...args,
      background: 'transparent',
    });
    const read = (value: typeof transparent) =>
      JSON.parse((value.content[0] as { text: string }).text);
    assert.equal(read(transparent).code, 'MEDIA_TRANSPARENT_MULTI_REFERENCE');
    assert.equal(read(transparent).outcome, 'not_submitted');
    assert.deepEqual(f.requests, []);
    const absent = read(await tool.execute('unknown-reference', { ...args, background: 'opaque' }));
    assert.equal(absent.code, 'MEDIA_REFERENCE_NOT_AVAILABLE');
    assert.equal(absent.outcome, 'not_submitted');
    assert.deepEqual(absent.invalidReferenceAssetIds, [missing]);
    assert.deepEqual(absent.read, {
      tool: 'list_references',
      parameters: { view: 'exported_frames' },
    });
    assert.equal(reviews, 0);
    assert.deepEqual(f.requests, [{ method: 'GET', url: '/api/generations' }]);
  }));
