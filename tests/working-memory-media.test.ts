import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { Store } from '../packages/shared/store.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import {
  ConversationAttachmentService,
  createConversationAttachmentTools,
} from '../apps/agent/conversation-attachments.ts';
import { directImageReadResult, type DirectImageSource } from '../apps/agent/direct-image-read.ts';
import { mediaObservation } from '../apps/agent/working-memory-media.ts';

const sha = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const reply = (body: unknown, details = {}) => ({
  content: [{ type: 'text', text: JSON.stringify(body) }],
  details,
});

async function attachment(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-memory-attachment-'));
  const store = new Store(join(dataDir, 'local.sqlite'));
  const service = new ConversationAttachmentService({
    dataDir,
    store,
    apiUrl: 'https://agent.invalid',
    executor: {} as IsolatedExecutor,
  });
  t.after(async () => {
    await service.close();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const assetId = randomUUID();
  const [tool] = createConversationAttachmentTools({
    service,
    ownerId: 'test',
    token: 'test',
    projectId: 'project',
    sessionId: 'session',
    runId: 'run',
    assetIds: new Set([assetId]),
    allowed: ['analyze_attachment'],
  });
  return { assetId, tool };
}

test('text attachment reads use actual UTF-16 ranges and source identity without retaining content', async (t) => {
  const { assetId, tool } = await attachment(t);
  let contents = '文本😀private';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const asset = {
      id: assetId,
      mime: 'text/plain',
      name: 'private.txt',
      size: Buffer.byteLength(contents),
      sha256: sha(contents),
    };
    if (url.endsWith('/preview')) return Response.json({ asset });
    assert(url.endsWith('/download'));
    return new Response(contents);
  });
  const inspect = async (offset: number, limit = 4) => {
    const args = { assetId, offset, limit };
    const result = await tool.execute(randomUUID(), args);
    return mediaObservation({ name: tool.name, args, result });
  };
  const first = (await inspect(0))!,
    second = (await inspect(4))!;
  assert.deepEqual(first.range, [0, 4, contents.length]);
  assert.deepEqual(second.range, [4, 8, contents.length]);
  assert.equal(first.key, second.key);
  assert.equal(first.version, second.version);
  assert(!JSON.stringify(second).includes('private'));
  contents += '!';
  assert.notEqual((await inspect(0))?.version, first.version);
  assert.equal(await inspect(100), undefined);
  contents = '文'.repeat(7999) + '😀end';
  assert.deepEqual((await inspect(0, 8000))?.range, [0, 7999, contents.length]);
  assert.equal(await inspect(8000), undefined);
  assert.equal(await inspect(7999, 1), undefined);
  assert.deepEqual((await inspect(7999, 8000))?.range, [7999, contents.length, contents.length]);
});

test('attachment analysis recognizes a saved GET but never an equally complete initial POST', async (t) => {
  const { assetId, tool } = await attachment(t);
  const data = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'orange' } })
    .png()
    .toBuffer();
  const asset = {
    id: assetId,
    mime: 'image/png',
    name: 'private.png',
    size: data.length,
    sha256: sha(data),
  };
  const jobId = randomUUID();
  let posts = 0,
    job: Record<string, unknown> = {};
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/preview')) return Response.json({ asset });
    if (url.endsWith('/download')) return new Response(new Uint8Array(data));
    if (url.endsWith('/perception/' + jobId)) return Response.json(job);
    assert.equal(init.method, 'POST');
    posts++;
    const { frames, projectId, sessionId, runId, purpose, requestId, sourceVersion } = JSON.parse(
      String(init.body),
    );
    job = {
      id: jobId,
      projectId,
      sessionId,
      runId,
      purpose,
      requestId,
      sourceVersion,
      status: 'completed',
      inputSha256: sha('request'),
      outputSha256: sha('answer'),
      result: { summary: 'secret', unknowns: [], observations: [] },
      inputManifest: frames.map((f: { id: string; seconds: number; data: string }) => {
        const sample = Buffer.from(f.data, 'base64');
        return {
          kind: 'image',
          id: f.id,
          seconds: f.seconds,
          bytes: sample.length,
          sha256: sha(sample),
        };
      }),
    };
    return Response.json(job);
  });
  const args = { assetId, question: 'private' };
  const read = async () => ({
    name: tool.name,
    args,
    result: await tool.execute(randomUUID(), args),
  });
  const initial = await read();
  assert.equal(posts, 1);
  assert.equal(mediaObservation(initial), undefined);
  const saved = await read();
  const record = mediaObservation(saved)!;
  assert.equal(record.kind, 'image');
  assert.deepEqual(
    record,
    mediaObservation({ name: 'get_perception_result', args: { jobId }, result: reply(job) }),
  );
  assert.equal(mediaObservation({ ...saved, args: { assetId: randomUUID() } }), undefined);
  assert.doesNotMatch(JSON.stringify(record), /private|secret/);
  job.status = 'queued';
  assert.equal(mediaObservation(await read()), undefined);
  job.status = 'completed';
  job.sourceVersion = sha('different source');
  assert.equal(mediaObservation(await read()), undefined);
  assert.equal(posts, 1);
});

test('direct pixels require the actual bound sample, preserve independent frame identity and reject stale aliases', async () => {
  const bytes = await sharp({ create: { width: 12, height: 12, channels: 3, background: 'teal' } })
    .jpeg()
    .toBuffer();
  const pixelsSha256 = sha(bytes);
  const sample = {
    pipelineVersion: 'attachment-visible-v2' as const,
    sourceSha256: pixelsSha256,
    sampleSha256: pixelsSha256,
    width: 12,
    height: 12,
    mime: 'image/jpeg' as const,
    bytes: bytes.length,
    firstFrameOnly: true,
    decoderSha256: sha('decoder'),
  };
  const id = randomUUID(),
    projectSourceSha256 = sha('project');
  const inputs: [string, Record<string, string>, DirectImageSource][] = [
    [
      'analyze_attachment',
      { assetId: id, view: 'pixels' },
      { kind: 'attachment', assetId: id, assetSha256: pixelsSha256 },
    ],
    [
      'inspect_visual_frame',
      { artifactId: id, frameId: 'frame-1' },
      {
        kind: 'visual-frame',
        artifactId: id,
        frameId: 'frame-1',
        pixelsSha256,
        projectSourceSha256,
      },
    ],
    [
      'inspect_playtest_capture',
      { playtestId: id, captureKind: 'pixels' },
      {
        kind: 'playtest',
        playtestId: id,
        captureId: 'final',
        stageProvenance: 'game-declared-untrusted',
        pixelsSha256,
        projectSourceSha256,
      },
    ],
    [
      'inspect_reference_frame',
      { referenceId: id, frameId: 'frame-1' },
      {
        kind: 'reference-frame',
        referenceId: id,
        frameId: 'frame-1',
        sourceSha256: sha('original'),
        referenceMetadataSha256: sha('metadata'),
        sourceDimensions: { width: 24, height: 24 },
        savedDimensions: { width: 12, height: 12 },
        pixelsSha256,
        pixelsBytes: bytes.length,
        seconds: 0,
        requestedSeconds: null,
        timeEvidence: 'saved-overview-record',
        window: null,
      },
    ],
  ];
  const keys = new Set<string>();
  for (const [name, args, source] of inputs) {
    const result = directImageReadResult(source, sample, bytes);
    const input = { name, args, result };
    const record = mediaObservation(input)!;
    assert.equal(record.kind, 'image');
    assert(!JSON.stringify(record).includes(id));
    keys.add(record.key);
    assert.equal(mediaObservation({ ...input, args: { artifactId: 'latest' } }), undefined);
    assert.equal(
      mediaObservation({ ...input, result: { ...result, content: result.content.slice(0, 1) } }),
      undefined,
    );
    const changed = directImageReadResult(source, { ...sample, decoderSha256: sha('new') }, bytes);
    assert.notEqual(mediaObservation({ ...input, result: changed })?.version, record.version);
    const image = result.content.find((c) => c.type === 'image')!;
    image.data = Buffer.from('broken').toString('base64');
    assert.equal(mediaObservation(input), undefined);
  }
  assert.equal(keys.size, inputs.length);
});

test('only a completed saved perception read is reusable, not submission, reconciliation, or polling', () => {
  const jobId = randomUUID();
  const job = {
    id: jobId,
    purpose: 'vision',
    status: 'completed',
    inputSha256: sha('in'),
    outputSha256: sha('out'),
    result: { summary: 'private assessment', observations: [], unknowns: ['not verified'] },
  };
  const input = { name: 'get_perception_result', args: { jobId }, result: reply(job) };
  const record = mediaObservation(input)!;
  assert.equal(record.kind, 'image');
  assert(!JSON.stringify(record).includes('private'));
  assert.deepEqual(mediaObservation({ ...input, args: { jobId, waitSeconds: 1 } }), record);
  assert.notEqual(
    mediaObservation({ ...input, result: reply({ ...job, outputSha256: sha('new') }) })?.version,
    record.version,
  );
  for (const status of ['queued', 'running', 'unknown', 'failed', 'interrupted'])
    assert.equal(mediaObservation({ ...input, result: reply({ ...job, status }) }), undefined);
  assert.equal(mediaObservation({ ...input, args: { jobId: randomUUID() } }), undefined);
  assert.equal(mediaObservation({ ...input, args: { jobId, revalidate: true } }), undefined);
  assert.equal(
    mediaObservation({ ...input, result: reply({ ...job, result: { summary: 'partial' } }) }),
    undefined,
  );
  for (const name of [
    'analyze_attachment',
    'review_visual_output',
    'capture_visual_output',
    'analyze_reference',
    'evaluate_game_visuals',
  ])
    assert.equal(mediaObservation({ ...input, name }), undefined);
});

test('saved visual reports respect exact query scope and confirmed PNG checks ignore volatile audit time', () => {
  const reviewId = sha('review'),
    review = { reviewId, decision: 'uncertain', summary: 'private' };
  const query = {
    name: 'read_visual_reviews',
    args: { reviewId },
    result: reply({ reviews: [review] }),
  };
  assert(mediaObservation(query));
  assert.equal(mediaObservation({ ...query, args: { reviewId: sha('other') } }), undefined);
  assert.equal(mediaObservation({ ...query, args: { lookupPending: true } }), undefined);
  assert.equal(
    mediaObservation({ ...query, result: reply({ reviews: [review], pending: {} }) }),
    undefined,
  );

  const path = 'private.png',
    sourceSha256 = sha('png');
  const grid = {
    inspected: true,
    source: {
      path,
      sha256: sourceSha256,
      byteVerification: 'sha256-and-size',
      binding: { kind: 'sandbox-project-snapshot' },
    },
    qa: { visibilityPassed: true },
  };
  const details = { sourceSha256, visibilityPassed: true };
  const input = { name: 'inspect_game_asset_pixels', args: { path }, result: reply(grid, details) };
  const record = mediaObservation(input)!;
  assert.equal(record.kind, 'image');
  assert(!JSON.stringify(record).includes(path));
  assert.deepEqual(
    mediaObservation({ ...input, result: reply({ ...grid, inspectedAt: 'later' }, details) }),
    record,
  );
  assert.notEqual(mediaObservation({ ...input, args: { path, columns: 2 } })?.key, record.key);
  assert.equal(mediaObservation({ ...input, args: { path: 'other.png' } }), undefined);
  assert.equal(
    mediaObservation({ ...input, result: reply(grid, { ...details, failed: true }) }),
    undefined,
  );
});
