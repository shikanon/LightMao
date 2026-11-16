import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { decodePng, encodePng } from '../packages/shared/rgba-png.ts';
import { prepareVideoAlphaAnchor } from '../packages/shared/video-alpha-anchor.ts';
import {
  perceptionInput,
  type PerceptionJob,
  type ReferenceMedia,
} from '../packages/shared/perception.ts';
import {
  assetPromptReviewVersion,
  assetPromptReviewLegacyVersion,
  type AssetPromptReviewResult,
} from '../packages/shared/generation-prompt-review.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import type { ProjectService } from '../apps/agent/projects.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import {
  GenerationPromptReviewService,
  type GenerationPromptReviewInput,
} from '../apps/agent/generation-prompt-review.ts';
import {
  GENERATION_PROMPT_REVIEW_INBOX,
  observeGenerationPromptReviewInbox,
  readGenerationPromptReviewInbox,
  CHILD_GENERATION_PROMPT_REVIEW_INBOX,
  childGenerationPromptReviewScope,
  observeChildGenerationPromptReviewInbox,
  readChildGenerationPromptReviewInbox,
} from '../apps/agent/generation-prompt-review-inbox.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';
import { GAME_ASSET_FIDELITY_RECEIPT } from '../apps/agent/game-asset-fidelity.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { generationPromptReviewPageContext } from '../apps/agent/generation-prompt-review-context.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { readReferenceForegroundAnchor, type ReferenceDerivedAssetGrant } from '../apps/agent/reference-frame-tools.ts';
import { referenceForeground, referenceForegroundVersion } from '../apps/agent/reference-foreground.ts';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const owner = 'prompt-review-owner',
  token = 'private-bearer-canary-never-archive';
const project = randomUUID(),
  session = randomUUID(),
  run = randomUUID(),
  goalId = randomUUID();
const correctReview = (): AssetPromptReviewResult => ({
  decision: 'aligned',
  preserved: [
    {
      aspect: 'Visible identity',
      observation: 'Same actual reference silhouette.',
      evidenceIds: ['reference-0'],
    },
  ],
  deviations: [],
  uncertainties: [],
  permittedAdaptations: [],
});
type Mode =
  | 'complete'
  | 'lost'
  | 'missing'
  | 'known-not-started'
  | 'opaque-error'
  | 'bad-sha'
  | 'bad-scope'
  | 'bad-evidence'
  | 'pending'
  | 'slow-complete'
  | 'failed';
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-generation-prompt-review-'));
  const store = new Store(join(dir, 'local.sqlite')),
    traces = new TraceService(store);
  const executor = {
    ready: async () => {
      throw Error('small real frames need no decoder or generator');
    },
  } as unknown as IsolatedExecutor;
  const projects = { requireAccess: async () => ({ id: project }) } as unknown as ProjectService;
  const referenceId = randomUUID(),
    frames: Buffer[] = [];
  const folder = join(dir, 'reference-media', hash(owner), referenceId);
  await mkdir(folder, { recursive: true });
  const original = Buffer.from(
    'Original authorized reference video bytes, independently SHA-bound.',
  );
  await writeFile(join(folder, 'original'), original);
  for (let n = 0; n < 5; n++) {
    const pixels = Buffer.alloc(8 * 8 * 4);
    for (let at = 0; at < pixels.length; at += 4) {
      pixels[at] = 10 + n * 25;
      pixels[at + 1] = 60;
      pixels[at + 2] = 140;
      pixels[at + 3] = 255;
    }
    const bytes = encodePng({ width: 8, height: 8, data: pixels });
    frames.push(bytes);
    await writeFile(join(folder, 'frame-' + n + '.jpg'), bytes);
  }
  const reference: ReferenceMedia = {
    id: referenceId,
    projectId: project,
    name: 'Authorized reference',
    mime: 'video/mp4',
    bytes: original.length,
    sha256: hash(original),
    status: 'ready',
    createdAt: new Date().toISOString(),
    width: 8,
    height: 8,
    durationSeconds: 20,
    hasAudio: false,
    frames: frames.map((bytes, n) => ({
      id: 'frame-' + n,
      seconds: n * 5,
      sha256: hash(bytes),
      bytes: bytes.length,
    })),
    audios: [],
  };
  store.put('reference-media', owner, { ...reference, ownerId: owner });
  const goal: AgentGoal = {
    id: goalId,
    sessionId: session,
    projectId: project,
    contractHash: hash('canonical user contract'),
    objective: 'Recreate the selected reference faithfully.',
    userConstraints: [
      { text: 'Retain the original visible identity.', at: new Date().toISOString() },
    ],
    provider: 'demo',
    status: 'active',
    evidencePolicy: 'playtest',
    maxRounds: 12,
    rounds: 2,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  store.put('agent-goal', owner, goal);
  let mode: Mode = 'complete',
    review = correctReview(),
    posts = 0,
    authCalls = 0;
  let permitted = true,
    getPaths: string[] = [],
    anchorGets = 0;
  const imagePosts: Record<string, unknown>[] = [];
  const jobs: { input: ReturnType<typeof perceptionInput.parse>; job: PerceptionJob }[] = [];
  const assetId = randomUUID(),
    tailAssetId = randomUUID(),
    anchor = frames[3];
  const detailAssetIds = [randomUUID(), randomUUID()];
  const anchors = new Map<string, Buffer>([
    [assetId, anchor],
    [tailAssetId, frames[1]],
    [detailAssetIds[0], frames[0]],
    [detailAssetIds[1], frames[4]],
  ]);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://localhost');
      if (req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(403);
        res.end('{}');
        return;
      }
      if (req.method === 'GET') getPaths.push(url.pathname + url.search);
      const imageId = /^\/api\/assets\/([a-f0-9-]+)\/content$/u.exec(url.pathname)?.[1];
      const image = imageId && anchors.get(imageId);
      if (req.method === 'GET' && image) {
        anchorGets++;
        res.setHeader('content-type', 'image/png');
        res.end(image);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/perception') {
        posts++;
        const chunks: Buffer[] = [];
        for await (const part of req) chunks.push(part);
        const input = perceptionInput.parse(JSON.parse(Buffer.concat(chunks).toString()));
        assert.equal(input.purpose, 'vision');
        assert.ok(
          [assetPromptReviewVersion, assetPromptReviewLegacyVersion].includes(
            input.assetPromptReview!.version,
          ),
        );
        // The immutable request intent exists before the actual network POST.
        const sealed = store.list<{ value: { requestId: string } }>(
          'generation-prompt-review-intent',
          owner,
        );
        assert.ok(sealed.some((row) => row.value.requestId === input.requestId));
        if (mode === 'known-not-started') {
          res.writeHead(503);
          res.end(
            JSON.stringify({
              outcome: 'not_started',
              code: 'ASSET_PROMPT_REVIEW_NOT_STARTED',
              requestId: input.requestId,
              secret: token,
            }),
          );
          return;
        }
        if (mode === 'opaque-error') {
          res.writeHead(503);
          res.end(JSON.stringify({ error: 'unconfirmed rejection', token }));
          return;
        }
        const job: PerceptionJob = {
          id: randomUUID(),
          projectId: input.projectId,
          sessionId: input.sessionId,
          runId: input.runId,
          requestId: input.requestId,
          purpose: input.purpose,
          model: 'local-vision-fixture',
          status:
            mode === 'pending' || mode === 'slow-complete'
              ? 'running'
              : mode === 'failed'
                ? 'failed'
                : 'completed',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          sourceVersion: input.sourceVersion,
          referenceVersion: input.referenceVersion,
          inputSha256: digest({ ...input, requestId: undefined }),
          inputManifest: input.frames.map((frame) => ({
            id: frame.id,
            kind: 'image',
            seconds: frame.seconds,
            sha256: hash(Buffer.from(frame.data, 'base64')),
            bytes: Buffer.from(frame.data, 'base64').length,
          })),
          assetPromptReview: {
            version: input.assetPromptReview!.version,
            goalId: input.assetPromptReview!.goalId,
            contractHash: input.assetPromptReview!.contractHash,
            promptSha256: input.assetPromptReview!.promptSha256,
            contextSha256: digest(input.assetPromptReview),
          },
          result: {
            summary: 'Independent source fidelity review only.',
            observations: [
              { evidenceId: 'reference-0', text: 'Observed source pixels.', confidence: 1 },
            ],
            unknowns: [],
            assetPromptReview: structuredClone(review),
          },
          usageId: randomUUID(),
          outputSha256: hash('raw immutable provider output'),
        };
        if (mode === 'bad-sha') job.inputSha256 = hash('foreign bytes');
        if (mode === 'bad-scope') job.sessionId = randomUUID();
        if (mode === 'bad-evidence')
          job.result!.assetPromptReview!.preserved[0].evidenceIds = ['reference-99'];
        jobs.push({ input, job });
        if (mode === 'lost' || mode === 'missing') {
          req.socket.destroy();
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ...job, token }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/perception/by-request') {
        if (mode === 'missing') {
          res.writeHead(404);
          res.end('{}');
          return;
        }
        const matching = jobs.filter(
          ({ job }) =>
            job.projectId === url.searchParams.get('projectId') &&
            job.sessionId === url.searchParams.get('sessionId') &&
            job.runId === url.searchParams.get('runId') &&
            job.requestId === url.searchParams.get('requestId'),
        );
        if (matching.length !== 1) {
          res.writeHead(matching.length ? 409 : 404);
          res.end('{}');
          return;
        }
        res.end(JSON.stringify(matching[0].job));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/perception/')) {
        const record = jobs.find(({ job }) => '/api/perception/' + job.id === url.pathname);
        if (!record) {
          res.writeHead(404);
          res.end('{}');
          return;
        }
        if (
          mode === 'slow-complete' &&
          url.searchParams.has('wait') &&
          getPaths.filter((path) => path === url.pathname + url.search).length === 2
        ) {
          record.job.status = 'completed';
          record.job.updatedAt = new Date().toISOString();
        }
        res.end(JSON.stringify(record.job));
        return;
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/api/generations' &&
        mode === 'slow-complete'
      ) {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        imagePosts.push(body);
        res
          .writeHead(202)
          .end(JSON.stringify({ id: randomUUID(), requestId: body.requestId, status: 'created' }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    } catch {
      res.writeHead(500);
      res.end('{"error":"fixture rejected unexpected input"}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const references = new ReferenceMediaService(
    store,
    dir,
    projects,
    executor,
    apiUrl,
    traces,
    '/usr/bin/true',
  );
  const make = () =>
    new GenerationPromptReviewService({ store, apiUrl, references, executor, trace: traces });
  const input: GenerationPromptReviewInput = {
    ownerId: owner,
    projectId: project,
    sessionId: session,
    goalSessionId: session,
    runId: run,
    goalId,
    contractHash: goal.contractHash!,
    referenceIds: new Set([referenceId]),
    kind: 'image',
    prompt: 'Preserve the same visible source identity.  ',
    token,
    authorize: async () => {
      authCalls++;
      if (!permitted) throw Error('permission denied');
    },
  };
  const service = make();
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await references.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    store,
    apiUrl,
    goal,
    input,
    service,
    make,
    references,
    frames,
    reference,
    folder,
    jobs,
    imagePosts,
    assetId,
    tailAssetId,
    detailAssetIds,
    anchor,
    anchors,
    get posts() {
      return posts;
    },
    get authCalls() {
      return authCalls;
    },
    get getPaths() {
      return getPaths;
    },
    get anchorGets() {
      return anchorGets;
    },
    set mode(value: Mode) {
      mode = value;
    },
    set review(value: AssetPromptReviewResult) {
      review = value;
    },
    set permitted(value: boolean) {
      permitted = value;
    },
  };
}

async function seedLegacy(f: Awaited<ReturnType<typeof fixture>>) {
  const context = {
    version: assetPromptReviewLegacyVersion,
    goalId,
    contractHash: f.goal.contractHash!,
    objective: f.goal.objective,
    userConstraints: f.goal.userConstraints!.map((c) => c.text),
    kind: 'image' as const,
    prompt: f.input.prompt,
    promptSha256: hash(f.input.prompt),
  };
  const refs = [
    {
      referenceId: f.reference.id,
      sourceSha256: f.reference.sha256,
      sourceBytes: f.reference.bytes,
      totalFrames: 5,
      omittedFrames: 2,
      selected: [0, 2, 4].map((n, index) => {
        const original = {
          sha256: hash(f.frames[n]),
          bytes: f.frames[n].length,
          mime: 'image/png' as const,
        };
        return {
          frameId: 'frame-' + n,
          evidenceId: 'reference-' + index,
          seconds: n * 5,
          transport: {
            version: 'perception-image-transport-v1',
            original,
            encoded: { ...original },
            method: 'original',
            alpha: 'unchanged',
          },
        };
      }),
    },
  ];
  const referenceVersion = digest({ version: assetPromptReviewLegacyVersion, refs });
  const identity = digest({
    version: assetPromptReviewLegacyVersion,
    backend: f.apiUrl,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    goalSessionId: session,
    goalId,
    contractHash: f.goal.contractHash,
    contextSha256: digest(context),
    referenceVersion,
    kind: 'image',
    promptSha256: context.promptSha256,
  });
  const id = digest({ identity, attempt: 1 }),
    requestId = 'asset-prompt-review:' + id;
  const body = perceptionInput.parse({
    requestId,
    projectId: project,
    sessionId: session,
    runId: run,
    purpose: 'vision',
    question: 'Original immutable v1 fidelity request.',
    frames: [0, 2, 4].map((n, index) => ({
      id: 'reference-' + index,
      seconds: n * 5,
      mime: 'image/png',
      data: f.frames[n].toString('base64'),
    })),
    audios: [],
    sourceVersion: context.promptSha256,
    referenceVersion,
    traceId: run,
    spanId: requestId,
    assetPromptReview: context,
  });
  const intent = {
    id,
    identity,
    attempt: 1,
    backend: f.apiUrl,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    goalSessionId: session,
    runId: run,
    goalId,
    contractHash: f.goal.contractHash,
    requestId,
    context,
    contextSha256: digest(context),
    referenceVersion,
    inputSha256: digest({ ...body, requestId: undefined }),
    manifest: body.frames.map((frame) => ({
      id: frame.id,
      kind: 'image',
      sha256: hash(Buffer.from(frame.data, 'base64')),
      bytes: Buffer.from(frame.data, 'base64').length,
      seconds: frame.seconds,
    })),
    refs,
    createdAt: new Date().toISOString(),
  };
  const sealed = { id, sha256: digest(intent), value: intent };
  f.store.put('generation-prompt-review-intent', owner, sealed);
  try {
    await fetch(f.apiUrl + '/api/perception', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    /* fixture simulates one lost response */
  }
  return { id, requestId, sealed };
}

test('real reference bytes/Goal constraints reach one perception POST; exact original prompt SHA, transport provenance and terminal cache survive new service', async (t) => {
  const f = await fixture(t),
    result = await f.service.review(f.input);
  assert.equal(result.decision, 'aligned');
  assert.equal(f.posts, 1);
  assert.equal(result.sourceVersion, hash(f.input.prompt));
  assert.equal(result.policyVersion, assetPromptReviewVersion);
  assert.equal(f.jobs[0].input.assetPromptReview!.version, assetPromptReviewVersion);
  assert.equal((f.jobs[0].input.assetPromptReview as { stage?: string }).stage, 'asset_production');
  assert.deepEqual(
    result.refs![0].selected.map((item) => item.frameId),
    ['frame-0', 'frame-2', 'frame-4'],
  );
  assert.equal(result.refs![0].omittedFrames, 2);
  for (const [n, sample] of result.refs![0].selected.entries()) {
    assert.equal(sample.transport.original.sha256, hash(f.frames[n * 2]));
    assert.equal(sample.transport.method, 'original');
    assert.equal(f.jobs[0].job.inputManifest[n].sha256, sample.transport.encoded.sha256);
  }
  assert.deepEqual(f.jobs[0].input.assetPromptReview?.userConstraints, [
    f.goal.userConstraints![0].text,
  ]);
  assert.equal(f.jobs[0].job.inputSha256, result.proof!.inputSha256);
  assert.equal(result.noImageGeneration, true);
  assert.equal(result.grantsAcceptance, false);
  const cached = await f.make().review({ ...f.input, runId: randomUUID() });
  assert.equal(cached.jobId, result.jobId);
  assert.equal(cached.decision, 'aligned');
  assert.equal(f.posts, 1);
  assert.equal(f.getPaths.length, 1);
  assert.match(f.getPaths[0], new RegExp('^/api/perception/' + result.jobId + '$', 'u'));
  const rows = JSON.stringify(f.store.db.prepare('SELECT * FROM records').all());
  assert.ok(!rows.includes(token));
  assert.ok(!rows.includes(f.frames[0].toString('base64')));
  assert.ok(rows.includes(f.input.prompt));
  assert.deepEqual(await f.service.reconcilePending(owner, goalId, token), []);
});

test('same semantic concurrent requests reuse one actual paid request; different prompt/kind does not reuse its assessment', async (t) => {
  const f = await fixture(t);
  const results = await Promise.all([
    f.service.review(f.input),
    f.service.review(f.input),
    f.service.review(f.input),
  ]);
  assert.equal(f.posts, 1);
  assert.equal(new Set(results.map((result) => result.jobId)).size, 1);
  const changed = await f.service.review({ ...f.input, kind: 'video' });
  assert.equal(f.posts, 2);
  assert.notEqual(changed.jobId, results[0].jobId);
  const trimmed = await f.service.review({ ...f.input, prompt: f.input.prompt.trim() });
  assert.equal(f.posts, 3);
  assert.notEqual(trimmed.sourceVersion, results[0].sourceVersion);
});

test('lost submit response is recovered by exact original request beyond the UI list, never a second POST', async (t) => {
  const f = await fixture(t);
  f.mode = 'lost';
  const first = await f.service.review(f.input);
  assert.equal(first.decision, 'unknown');
  assert.equal(f.posts, 1);
  for (let n = 0; n < 95; n++)
    f.jobs.push({
      ...f.jobs[0],
      job: { ...f.jobs[0].job, id: randomUUID(), requestId: 'unrelated-' + n },
    });
  f.mode = 'complete';
  const recovered = await f.make().review({ ...f.input, runId: randomUUID() });
  assert.equal(recovered.decision, 'aligned');
  assert.equal(recovered.jobId, f.jobs[0].job.id);
  assert.equal(f.posts, 1);
  assert.equal(f.getPaths.length, 1);
  assert.match(f.getPaths[0], /^\/api\/perception\/by-request\?/u);
  const query = new URL(f.getPaths[0], 'http://localhost').searchParams;
  assert.equal(query.get('runId'), run);
  assert.equal(query.get('sessionId'), session);
  assert.equal(query.get('projectId'), project);
  assert.equal(query.get('requestId'), first.requestId);
});

test('404/ambiguous/foreign or wrong SHA receipt remains unknown and cannot resubmit or clear pending', async (t) => {
  const f = await fixture(t);
  f.mode = 'missing';
  const first = await f.service.review(f.input);
  const missing = await f.make().review(f.input);
  assert.equal(first.decision, 'unknown');
  assert.equal(missing.decision, 'unknown');
  assert.equal(f.posts, 1);
  assert.equal((await f.service.reconcilePending(owner, goalId, token))[0].status, 'unknown');
  f.mode = 'complete';
  f.jobs.push(structuredClone(f.jobs[0]));
  assert.equal((await f.make().review(f.input)).decision, 'unknown');
  assert.equal(f.posts, 1);
  f.jobs.pop();
  f.jobs[0].job.inputSha256 = hash('wrong bytes');
  assert.equal((await f.make().review(f.input)).decision, 'unknown');
  f.jobs[0].job.inputSha256 = first.proof!.inputSha256;
  f.jobs[0].job.sessionId = randomUUID();
  assert.equal((await f.make().review(f.input)).decision, 'unknown');
  assert.equal(f.posts, 1);
});

test('candidate anchor is a separate authenticated source and never substitutes for the actual reference frames', async (t) => {
  const f = await fixture(t);
  f.review = {
    ...correctReview(),
    decision: 'revise',
    deviations: [
      {
        aspect: 'Anchor silhouette',
        observed: 'Canonical shape is narrow.',
        requested: 'Candidate anchor is wider.',
        reason: 'Actual candidate differs from canonical reference.',
        evidenceIds: ['reference-0', 'input-anchor'],
      },
    ],
  };
  const result = await f.service.review({ ...f.input, referenceAssetId: f.assetId });
  assert.equal(result.decision, 'revise');
  assert.equal(f.anchorGets, 1);
  assert.equal(f.posts, 1);
  assert.equal(result.proof?.anchor?.transport.original.sha256, hash(f.anchor));
  assert.deepEqual(
    f.jobs[0].input.frames.map((frame) => frame.id),
    ['reference-0', 'reference-1', 'reference-2', 'input-anchor'],
  );
  assert.equal(result.review?.deviations[0].evidenceIds[1], 'input-anchor');
  assert.equal(result.proof?.anchor?.canonical, undefined);
});

function referenceAnchorGrant(f: Awaited<ReturnType<typeof fixture>>): ReferenceDerivedAssetGrant {
  const manifest: ReferenceDerivedAssetGrant['manifest'] = {
    version: 'reference-frame-png-v2',
    referenceId: f.reference.id,
    sourceSha256: f.reference.sha256,
    frameId: 'frame-3',
    frameSha256: hash(f.frames[3]),
    seconds: 15,
    sourceFrameDimensions: { width: 8, height: 8 },
    sampleFrameDimensions: { width: 8, height: 8 },
    resolution: 'sample',
    encoding: 'sample-keyframe-jpeg-rgba-png',
    crop: null,
    outputSha256: hash(f.anchor),
    outputBytes: f.anchor.length,
    width: 8,
    height: 8,
    ffmpegSha256: hash('fixture decoder'),
  };
  return {
    id: f.assetId,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    runId: run,
    scope: 'model-reference-only',
    manifest,
    manifestSha256: digest(manifest),
    createdAt: new Date().toISOString(),
  };
}

test('host-attested original-reference anchor supplies missing canonical pixels with exact time and derivation, without adding a fifth image or granting game acceptance', async (t) => {
  const f = await fixture(t),
    grant = referenceAnchorGrant(f);
  f.store.put('reference-derived-asset-grant', owner, grant);
  f.review = {
    ...correctReview(),
    preserved: [{ ...correctReview().preserved[0], evidenceIds: ['reference-anchor'] }],
  };
  const result = await f.service.review({ ...f.input, referenceAssetId: f.assetId });
  assert.equal(result.decision, 'aligned');
  assert.equal(f.posts, 1);
  assert.deepEqual(
    f.jobs[0].input.frames.map((f) => f.id),
    ['reference-0', 'reference-1', 'reference-2', 'reference-anchor'],
  );
  assert.deepEqual(
    result.refs![0].selected.map((f) => f.frameId),
    ['frame-0', 'frame-2', 'frame-4'],
  );
  const canonical = result.proof?.anchor?.canonical;
  assert.deepEqual(canonical?.manifest, grant.manifest);
  assert.equal(canonical?.manifestSha256, digest(grant.manifest));
  const actual = f.jobs[0].input.frames[3];
  assert.equal(actual.seconds, 15);
  assert.equal(hash(Buffer.from(actual.data, 'base64')), grant.manifest.outputSha256);
  assert.deepEqual(result.review?.preserved[0].evidenceIds, ['reference-anchor']);
  assert.equal(result.noImageGeneration, true);
  assert.equal(result.grantsAcceptance, false);
  const cached = await f
    .make()
    .review({ ...f.input, runId: randomUUID(), referenceAssetId: f.assetId });
  assert.equal(cached.jobId, result.jobId);
  assert.equal(f.posts, 1);
  assert.equal(f.store.list('reference-derived-asset-grant', owner).length, 1);
});

test('actual host review metadata reaches a correction page with the same frame times and roles as the authenticated HTTP input', async (t) => {
  const f = await fixture(t);
  f.store.put('reference-derived-asset-grant', owner, referenceAnchorGrant(f));
  f.review = {
    ...correctReview(),
    decision: 'revise',
    deviations: [{
      aspect: 'Other-time effect',
      observed: 'The overview contains another phase.',
      requested: 'Put that phase into the current frame.',
      reason: 'Keep the selected input phase.',
      evidenceIds: ['reference-anchor', 'reference-1'],
    }],
  };
  const result = await f.service.review({ ...f.input, referenceAssetId: f.assetId });
  assert.equal(result.decision, 'revise');
  const text = generationPromptReviewPageContext('decompose_reference_image', {
    code: 'ASSET_PROMPT_REVIEW_REQUIRED', outcome: 'not_submitted', promptReview: result,
  }, 4800);
  assert(text);
  const page = JSON.parse(text.split('\n')[0]);
  assert.equal(page.omittedEvidenceSources, 0);
  assert.equal(page.omittedDeviations, 0);
  for (const actual of f.jobs[0].input.frames) {
    const source = page.evidenceSources.find((entry: { evidenceId: string }) => entry.evidenceId === actual.id);
    assert(source, actual.id);
    assert.equal(source.seconds, actual.seconds);
    assert.equal(source.origin, 'original-reference');
    assert.equal(source.inputRole, actual.id === 'reference-anchor' ? 'generation-input' : 'review-support');
  }
  const selected = page.evidenceSources.find((entry: { evidenceId: string }) => entry.evidenceId === 'reference-anchor');
  assert.equal(selected.assetId, f.assetId);
  assert.equal(selected.frameId, 'frame-3');
  assert.equal(selected.seconds, 15);
  assert.equal(f.posts, 1);
  assert.equal(f.imagePosts.length, 0);
  assert.equal(page.grantsAcceptance, false);
});

test('video review follows an authorized generated anchor to its exact original frame instead of overview endpoints', async (t) => {
  const f = await fixture(t);
  const grant = referenceAnchorGrant(f);
  const manifest = {
    ...grant.manifest, frameId: 'frame-1', frameSha256: hash(f.frames[1]), seconds: 5,
    outputSha256: hash(f.frames[1]), outputBytes: f.frames[1].length,
  };
  f.store.put('reference-derived-asset-grant', owner, {
    ...grant, id: f.tailAssetId, manifest, manifestSha256: digest(manifest),
  });
  const job = {
    id: randomUUID(), projectId: project, kind: 'image' as const, status: 'completed' as const,
    asset: { id: f.assetId, sha256: hash(f.anchor) },
    sourceReferenceAssetId: f.tailAssetId, sourceReferenceSha256: manifest.outputSha256,
  } as import('../packages/shared/types.ts').GenerationJob;
  const input = {
    ...f.input, kind: 'video' as const, referenceAssetId: f.assetId,
    readGeneratedAnchor: (id: string) => id === f.assetId ? job : undefined,
  };
  const review = await f.service.review(input);
  assert.equal(review.decision, 'aligned');
  assert.equal(review.grantsAcceptance, false);
  assert.equal(review.proof?.anchor?.canonical, undefined, 'the generated image remains candidate evidence');
  const [canonical, candidate] = f.jobs[0].input.frames;
  assert.deepEqual(f.jobs[0].input.frames.map((frame) => frame.id), ['reference-0', 'input-anchor']);
  assert.equal(canonical.seconds, 5);
  assert.equal(hash(Buffer.from(canonical.data, 'base64')), manifest.frameSha256);
  assert.equal(hash(Buffer.from(candidate.data, 'base64')), job.asset!.sha256);
  assert.equal(review.refs![0].selected[0].lineage?.generationJobId, job.id);
  job.sourceReferenceSha256 = hash('mismatched original');
  assert.equal((await f.service.review(input)).decision, 'unavailable');
  assert.equal(f.posts, 1);
});

test('video review retains distinct verified native crops of the same original frame', async (t) => {
  const f = await fixture(t);
  const template = referenceAnchorGrant(f);
  const crops = [4, 2].map((size) => {
    const rgba = Uint8Array.from({ length: size * size * 4 }, (_, index) => [35, 60, 140, 255][index % 4]);
    const bytes = encodePng({ width: size, height: size, data: rgba });
    const id = randomUUID();
    const manifest: ReferenceDerivedAssetGrant['manifest'] = {
      ...template.manifest, version: 'reference-frame-png-v2', resolution: 'native',
      encoding: 'native-video-frame-rgba-png', sampleFrameDimensions: { width: 8, height: 8 },
      frameId: 'frame-1', frameSha256: hash(f.frames[1]), seconds: 5,
      crop: { x: 1, y: 2, width: size, height: size }, width: size, height: size,
      outputSha256: hash(bytes), outputBytes: bytes.length,
    };
    f.store.put('reference-derived-asset-grant', owner, {
      ...template, id, manifest, manifestSha256: digest(manifest),
    });
    f.anchors.set(id, bytes);
    return { id, manifest };
  });
  const job = {
    id: randomUUID(), projectId: project, kind: 'image', status: 'completed',
    asset: { id: f.assetId, sha256: hash(f.anchor) },
    sourceReferenceAssetId: crops[0].id, sourceReferenceSha256: crops[0].manifest.outputSha256,
    additionalReferences: [{ assetId: crops[1].id, sha256: crops[1].manifest.outputSha256 }],
  } as import('../packages/shared/types.ts').GenerationJob;
  const input = {
    ...f.input, kind: 'video' as const, referenceAssetId: f.assetId,
    readGeneratedAnchor: () => job,
  };
  const result = await f.service.review(input);
  assert.equal(result.decision, 'aligned');
  assert.deepEqual(f.jobs[0].input.frames.map(({ id, data }) => [id, hash(Buffer.from(data, 'base64'))]), [
    ['reference-0', crops[0].manifest.outputSha256], ['reference-1', crops[1].manifest.outputSha256],
    ['input-anchor', hash(f.anchor)],
  ]);
  assert.equal(result.refs![0].omittedFrames, f.frames.length - 1);
  assert.deepEqual(result.refs![0].selected.map(({ lineage }) => lineage?.nativeCrop),
    crops.map(({ manifest }) => manifest.crop));
  f.anchors.set(crops[1].id, f.frames[0]);
  const stale = await f.service.review(input);
  assert.equal(stale.decision, 'unavailable');
  assert.equal(f.posts, 1);
});

test('a two-frame foreground can condition video while the exact unprocessed crop remains the visual reference', async (t) => {
  const f = await fixture(t);
  const template = referenceAnchorGrant(f);
  const reference = { ...f.reference, frames: f.reference.frames.map((frame, index) =>
    index === 1 ? { ...frame, seconds: 1 } : frame) };
  f.store.put('reference-media', owner, { ...reference, ownerId: owner });
  const crop = { x: 0, y: 0, width: 8, height: 8 };
  const backgroundImage = decodePng(f.frames[0]);
  const subjectImage = decodePng(f.frames[0]);
  for (let y = 2; y < 6; y++)
    for (let x = 2; x < 6; x++)
      subjectImage.data.set([240, 235, 233, 255], (y * 8 + x) * 4);
  const sources = [backgroundImage, subjectImage].map((image, index) => {
    const id = randomUUID(), bytes = encodePng(image), frame = reference.frames[index];
    const manifest = {
      ...template.manifest, version: 'reference-frame-png-v2', resolution: 'native',
      encoding: 'native-video-frame-rgba-png', sampleFrameDimensions: { width: 8, height: 8 },
      frameId: frame.id, frameSha256: frame.sha256, seconds: frame.seconds, crop,
      nativeFrame: {
        requestedSeconds: frame.seconds, observedSeconds: frame.seconds, width: 8, height: 8,
        decodedPngSha256: hash(bytes), sourceVideoSha256: reference.sha256,
      },
      outputSha256: hash(bytes), outputBytes: bytes.length,
    } as const;
    const grant = { ...template, id, manifest, manifestSha256: digest(manifest) };
    f.store.put('reference-derived-asset-grant', owner, grant);
    f.anchors.set(id, bytes);
    return grant;
  });
  const [background, subject] = sources;
  const { image, qa } = referenceForeground(subjectImage, backgroundImage);
  assert.equal(qa.technicalPassed, true);
  const matte = encodePng(image);
  const receipt = ({ id, manifestSha256, manifest }: typeof subject) =>
    ({ assetId: id, manifestSha256, sha256: manifest.outputSha256 });
  const manifest = {
    ...subject.manifest, version: 'reference-foreground-png-v1', encoding: 'native-reference-foreground-rgba-png',
    outputSha256: hash(matte), outputBytes: matte.length,
    foreground: { algorithm: referenceForegroundVersion, subject: receipt(subject), background: receipt(background), qa },
  } as const;
  f.store.put('reference-derived-asset-grant', owner, { ...template, manifest, manifestSha256: digest(manifest) });
  f.anchors.set(f.assetId, matte);
  f.review = { ...correctReview(), candidateChecks: [{
    aspect: 'Visible identity', observed: 'Same subject silhouette isolated on green.', evidenceIds: ['input-anchor'],
  }] };
  f.mode = 'slow-complete';
  const input = { ...f.input, prompt: f.input.prompt.trim(), kind: 'video' as const, referenceAssetId: f.assetId, alphaAnchorCanvas: '1:1' as const };
  const isForeground = (id: string) => !!readReferenceForegroundAnchor(f.store, owner, project, input.referenceIds, id);
  assert.equal(isForeground(f.assetId), true);
  const [tool] = createMediaTools({
    apiUrl: f.apiUrl, token, projectId: project, sessionId: session, runId: run,
    allowed: ['generate_video'], runIds: new Set([run]), videoAlphaAnchors: true,
    requireReferenceAsset: true, assetIds: new Set(), root: f.folder,
    executor: {} as IsolatedExecutor, report: () => {},
    authorizeReferenceAsset: isForeground, authorizeReferenceForeground: isForeground,
    reviewPrompt: async (request) => ({ ...await f.service.review({ ...input, ...request }) }),
  });
  const answer = await tool.execute('foreground', {
    name: 'Isolated attack', prompt: input.prompt, referenceAssetId: f.assetId,
    videoPurpose: 'chroma_sprite', alphaAnchorCanvas: '1:1',
  });
  assert.equal(answer.details?.failed, undefined, JSON.stringify(answer.content));
  const [original, candidate] = f.jobs[0].input.frames;
  assert.deepEqual([original.id, candidate.id], ['reference-0', 'input-anchor']);
  assert.equal(hash(Buffer.from(original.data, 'base64')), subject.manifest.outputSha256);
  const review = await f.service.review(input);
  assert.equal(review.proof?.anchor?.canonical, undefined);
  assert.equal(review.refs![0].selected[0].lineage?.foregroundAnchorId, f.assetId);
  assert.equal(review.proof?.anchor?.alphaCanvas?.sourceSha256, hash(matte));
  assert.equal(f.posts, 1);
  assert.equal(f.imagePosts.length, 1);
  assert.equal((f.imagePosts[0].videoAlphaAnchors as { frames: { sourceSha256: string }[] }).frames[0].sourceSha256, hash(matte));
  f.store.remove('reference-derived-asset-grant', background.id, owner);
  assert.equal((await f.service.review(input)).decision, 'unavailable');
  assert.equal(f.posts, 1);
});

test('a transparent layer conditions the reviewed canvas and binds the same pixels to the video submit', async (t) => {
  const f = await fixture(t);
  const grant = referenceAnchorGrant(f);
  f.store.put('reference-derived-asset-grant', owner, { ...grant, id: f.tailAssetId });
  const rgba = new Uint8Array(320 * 360 * 4);
  rgba.set([220, 70, 10, 255], (40 * 320 + 40) * 4);
  for (let y = 50; y < 300; y++)
    for (let x = 50; x < 200; x++)
      rgba.set([220, 70, 10, 255], (y * 320 + x) * 4);
  const alpha = encodePng({ width: 320, height: 360, data: rgba });
  f.anchors.set(f.assetId, alpha);
  const imageJob = {
    id: randomUUID(), projectId: project, kind: 'image', status: 'completed',
    layers: [{ zIndex: 9, asset: { id: f.assetId, sha256: hash(alpha) } }],
    sourceReferenceAssetId: f.tailAssetId, sourceReferenceSha256: grant.manifest.outputSha256,
  } as import('../packages/shared/types.ts').GenerationJob;
  f.mode = 'slow-complete';
  const [tool] = createMediaTools({
    apiUrl: f.apiUrl, token, projectId: project, sessionId: session, runId: run,
    allowed: ['generate_video'], runIds: new Set([run]), videoAlphaAnchors: true, videoAlphaAnchorPadding: true,
    requireReferenceAsset: true, assetIds: new Set([f.assetId]), root: f.folder,
    executor: {} as IsolatedExecutor, report: () => {},
    reviewPrompt: async (request) => ({ ...(await f.service.review({
      ...f.input, ...request,
      readGeneratedAnchor: (id) => id === f.assetId ? imageJob : undefined,
    })) }),
  });
  const answer = await tool.execute('canvas', {
    name: 'Isolated attack', prompt: 'Animate the reviewed original subject on solid green.',
    referenceAssetId: f.assetId, alphaAnchorCanvas: '16:9', alphaAnchorPaddingPercent: 26,
  });
  assert.equal(answer.details?.failed, undefined);
  const [original, candidate] = f.jobs[0].input.frames;
  assert.deepEqual([original.id, candidate.id], ['reference-0', 'input-anchor']);
  assert.equal(original.seconds, grant.manifest.seconds);
  const sampled = decodePng(Buffer.from(candidate.data, 'base64'));
  assert.deepEqual([sampled.width, sampled.height], [1152, 648]);
  assert.deepEqual([...sampled.data.slice(0, 4)], [0, 255, 0, 255]);
  const prepared = prepareVideoAlphaAnchor(alpha, '16:9', 26);
  const baseline = prepareVideoAlphaAnchor(alpha, '16:9');
  assert(prepared.proof.placement.height < baseline.proof.placement.height);
  assert.equal(hash(sampled.data), prepared.proof.conditioningPixelSha256);
  assert.equal(f.posts, 1);
  assert.equal(f.imagePosts.length, 1);
  assert.deepEqual(f.imagePosts[0].videoAlphaAnchors, {
    version: 'alpha-to-chroma-v1', ratio: '16:9', paddingPercent: 26,
    frames: [{
      assetId: f.assetId, sourceSha256: hash(alpha),
      conditioningPixelSha256: hash(sampled.data), sourceWidth: 320, sourceHeight: 360,
    }],
  });
});

test('paired video review binds both actual anchors and refuses aligned without both citations', async (t) => {
  const f = await fixture(t);
  const input = {
    ...f.input,
    kind: 'video' as const,
    referenceAssetId: f.assetId,
    lastFrameAssetId: f.tailAssetId,
  };
  const incomplete = await f.service.review(input);
  assert.equal(incomplete.decision, 'uncertain');
  assert.equal(incomplete.reason, 'paired_frame_evidence_missing');
  assert.equal(incomplete.proof?.anchor?.assetId, f.assetId);
  assert.equal(incomplete.proof?.tailAnchor?.assetId, f.tailAssetId);
  const evidence = f.jobs[0].job.inputManifest!;
  assert.equal(evidence.find((e) => e.id === 'input-anchor')?.sha256, hash(f.anchor));
  assert.equal(evidence.find((e) => e.id === 'input-tail-anchor')?.sha256, hash(f.frames[1]));
  f.review = {
    ...correctReview(),
    preserved: [
      {
        ...correctReview().preserved[0],
        evidenceIds: ['reference-0', 'input-anchor', 'input-tail-anchor'],
      },
    ],
  };
  const revised = { ...input, prompt: input.prompt + ' Keep the same placement in both frames.' };
  const aligned = await f.service.review(revised);
  assert.equal(aligned.decision, 'aligned');
  const recovered = await f.make().review({ ...revised, runId: randomUUID() });
  assert.equal(recovered.jobId, aligned.jobId);
  assert.equal(f.posts, 2);
});

test('four image references retain every anchor, trace exact bytes and require citations for every view', async (t) => {
  const f = await fixture(t);
  const primary = referenceAnchorGrant(f);
  f.store.put('reference-derived-asset-grant', owner, primary);
  const manifest = {
    ...primary.manifest,
    frameId: 'frame-1',
    frameSha256: hash(f.frames[1]),
    seconds: 5,
    outputSha256: hash(f.frames[1]),
    outputBytes: f.frames[1].length,
  };
  const supplement = { ...primary, id: f.tailAssetId, manifest, manifestSha256: digest(manifest) };
  f.store.put('reference-derived-asset-grant', owner, supplement);
  const extras = [f.tailAssetId, ...f.detailAssetIds];
  const input = { ...f.input, referenceAssetId: f.assetId, additionalReferenceAssetIds: extras };
  const ids = [
    'reference-anchor',
    'reference-extra-anchor-1',
    'input-extra-anchor-2',
    'input-extra-anchor-3',
  ];
  f.review = {
    ...correctReview(),
    preserved: [{ ...correctReview().preserved[0], evidenceIds: ids.slice(0, 3) }],
  };
  const incomplete = await f.service.review(input);
  assert.equal(incomplete.decision, 'uncertain');
  assert.equal(incomplete.reason, 'multi_image_evidence_missing');
  assert.deepEqual(
    f.jobs[0].job.inputManifest?.map((entry) => entry.id),
    ['reference-0', ...ids],
  );
  assert.deepEqual(
    f.jobs[0].job.inputManifest?.slice(1).map((entry) => entry.sha256),
    [f.anchor, f.frames[1], f.frames[0], f.frames[4]].map(hash),
  );
  assert.deepEqual(
    incomplete.proof?.additionalAnchors?.map((entry) => entry.assetId),
    extras,
  );
  assert.deepEqual(incomplete.proof?.additionalAnchors?.[0].canonical?.manifest, manifest);
  f.review = {
    ...correctReview(),
    preserved: [{ ...correctReview().preserved[0], evidenceIds: ids }],
  };
  const revised = { ...input, prompt: input.prompt + ' Compare every view of the same object.' };
  const aligned = await f.service.review(revised);
  assert.equal(aligned.decision, 'aligned');
  const restored = await f.make().review({ ...revised, runId: randomUUID() });
  assert.equal(restored.jobId, aligned.jobId);
  assert.equal(f.posts, 2);
});

test('foreign, unselected, tampered or byte-mismatched reference grants cannot promote an asset or submit a paid review', async (t) => {
  const f = await fixture(t),
    original = referenceAnchorGrant(f);
  const patches: Partial<ReferenceDerivedAssetGrant>[] = [
    { id: randomUUID() },
    { ownerId: 'another-owner' },
    { projectId: randomUUID() },
    { scope: 'game-asset' as never },
    { manifestSha256: hash('corrupt manifest') },
    { manifest: { ...original.manifest, referenceId: randomUUID() } },
    { manifest: { ...original.manifest, sourceSha256: hash('changed original') } },
    { manifest: { ...original.manifest, frameId: 'frame-absent' } },
    { manifest: { ...original.manifest, seconds: 10 } },
    { manifest: { ...original.manifest, frameSha256: hash('changed sampled frame') } },
    { manifest: { ...original.manifest, outputSha256: hash('different downloaded pixels') } },
    { manifest: { ...original.manifest, outputBytes: f.anchor.length + 1 } },
  ];
  for (const patch of patches) {
    const grant = { ...original, ...patch };
    if (patch.manifest) grant.manifestSha256 = digest(grant.manifest);
    // Keep the SQL identity fixed to exercise a malformed stored grant too.
    f.store.put('reference-derived-asset-grant', owner, { ...grant, id: f.assetId });
    if (patch.id)
      f.store.db
        .prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?')
        .run(JSON.stringify(grant), 'reference-derived-asset-grant', f.assetId, owner);
    const result = await f.make().review({ ...f.input, referenceAssetId: f.assetId });
    assert.equal(result.decision, 'unavailable', JSON.stringify(patch));
    assert.match(result.reason!, /prompt_review_anchor_(?:provenance|hash)/u);
    assert.equal(f.posts, 0);
  }
});

test('uncertain with no canonical preservation is a usable unresolved receipt, never an aligned or repeated paid request', async (t) => {
  const f = await fixture(t);
  f.review = {
    ...correctReview(),
    decision: 'uncertain',
    preserved: [],
    uncertainties: ['The selected original frames do not show this object.'],
  };
  const result = await f.service.review(f.input);
  assert.equal(result.decision, 'uncertain');
  assert.deepEqual(result.review?.preserved, []);
  assert.equal(result.grantsAcceptance, false);
  assert.equal((await f.make().review(f.input)).decision, 'uncertain');
  assert.equal(f.posts, 1);
});

test('original source/frame tamper and wrong ref/Goal/actor scope fail before POST, without image generation', async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await f.service.review({ ...f.input, contractHash: hash('old contract') })).decision,
    'unavailable',
  );
  assert.equal(
    (await f.service.review({ ...f.input, ownerId: 'foreign-owner' })).decision,
    'unavailable',
  );
  assert.equal(
    (await f.service.review({ ...f.input, sessionId: randomUUID() })).decision,
    'unavailable',
  );
  f.store.put('reference-media', owner, {
    ...f.reference,
    projectId: randomUUID(),
    ownerId: owner,
  });
  assert.equal((await f.service.review(f.input)).decision, 'unavailable');
  f.store.put('reference-media', owner, { ...f.reference, ownerId: owner });
  await writeFile(join(f.folder, 'frame-0.jpg'), f.frames[1]);
  assert.equal((await f.service.review(f.input)).decision, 'unavailable');
  await writeFile(join(f.folder, 'frame-0.jpg'), f.frames[0]);
  await writeFile(join(f.folder, 'original'), Buffer.from('tampered original'));
  assert.equal((await f.service.review(f.input)).decision, 'unavailable');
  assert.equal(f.posts, 0);
  assert.equal(f.store.list('generation-prompt-review-intent', owner).length, 0);
});

test('permission revocation before submit and paused Goal prevent new requests and cached alignment from granting anything', async (t) => {
  const f = await fixture(t);
  f.permitted = false;
  assert.equal((await f.service.review(f.input)).decision, 'unavailable');
  assert.equal(f.posts, 0);
  f.permitted = true;
  assert.equal((await f.service.review(f.input)).decision, 'aligned');
  f.permitted = false;
  assert.equal((await f.make().review(f.input)).decision, 'unavailable');
  f.permitted = true;
  f.store.put('agent-goal', owner, { ...f.goal, status: 'paused' });
  assert.equal((await f.make().review(f.input)).decision, 'unavailable');
  assert.equal(f.posts, 1);
});

test('only typed matching known-not-started permits the next attempt; plain HTTP503 never permits replay', async (t) => {
  const f = await fixture(t);
  f.mode = 'known-not-started';
  const first = await f.service.review(f.input);
  assert.equal(first.decision, 'not_started');
  assert.equal(f.posts, 1);
  assert.deepEqual(await f.service.reconcilePending(owner, goalId, token), []);
  f.mode = 'complete';
  const second = await f.make().review(f.input);
  assert.equal(second.decision, 'aligned');
  assert.notEqual(second.requestId, first.requestId);
  assert.equal(f.posts, 2);
  assert.equal(f.store.list('generation-prompt-review-intent', owner).length, 2);
  assert.equal(f.store.list('generation-prompt-review-not-started', owner).length, 1);
  f.mode = 'opaque-error';
  const other = { ...f.input, prompt: 'A different exact original prompt.' };
  assert.equal((await f.service.review(other)).decision, 'unknown');
  assert.equal((await f.make().review(other)).decision, 'unknown');
  assert.equal(f.posts, 3);
});

test('in-flight review waits are bounded, and Goal reconciliation reads the same pending receipt without resubmission', async (t) => {
  const f = await fixture(t);
  f.mode = 'pending';
  const result = await f.service.review(f.input);
  assert.equal(result.decision, 'pending');
  assert.equal(f.posts, 1);
  assert.deepEqual(f.getPaths, Array(3).fill('/api/perception/' + result.jobId + '?wait=25'));
  const pending = await f.service.reconcilePending(owner, goalId, token);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].jobId, result.jobId);
  assert.equal(pending[0].status, 'running');
  f.jobs[0].job.status = 'completed';
  assert.deepEqual(await f.make().reconcilePending(owner, goalId, token), []);
  assert.equal((await f.make().review(f.input)).decision, 'aligned');
  assert.equal(f.posts, 1);
});

test('a review settled after the first long poll continues the exact in-flight layer request once', async (t) => {
  const f = await fixture(t);
  f.mode = 'slow-complete';
  const [tool] = createMediaTools({
    apiUrl: f.apiUrl,
    token,
    projectId: project,
    sessionId: session,
    runId: run,
    runIds: new Set([run]),
    allowed: ['decompose_reference_image'],
    requireReferenceAsset: true,
    assetIds: new Set([f.assetId]),
    report: () => {},
    reviewPrompt: async (request) => ({ ...(await f.service.review({ ...f.input, ...request })) }),
    beforeSubmit: async () => {
      await f.input.authorize();
      assert.equal(f.jobs[0].job.status, 'completed');
      assert.deepEqual(f.imagePosts, []);
    },
    root: f.folder,
    executor: {} as IsolatedExecutor,
  });
  const args = {
    prompt: f.input.prompt.trim(),
    name: 'Same original layer request',
    referenceAssetId: f.assetId,
  };
  const reply = await tool.execute('slow-layer-review', args);
  const result = JSON.parse((reply.content[0] as { text: string }).text);
  assert.equal(result.status, 'created', result.error);
  assert.equal(f.posts, 1);
  assert.deepEqual(
    f.getPaths.filter((path) => path.startsWith('/api/perception/')),
    Array(2).fill('/api/perception/' + f.jobs[0].job.id + '?wait=25'),
  );
  assert.deepEqual(f.imagePosts, [
    {
      ...args,
      layerDecomposition: true,
      kind: 'image',
      projectId: project,
      sessionId: session,
      requestId: run + ':slow-layer-review',
    },
  ]);
});

test('failed receipt, completed malformed review or invented canonical evidence never becomes aligned', async (t) => {
  const f = await fixture(t);
  f.mode = 'failed';
  assert.equal((await f.service.review(f.input)).decision, 'unknown');
  assert.deepEqual(await f.service.reconcilePending(owner, goalId, token), []);
  f.mode = 'bad-evidence';
  const bad = await f.service.review({ ...f.input, prompt: 'Second input.' });
  assert.equal(bad.decision, 'unknown');
  assert.equal(bad.reason, 'invalid_review_evidence');
  assert.equal(f.posts, 2);
});

test('same original failed job can be locally revalidated: fresh GET sees completed while the old failed receipt and fee ID stay intact', async (t) => {
  const f = await fixture(t);
  f.mode = 'failed';
  const failed = await f.service.review(f.input);
  assert.equal(failed.decision, 'unknown');
  const original = f.store.get(
    'generation-prompt-review-receipt',
    failed.proof!.receiptRef!,
    owner,
  );
  const originalSha = digest(original),
    usageId = f.jobs[0].job.usageId;
  f.jobs[0].job.status = 'completed';
  f.jobs[0].job.updatedAt = new Date().toISOString();
  f.jobs[0].job.outputSha256 = hash('same paid output now accepted by local protocol revalidation');
  const revalidated = await f.make().review(f.input);
  assert.equal(revalidated.decision, 'aligned');
  assert.equal(revalidated.jobId, failed.jobId);
  assert.equal(f.posts, 1);
  assert.equal(f.jobs[0].job.usageId, usageId);
  assert.equal(
    digest(f.store.get('generation-prompt-review-receipt', failed.proof!.receiptRef!, owner)),
    originalSha,
  );
  assert.notEqual(revalidated.proof!.receiptRef, failed.proof!.receiptRef);
  assert.equal(f.store.list('generation-prompt-review-receipt', owner).length, 2);
  assert.ok(f.getPaths.some((path) => path === '/api/perception/' + failed.jobId));
});

test('even a prior completed alignment is not reused when the authenticated fresh job can no longer be read', async (t) => {
  const f = await fixture(t),
    completed = await f.service.review(f.input);
  f.jobs.splice(0);
  const fresh = await f.make().review(f.input);
  assert.equal(fresh.decision, 'unknown');
  assert.equal(f.posts, 1);
  assert.equal(fresh.jobId, completed.jobId);
});

test('concurrent known-not-started requests share one attempt, and two host instances never submit the same semantic attempt twice', async (t) => {
  const f = await fixture(t);
  f.mode = 'known-not-started';
  const stopped = await Promise.all([
    f.service.review(f.input),
    f.service.review(f.input),
    f.service.review(f.input),
  ]);
  assert.equal(f.posts, 1);
  assert.ok(stopped.every((result) => result.decision === 'not_started'));
  assert.equal(new Set(stopped.map((result) => result.requestId)).size, 1);
  f.mode = 'complete';
  const results = await Promise.all([f.make().review(f.input), f.make().review(f.input)]);
  assert.equal(f.posts, 2);
  assert.ok(results.some((result) => result.decision === 'aligned'));
  assert.equal(f.store.list('generation-prompt-review-intent', owner).length, 2);
});

test('late permission/constraint changes before POST and actual cancellation during preflight do not leave a new charge intent', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const denied = await f.service.review({
    ...f.input,
    authorize: async () => {
      if (++calls === 6) throw Error('permission revoked at final host fence');
    },
  });
  assert.equal(denied.decision, 'unavailable');
  assert.equal(f.posts, 0);
  assert.equal(f.store.list('generation-prompt-review-intent', owner).length, 0);
  calls = 0;
  const changed = await f.service.review({
    ...f.input,
    authorize: async () => {
      if (++calls === 6)
        f.store.put('agent-goal', owner, {
          ...f.goal,
          userConstraints: [
            { text: 'A real newly added user requirement.', at: new Date().toISOString() },
          ],
        });
    },
  });
  assert.equal(changed.decision, 'unavailable');
  assert.equal(f.posts, 0);
  f.store.put('agent-goal', owner, f.goal);
  calls = 0;
  const controller = new AbortController();
  await assert.rejects(
    f.service.review({
      ...f.input,
      signal: controller.signal,
      authorize: async () => {
        if (++calls === 3) controller.abort();
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(f.posts, 0);
  assert.equal(f.store.list('generation-prompt-review-intent', owner).length, 0);
});

test('actor sessions remain Goal/project fenced; an explicitly running resumed host-stop actor is not confused with its immutable past interruption', async (t) => {
  const f = await fixture(t),
    actorId = randomUUID();
  const actor = {
    id: actorId,
    projectId: project,
    sessionId: session,
    status: 'running',
    goalBinding: { goalId, contractHash: f.goal.contractHash },
    cancellation: { origin: 'host', at: new Date().toISOString(), code: 'SERVICE_RESTART' },
    runtimeAttempt: { id: randomUUID(), number: 2, parentRunId: run },
  };
  f.store.put('subagent-task', owner, actor);
  const result = await f.service.review({
    ...f.input,
    sessionId: actorId,
    runId: actor.runtimeAttempt.id,
  });
  assert.equal(result.decision, 'aligned');
  assert.equal(f.jobs[0].job.sessionId, actorId);
  assert.equal(f.jobs[0].job.projectId, project);
  f.store.put('subagent-task', owner, {
    ...actor,
    userStop: { origin: 'user', at: new Date().toISOString() },
  });
  assert.equal((await f.make().review({ ...f.input, sessionId: actorId })).decision, 'unavailable');
  assert.equal(f.posts, 1);
});

test('corrupt immutable intent cannot be repaired into alignment or a new paid attempt', async (t) => {
  const f = await fixture(t),
    original = await f.service.review(f.input);
  const row = f.store.get<{ id: string; sha256: string; value: { context: { prompt: string } } }>(
    'generation-prompt-review-intent',
    original.proof!.intentId,
    owner,
  )!;
  row.value.context.prompt = 'tampered without the sealed checksum';
  f.store.put('generation-prompt-review-intent', owner, row);
  assert.equal((await f.make().review(f.input)).decision, 'unavailable');
  assert.equal(f.posts, 1);
  await assert.rejects(f.service.reconcilePending(owner, goalId, token), {
    code: 'PROMPT_REVIEW_ARCHIVE_INVALID',
  });
});

test('a v2 policy cannot bypass an unresolved v1 request; original readback closes fees without generation permission, then v2 gets one distinct review', async (t) => {
  const f = await fixture(t);
  f.mode = 'missing';
  const legacy = await seedLegacy(f);
  assert.equal(f.posts, 1);
  const blocked = await f.make().review(f.input);
  assert.equal(blocked.decision, 'unknown');
  assert.equal(blocked.policyVersion, assetPromptReviewLegacyVersion);
  assert.equal(blocked.requestId, legacy.requestId);
  assert.equal(f.posts, 1);
  const oldJob = f.jobs[0].job,
    originalJobHash = digest(oldJob),
    originalIntentHash = digest(legacy.sealed);
  f.mode = 'complete';
  f.permitted = false;
  const closed = await f.make().readOriginal({
    ownerId: owner,
    goalId,
    requestId: legacy.requestId,
    jobId: oldJob.id,
    policyVersion: assetPromptReviewLegacyVersion,
    token,
  });
  assert.equal(closed.policyVersion, assetPromptReviewLegacyVersion);
  assert.equal(closed.decision, 'aligned');
  assert.equal(closed.jobId, oldJob.id);
  assert.equal(closed.jobStatus, 'completed');
  assert.equal(f.posts, 1);
  assert.equal((await f.make().review(f.input)).decision, 'unavailable');
  f.permitted = true;
  const upgraded = await f.make().review(f.input);
  assert.equal(upgraded.policyVersion, assetPromptReviewVersion);
  assert.equal(upgraded.decision, 'aligned');
  assert.notEqual(upgraded.requestId, legacy.requestId);
  assert.equal(f.posts, 2);
  assert.equal(
    digest(f.store.get('generation-prompt-review-intent', legacy.id, owner)),
    originalIntentHash,
  );
  assert.equal(digest(f.jobs[0].job), originalJobHash);
  const again = await f.make().review({ ...f.input, runId: randomUUID() });
  assert.equal(again.jobId, upgraded.jobId);
  assert.equal(f.posts, 2);
  await assert.rejects(
    f.service.readOriginal({
      ownerId: owner,
      goalId,
      requestId: legacy.requestId,
      policyVersion: assetPromptReviewVersion,
      token,
    }),
    { code: 'PROMPT_REVIEW_ORIGINAL_UNAVAILABLE' },
  );
  await assert.rejects(
    f.service.readOriginal({
      ownerId: owner,
      goalId,
      requestId: legacy.requestId,
      jobId: randomUUID(),
      token,
    }),
    { code: 'PROMPT_REVIEW_RECEIPT_MISMATCH' },
  );
});

function inboxScope(f: Awaited<ReturnType<typeof fixture>>) {
  const scope = {
    ownerId: owner,
    projectId: project,
    sessionId: session,
    runId: randomUUID(),
    goalId,
    contractHash: f.goal.contractHash!,
  };
  f.store.put('agent-goal', owner, { ...f.goal, currentRunId: scope.runId });
  return scope;
}

function childInboxFixture(f: Awaited<ReturnType<typeof fixture>>, main = inboxScope(f)) {
  const at = new Date().toISOString();
  const task: SubAgentTask = {
    id: randomUUID(), agentId: randomUUID(), parentRunId: main.runId,
    projectId: project, sessionId: session, window: 1,
    runtimeAttempt: { id: randomUUID(), number: 1, parentRunId: main.runId, startedAt: at },
    goalBinding: { goalId, contractHash: main.contractHash },
    sourceBinding: { contractPath: 'docs/game-contract.json',
      contractSha256: hash('fixture game contract'), sourceSha256: hash('fixture initial source') },
    role: { id: 'assets', name: 'Art', kind: 'implementer', writePaths: ['handoffs/assets/'],
      capabilities: ['image', 'perception'] },
    objective: 'Make source-faithful art.', acceptance: 'Deliver candidate provenance; no acceptance grant.',
    writePaths: ['handoffs/assets/'], dependsOn: [], maxTurns: 4,
    turns: 0, status: 'running', summary: '', changes: [], leases: [],
    createdAt: at, updatedAt: at,
  };
  const parentRun: Run = {
    id: main.runId, sessionId: session, projectId: project,
    goalId, mode: 'demo', prompt: f.goal.objective, text: '', status: 'running', startedAt: at,
    referenceIds: [f.reference.id],
  };
  f.store.put('run', owner, parentRun);
  f.store.put('subagent-task', owner, task);
  const scope = childGenerationPromptReviewScope(owner, task, main.runId, new Set(parentRun.referenceIds))!;
  assert(scope);
  return {
    task, parentRun, scope, main,
    observe: () => observeChildGenerationPromptReviewInbox({
      store: f.store, service: f.make(), scope, token,
    }),
  };
}

test('child parent prompt handoff selects Main and current reference before LIMIT despite newer other-child/source reviews', async (t) => {
  const f = await fixture(t);
  const parents = [];
  for (let i = 0; i < 4; i++)
    parents.push(await f.service.review({ ...f.input, prompt: 'Main candidate ' + i }));
  const otherReference = { ...f.reference, id: randomUUID() };
  const folder = join(f.folder, '..', otherReference.id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'original'), await readFile(join(f.folder, 'original')));
  for (let i = 0; i < f.frames.length; i++)
    await writeFile(join(folder, 'frame-' + i + '.jpg'), f.frames[i]);
  f.store.put('reference-media', owner, { ...otherReference, ownerId: owner });
  for (let i = 0; i < 4; i++)
    await f.service.review({ ...f.input, referenceIds: new Set([otherReference.id]),
      prompt: 'Other selected source ' + i });
  const c = childInboxFixture(f);
  const otherChild = { ...c.task, id: randomUUID(), agentId: randomUUID() };
  f.store.put('subagent-task', owner, otherChild);
  for (let i = 0; i < 4; i++)
    await f.service.review({ ...f.input, sessionId: otherChild.id,
      runId: otherChild.runtimeAttempt!.id, prompt: 'Other child ' + i });
  const before = f.getPaths.length;
  const selected = await f.make().recentOriginals(c.main, token, undefined, new Set([f.reference.id]));
  assert.deepEqual(selected.items.map(item => item.result.requestId),
    parents.slice(1).reverse().map(r => r.requestId));
  assert(selected.items.every(item => item.actorSessionId === session));
  assert.equal(selected.moreAvailable, true);
  assert.equal(f.getPaths.length - before, 3);
  const ordinary = await f.make().recentOriginals(c.main, token);
  assert(ordinary.items.every(item => item.actorSessionId === otherChild.id),
    'ordinary Main selection retains its existing recent cross-actor behavior');
  const gets = f.getPaths.length;
  assert.deepEqual((await f.make().recentOriginals(c.main, token, undefined, new Set())).items, []);
  assert.equal(f.getPaths.length, gets);
  const inbox = await c.observe();
  assert(inbox.items.every(item => item.actorSessionId === session));
  assert.equal(inbox.moreAvailable, true);
  assert.equal(f.posts, 12);
});

test('child parent prompt handoff preserves canonical anchor/source roles and Unicode deviations within sealed byte budget', async (t) => {
  const f = await fixture(t);
  f.store.put('reference-derived-asset-grant', owner, referenceAnchorGrant(f));
  f.review = {
    ...correctReview(), decision: 'revise',
    deviations: Array.from({ length: 8 }, (_, i) => ({
      aspect: '冠饰' + i, observed: '原片可见冠饰🟦'.repeat(40),
      requested: '候选改变冠饰🟨'.repeat(40), reason: '按可见像素修正'.repeat(60),
      evidenceIds: ['reference-anchor', 'reference-0'],
    })),
    uncertainties: ['身体被遮挡🟦'.repeat(40)],
  };
  const review = await f.service.review({ ...f.input, referenceAssetId: f.assetId });
  assert.equal(review.decision, 'revise');
  const c = childInboxFixture(f);
  const before = f.getPaths.length, originalHash = digest(f.store.get(
    'generation-prompt-review-intent', review.proof!.intentId, owner,
  ));
  const inbox = await c.observe();
  assert.equal(f.getPaths.length - before, 1);
  assert.equal(inbox.items[0].originalIntentSha256, review.proof!.intentSha256);
  assert.equal(inbox.items[0].originalInputSha256, review.proof!.inputSha256);
  assert.equal(inbox.items[0].originalContextSha256, review.proof!.contextSha256);
  assert.equal(inbox.items[0].originalReceiptRef, review.proof!.receiptRef);
  const sources = inbox.items[0].evidenceSources!;
  const anchor = sources.find(s => s.evidenceId === 'reference-anchor')!;
  assert.equal(anchor.origin, 'original-reference');
  assert.equal(anchor.inputRole, 'generation-input');
  assert.equal(anchor.assetId, f.assetId);
  assert.equal(anchor.seconds, referenceAnchorGrant(f).manifest.seconds);
  assert(sources.some(s => s.inputRole === 'review-support' && s.referenceId === f.reference.id));
  assert(inbox.items[0].deviations.length > 0);
  assert.equal(inbox.items[0].deviations.length + inbox.items[0].omittedDeviations, 8);
  const { receiptRef: _ref, ...value } = inbox;
  assert(Buffer.byteLength(JSON.stringify(value)) <= 5600);
  assert.deepEqual(JSON.parse(JSON.stringify(inbox)), inbox);
  assert(!JSON.stringify(inbox).includes(token));
  const after = f.getPaths.length;
  assert.deepEqual(await c.observe(), inbox);
  assert.equal(f.getPaths.length, after);
  assert.equal(digest(f.store.get('generation-prompt-review-intent', review.proof!.intentId, owner)), originalHash);
  assert.equal(f.posts, 1);
  assert.equal(inbox.grantsAcceptance, false);
  assert.equal(inbox.grantsGeneration, false);
});

test('child parent prompt handoff suppresses an actual Main replay handle and survives only its exact completed Main window', async (t) => {
  const f = await fixture(t);
  f.mode = 'pending';
  const pending = await f.service.review({ ...f.input, prompt: f.input.prompt.trim() });
  const c = childInboxFixture(f);
  const archive = new ToolContextArchive(f.store);
  archive.save({ ...c.main, runId: f.input.runId }, {
    id: 'parent-call-before-delegation', name: 'generate_image',
    arguments: { prompt: f.input.prompt, name: 'Parent candidate', size: '2K' },
  }, {
    content: [{ type: 'text', text: JSON.stringify({
      code: 'ASSET_PROMPT_REVIEW_REQUIRED', outcome: 'not_submitted', promptReview: pending,
    }) }], details: { failed: true },
  }, true, new Date().toISOString());
  f.jobs[0].job.status = 'completed';
  const mainInbox = await observeGenerationPromptReviewInbox({
    store: f.store, service: f.make(), scope: c.main, token,
  });
  assert(mainInbox.items[0].originalMediaCall);
  const inbox = await c.observe();
  assert.equal(inbox.items[0].originalMediaCall, undefined);
  assert.equal(inbox.items[0].decision, 'aligned');
  const gets = f.getPaths.length;
  f.store.put('run', owner, { ...c.parentRun, status: 'completed' });
  f.store.put('agent-goal', owner, { ...f.goal, status: 'reviewing', lastRunId: c.main.runId });
  assert.deepEqual(await c.observe(), inbox);
  assert.equal(f.getPaths.length, gets);
  const newAttempt = { ...c.task, runtimeAttempt: { ...c.task.runtimeAttempt!, id: randomUUID() } };
  f.store.put('subagent-task', owner, newAttempt);
  const newScope = childGenerationPromptReviewScope(owner, newAttempt, c.main.runId,
    new Set([f.reference.id]))!;
  await assert.rejects(observeChildGenerationPromptReviewInbox({
    store: f.store, service: f.make(), scope: newScope, token,
  }), /CHILD_PROMPT_REVIEW_SCOPE_CHANGED/);
  assert.equal(f.getPaths.length, gets, 'finished Main allows cached feedback only');
  assert.equal(f.posts, 1);
});

test('child parent prompt handoff keeps changed reference and unresolved original receipts historical without resubmission', async (t) => {
  const f = await fixture(t);
  await f.service.review(f.input);
  const c = childInboxFixture(f);
  f.store.put('reference-media', owner, { ...f.reference, ownerId: owner, sha256: hash('changed pixels') });
  const changed = await c.observe();
  assert.equal(changed.items[0].referenceRelation, 'changed_or_unavailable');
  assert.equal(changed.items[0].originalMediaCall, undefined);
  f.store.put('reference-media', owner, { ...f.reference, ownerId: owner });
  f.jobs[0].job.inputSha256 = hash('forged original receipt');
  const nextTask = { ...c.task, runtimeAttempt: { ...c.task.runtimeAttempt!, id: randomUUID(), number: 2 } };
  f.store.put('subagent-task', owner, nextTask);
  const nextScope = childGenerationPromptReviewScope(owner, nextTask, c.main.runId,
    new Set([f.reference.id]))!;
  assert.throws(() => readChildGenerationPromptReviewInbox(f.store, c.scope),
    /CHILD_PROMPT_REVIEW_SCOPE_CHANGED/);
  const unknown = await observeChildGenerationPromptReviewInbox({
    store: f.store, service: f.make(), scope: nextScope, token,
  });
  assert.equal(unknown.items[0].decision, 'unknown');
  assert.deepEqual(unknown.items[0].deviations, []);
  assert.equal(unknown.items[0].originalMediaCall, undefined);
  assert.equal(unknown.grantsAcceptance, false);
  assert.equal(f.posts, 1);
});

test('child parent prompt handoff rejects changed live task/attempt/Goal/selection/owner before GET and rejects tampered receipts', async (t) => {
  const f = await fixture(t);
  await f.service.review(f.input);
  const c = childInboxFixture(f);
  const inbox = await c.observe(), gets = f.getPaths.length;
  for (const patch of [
    { status: 'cancelled' as const },
    { acceptance: 'Different immutable task' },
    { runtimeAttempt: { ...c.task.runtimeAttempt!, id: randomUUID() } },
    { activeParentRunId: randomUUID() },
    { userStop: { origin: 'user' as const, at: new Date().toISOString() } },
  ]) {
    f.store.put('subagent-task', owner, { ...c.task, ...patch });
    await assert.rejects(c.observe(), /CHILD_PROMPT_REVIEW_SCOPE_CHANGED/);
    assert.equal(f.getPaths.length, gets);
  }
  f.store.put('subagent-task', owner, c.task);
  for (const patch of [
    { currentRunId: randomUUID() }, { contractHash: hash('foreign Goal contract') },
    { status: 'paused' as const }, { projectId: randomUUID() },
  ]) {
    f.store.put('agent-goal', owner, { ...f.goal, currentRunId: c.main.runId, ...patch });
    await assert.rejects(c.observe(), /CHILD_PROMPT_REVIEW_SCOPE_CHANGED/);
  }
  f.store.put('agent-goal', owner, { ...f.goal, currentRunId: c.main.runId });
  f.store.put('run', owner, { ...c.parentRun, referenceIds: [randomUUID()] });
  await assert.rejects(c.observe(), /CHILD_PROMPT_REVIEW_SCOPE_CHANGED/);
  f.store.put('run', owner, c.parentRun);
  await assert.rejects(observeChildGenerationPromptReviewInbox({
    store: f.store, service: f.make(), scope: { ...c.scope, ownerId: 'foreign-owner' }, token,
  }), /CHILD_PROMPT_REVIEW_SCOPE_CHANGED/);
  const saved = f.store.get<any>(CHILD_GENERATION_PROMPT_REVIEW_INBOX, inbox.receiptRef, owner)!;
  saved.value.items[0].originalMediaCall = { tool: 'generate_image' };
  saved.sha256 = digest(saved.value);
  f.store.put(CHILD_GENERATION_PROMPT_REVIEW_INBOX, owner, saved);
  assert.throws(() => readChildGenerationPromptReviewInbox(f.store, c.scope),
    /CHILD_PROMPT_REVIEW_INBOX_INVALID/);
  assert.equal(f.getPaths.length, gets);
  assert.equal(f.posts, 1);
});

test('the generation inbox keeps original candidate reviews separate from existing-output audits', async (t) => {
  const f = await fixture(t);
  const original = await f.service.review(f.input);
  const audit = await f.service.review({ ...f.input, prompt: `${f.input.prompt} scoped audit` });
  assert(original.requestId && audit.requestId && original.requestId !== audit.requestId);
  const savedAudit = { id: randomUUID(), value: { result: audit } };
  f.store.put(GAME_ASSET_FIDELITY_RECEIPT, owner, savedAudit);
  f.store.put(GAME_ASSET_FIDELITY_RECEIPT, 'another-owner', {
    id: randomUUID(),
    value: { result: original },
  });
  const scope = inboxScope(f);
  const before = f.getPaths.length;
  const inbox = await observeGenerationPromptReviewInbox({ store: f.store, service: f.service, scope, token });
  assert.deepEqual(inbox.items.map((item) => item.requestId), [original.requestId]);
  assert.equal(f.getPaths.length - before, 1);
  assert.deepEqual(f.store.get(GAME_ASSET_FIDELITY_RECEIPT, savedAudit.id, owner), savedAudit);
  assert.equal(f.posts, 2);
});

test('an asynchronously finished prompt review reaches the next Main and its handoff by exact GET, without another submission', async (t) => {
  const f = await fixture(t);
  f.mode = 'pending';
  const pending = await f.service.review(f.input);
  assert.equal(pending.decision, 'pending');
  const intentBefore = JSON.stringify(
    f.store.get('generation-prompt-review-intent', pending.proof!.intentId, owner),
  );
  const job = f.jobs[0].job;
  job.status = 'completed';
  job.result!.assetPromptReview = {
    ...correctReview(),
    decision: 'revise',
    deviations: [
      {
        aspect: 'crown',
        observed: 'blue and gold curved horns',
        requested: 'high pointed crown',
        reason: 'identity differs from original pixels',
        evidenceIds: ['reference-0'],
      },
    ],
  };
  assert.deepEqual(await f.make().reconcilePending(owner, goalId, token), []);
  const scope = inboxScope(f),
    beforeGets = f.getPaths.length;
  const inbox = await observeGenerationPromptReviewInbox({
    store: f.store,
    service: f.make(),
    scope,
    token,
  });
  assert.equal(f.posts, 1);
  assert.deepEqual(f.getPaths.slice(beforeGets), ['/api/perception/' + job.id]);
  assert.equal(inbox.items[0].decision, 'revise');
  assert.equal(inbox.items[0].jobId, job.id);
  assert.equal(inbox.items[0].reviewInputVersion, hash(f.input.prompt));
  assert.equal(inbox.items[0].referenceRelation, 'matches_current_reference');
  assert.equal(inbox.items[0].deviations[0].observed, 'blue and gold curved horns');
  assert.equal(inbox.gameSourceRelation, 'not_applicable');
  assert.equal(inbox.grantsGeneration, false);
  assert.equal(inbox.grantsAcceptance, false);
  assert(!JSON.stringify(inbox).includes(token));
  const afterGets = f.getPaths.length;
  assert.deepEqual(
    await observeGenerationPromptReviewInbox({ store: f.store, service: f.make(), scope, token }),
    inbox,
  );
  assert.equal(
    f.getPaths.length,
    afterGets,
    'the same run reports the original sealed observation',
  );
  const messages = mainProgressContext(f.store, scope, { ...f.goal, currentRunId: scope.runId });
  const report = JSON.parse((messages[1] as any).content);
  assert.equal(report.receipt.generationPromptReviewInbox.items[0].decision, 'revise');
  assert.equal(report.currentVisualState.currentAssessments.length, 0);
  assert.equal(
    JSON.stringify(f.store.get('generation-prompt-review-intent', pending.proof!.intentId, owner)),
    intentBefore,
  );
  assert.equal(f.posts, 1);
});

test('a completed aligned review links to the same session call that never submitted generation', async (t) => {
  const f = await fixture(t);
  f.mode = 'pending';
  const pending = await f.service.review({ ...f.input, prompt: f.input.prompt.trim() });
  assert.equal(pending.decision, 'pending');
  const scope = inboxScope(f);
  const archive = new ToolContextArchive(f.store);
  const originalScope = { ...scope, runId: f.input.runId };
  const call = {
    id: 'original-material-call',
    name: 'generate_image',
    arguments: {
      prompt: f.input.prompt,
      referenceAssetId: f.input.referenceAssetId,
      name: '阵容',
      size: '2K',
    },
  };
  const blocked = {
    code: 'ASSET_PROMPT_REVIEW_REQUIRED',
    outcome: 'not_submitted',
    promptReview: { ...pending, noImageGeneration: true, grantsAcceptance: false },
  };
  const detail = archive.save(
    originalScope,
    call,
    {
      content: [{ type: 'text', text: JSON.stringify(blocked) }],
      details: { failed: true },
    },
    true,
    new Date().toISOString(),
  );
  const job = f.jobs[0].job;
  job.status = 'completed';
  job.result!.assetPromptReview = correctReview();
  const inbox = await observeGenerationPromptReviewInbox({
    store: f.store,
    service: f.make(),
    scope,
    token,
  });
  assert.equal(inbox.items[0].jobId, job.id);
  assert.equal(inbox.items[0].decision, 'aligned');
  assert.deepEqual(inbox.items[0].originalMediaCall, {
    tool: call.name,
    outcome: 'not_submitted',
    read: {
      tool: 'read_tool_result',
      parameters: { ref: detail.id, view: 'archive', offset: 0, limit: 4000 },
    },
  });
  const read = archive.read(owner, project, detail.id, { view: 'archive', limit: 4000 });
  assert.equal(read.detail.runId, originalScope.runId);
  assert.match(read.text, /"arguments"[\s\S]*"size": "2K"/u);
  assert.equal(inbox.grantsGeneration, false);
  assert.equal(f.posts, 1);

  const payload = f.store.get<{ id: string; text: string }>('tool-payload', detail.id, owner)!;
  f.store.put('tool-payload', owner, { ...payload, text: payload.text + ' ' });
  const next = await observeGenerationPromptReviewInbox({
    store: f.store,
    service: f.make(),
    scope: inboxScope(f),
    token,
  });
  assert.equal(next.items[0].decision, 'aligned');
  assert.equal(next.items[0].originalMediaCall, undefined);
  assert.equal(f.posts, 1);
});

test('a forged terminal job cannot promote a previously cached aligned decision; changed reference bytes remain historical', async (t) => {
  const f = await fixture(t);
  await f.service.review(f.input);
  const scope = inboxScope(f),
    job = f.jobs[0].job,
    inputSha = job.inputSha256;
  job.inputSha256 = hash('different original input');
  const bad = await observeGenerationPromptReviewInbox({
    store: f.store,
    service: f.make(),
    scope,
    token,
  });
  assert.equal(bad.items[0].decision, 'unknown');
  assert.equal(bad.items[0].deviations.length, 0);
  job.inputSha256 = inputSha;
  f.store.put('reference-media', owner, {
    ...f.reference,
    ownerId: owner,
    sha256: hash('replaced reference'),
  });
  const next = await observeGenerationPromptReviewInbox({
    store: f.store,
    service: f.make(),
    scope: inboxScope(f),
    token,
  });
  assert.equal(next.items[0].decision, 'aligned');
  assert.equal(next.items[0].referenceRelation, 'changed_or_unavailable');
  assert.equal(next.grantsGeneration, false);
  assert.equal(f.posts, 1);
});

test('Main review inbox excludes other contracts and owners and rejects a superseded current run before GET', async (t) => {
  const f = await fixture(t);
  await f.service.review(f.input);
  const scope = inboxScope(f),
    before = f.getPaths.length;
  await assert.rejects(
    f.make().recentOriginals({ ...scope, runId: randomUUID() }, token),
    /PROMPT_REVIEW_GOAL_CHANGED/,
  );
  await assert.rejects(
    f.make().recentOriginals({ ...scope, ownerId: 'other-owner' }, token),
    /PROMPT_REVIEW_GOAL_CHANGED/,
  );
  assert.equal(f.getPaths.length, before);
  const contractHash = hash('a later authorized objective');
  f.store.put('agent-goal', owner, { ...f.goal, currentRunId: scope.runId, contractHash });
  const inbox = await observeGenerationPromptReviewInbox({
    store: f.store,
    service: f.make(),
    scope: { ...scope, contractHash },
    token,
  });
  assert.deepEqual(inbox.items, []);
  assert.equal(f.getPaths.length, before);
  assert.equal(f.posts, 1);
});

test('large review histories have bounded complete JSON and tampered inbox receipts cannot enter Main progress', async (t) => {
  const f = await fixture(t);
  f.review = {
    ...correctReview(),
    decision: 'revise',
    deviations: Array.from({ length: 8 }, (_, i) => ({
      aspect: 'identity-' + i,
      observed: '原参考所见'.repeat(100),
      requested: '候选改变'.repeat(100),
      reason: '存在可见差异'.repeat(100),
      evidenceIds: ['reference-0'],
    })),
    uncertainties: ['动作遮挡'.repeat(100)],
  };
  for (let i = 0; i < 4; i++)
    await f.service.review({ ...f.input, prompt: '保持原角色冠饰与卡牌'.repeat(20) + i });
  const scope = inboxScope(f),
    before = f.getPaths.length;
  const inbox = await observeGenerationPromptReviewInbox({
    store: f.store,
    service: f.make(),
    scope,
    token,
  });
  assert.equal(f.getPaths.length - before, 3);
  assert.equal(inbox.moreAvailable, true);
  assert.equal(inbox.items.length + inbox.omittedItems, 3);
  assert(Buffer.byteLength(JSON.stringify(inbox)) < 6000);
  assert(inbox.items.some((item) => item.omittedDeviations > 0));
  assert(
    inbox.items[0].deviations.length > 0,
    'latest actionable feedback precedes older candidate IDs',
  );
  for (const item of inbox.items) assert.equal(item.deviations.length + item.omittedDeviations, 8);
  const saved = f.store.get<any>(GENERATION_PROMPT_REVIEW_INBOX, inbox.receiptRef, owner)!;
  saved.value.items[0].decision = 'aligned';
  f.store.put(GENERATION_PROMPT_REVIEW_INBOX, owner, saved);
  assert.throws(
    () => readGenerationPromptReviewInbox(f.store, scope),
    /PROMPT_REVIEW_INBOX_INVALID/,
  );
  const messages = mainProgressContext(f.store, scope, { ...f.goal, currentRunId: scope.runId });
  const report = JSON.parse((messages[1] as any).content);
  assert.equal(report.receipt.generationPromptReviewInbox, undefined);
  assert.equal(report.receipt.generationPromptReviewInboxUnavailable, true);
  assert.equal(f.posts, 4);
});
