import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, access, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import { encodePng, decodePng } from '../packages/shared/rgba-png.ts';
import { Store } from '../packages/shared/store.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { fitPerceptionImage, PERCEPTION_IMAGE_MAX_BYTES } from '../apps/agent/perception-image.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import type { ProjectService } from '../apps/agent/projects.ts';
import type { PlaytestService } from '../apps/agent/playtests.ts';

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const binary = await detectFfmpeg();
const realOptions = { skip: process.platform !== 'darwin' || !binary, timeout: 60000 };
function noisyPng(width = 540, height = 960, alpha = false) {
  const data = new Uint8Array(width * height * 4);
  let seed = 0x5a17c039;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        data[at + c] = seed & 255;
      }
      data[at + 3] = alpha
        ? x < 12 || y < 12 || x >= width - 12 || y >= height - 12
          ? 0
          : x > width / 3 && x < (width * 2) / 3 && y > height / 3 && y < (height * 2) / 3
            ? 255
            : (x + y) % 3
              ? 255
              : 128
        : 255;
    }
  return encodePng({ width, height, data });
}
async function fixture(
  t: TestContext,
  fn: (context: {
    root: string;
    executor: IsolatedExecutor;
    scratch: Set<string>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-perception-fit-test-')),
    executor = new IsolatedExecutor(join(root, 'runtime')),
    scratch = new Set<string>();
  try {
    const ready = await executor.ready();
    assert(ready.available, ready.error);
    const spawn = executor.spawn.bind(executor);
    t.mock.method(executor, 'spawn', async (...args: Parameters<IsolatedExecutor['spawn']>) => {
      if (args[2].root.includes('lightmao-perception-image-')) {
        scratch.add(args[2].root);
        assert.equal((await stat(args[2].root)).mode & 0o777, 0o700);
        assert.equal((await stat(join(args[2].root, 'input'))).mode & 0o077, 0);
      }
      return spawn(...args);
    });
    await fn({ root, executor, scratch });
    for (const path of scratch) await assert.rejects(access(path), /ENOENT/);
  } finally {
    await executor.close();
    await rm(root, { recursive: true, force: true });
  }
}
function independentlyDecode(bytes: Buffer) {
  return decodePng(
    execFileSync(
      binary!.path,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-vf',
        'format=rgba',
        '-threads',
        '1',
        '-f',
        'image2pipe',
        '-c:v',
        'png',
        'pipe:1',
      ],
      { input: bytes, maxBuffer: 32 * 1024 * 1024 },
    ),
  );
}

test('small real PNG bytes are untouched, invalid MIME/magic and pre-cancelled work are rejected without a decoder', async () => {
  const bytes = encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(127) });
  const executor = {} as IsolatedExecutor;
  const result = await fitPerceptionImage({ bytes, mime: 'image/png', executor });
  assert.equal(result.bytes, bytes);
  assert.equal(result.provenance.method, 'original');
  assert.equal(result.provenance.original.sha256, result.provenance.encoded.sha256);
  await assert.rejects(fitPerceptionImage({ bytes, mime: 'image/jpeg', executor }), /魔数/);
  await assert.rejects(
    fitPerceptionImage({ bytes: Buffer.from('not an image'), mime: 'image/png', executor }),
    /魔数/,
  );
  const controller = new AbortController();
  controller.abort(Error('pre-cancelled'));
  await assert.rejects(
    fitPerceptionImage({ bytes, mime: 'image/png', executor, signal: controller.signal }),
    /pre-cancelled/,
  );
});

test(
  'large opaque PNG becomes a full-resolution bounded JPEG; originals and private scratch remain intact/clean',
  realOptions,
  async (t) =>
    fixture(t, async ({ root, executor, scratch }) => {
      const source = noisyPng();
      assert(source.length > PERCEPTION_IMAGE_MAX_BYTES);
      await writeFile(join(root, 'original.png'), source);
      const result = await fitPerceptionImage({
        bytes: source,
        mime: 'image/png',
        executor,
        binary,
      });
      assert.equal(result.mime, 'image/jpeg');
      assert(result.bytes.length <= PERCEPTION_IMAGE_MAX_BYTES);
      assert.equal(result.provenance.method, 'jpeg-reencode');
      assert.equal(result.provenance.alpha, 'opaque-decoded');
      assert.deepEqual(result.provenance.original.alpha, { min: 255, max: 255 });
      const decoded = independentlyDecode(result.bytes);
      assert.deepEqual([decoded.width, decoded.height], [540, 960]);
      assert.equal(result.provenance.original.sha256, digest(source));
      assert.equal(result.provenance.encoded.sha256, digest(result.bytes));
      assert.deepEqual(await readFile(join(root, 'original.png')), source);
      assert(scratch.size > 0);
      // A large real JPEG also follows the same opaque policy, never a PNG-only special case.
      const jpeg = execFileSync(
        binary!.path,
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-frames:v',
          '1',
          '-q:v',
          '1',
          '-pix_fmt',
          'yuvj444p',
          '-threads',
          '1',
          '-f',
          'image2pipe',
          '-c:v',
          'mjpeg',
          'pipe:1',
        ],
        { input: source, maxBuffer: 8 * 1024 * 1024 },
      );
      assert(jpeg.length > PERCEPTION_IMAGE_MAX_BYTES);
      const fittedJpeg = await fitPerceptionImage({
        bytes: jpeg,
        mime: 'image/jpeg',
        executor,
        binary,
      });
      assert.equal(fittedJpeg.mime, 'image/jpeg');
      assert(fittedJpeg.bytes.length <= PERCEPTION_IMAGE_MAX_BYTES);
      assert.equal(fittedJpeg.provenance.original.sha256, digest(jpeg));
      const smallJpeg = await fitPerceptionImage({
        bytes: fittedJpeg.bytes,
        mime: 'image/jpeg',
        executor,
        binary,
      });
      assert.equal(smallJpeg.bytes, fittedJpeg.bytes);
      assert.equal(smallJpeg.provenance.method, 'original');
    }),
);

test(
  'large true-alpha PNG stays PNG with real zero/partial/opaque alpha after explicit bounded downsampling',
  realOptions,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      const source = noisyPng(720, 1558, true);
      assert(source.length > PERCEPTION_IMAGE_MAX_BYTES);
      await writeFile(join(root, 'original-alpha.png'), source);
      const result = await fitPerceptionImage({
        bytes: source,
        mime: 'image/png',
        executor,
        binary,
      });
      assert.equal(result.mime, 'image/png');
      assert.equal(result.provenance.alpha, 'preserved');
      assert.equal(result.provenance.method, 'png-downsample');
      assert(result.bytes.length <= PERCEPTION_IMAGE_MAX_BYTES);
      const decoded = independentlyDecode(result.bytes),
        alphas = decoded.data.filter((_, at) => at % 4 === 3);
      assert(decoded.width < 720 && decoded.height < 1558);
      assert(alphas.includes(0) && alphas.includes(255) && alphas.some((a) => a > 0 && a < 255));
      assert.deepEqual(
        [decoded.width, decoded.height],
        [result.provenance.encoded.width, result.provenance.encoded.height],
      );
      assert.equal(result.provenance.original.sha256, digest(source));
      assert.deepEqual(await readFile(join(root, 'original-alpha.png')), source);
    }),
);

test(
  'cancelling an actual decoder closes its PID and removes private image scratch',
  realOptions,
  async (t) =>
    fixture(t, async ({ executor, scratch }) => {
      const controller = new AbortController(),
        spawn = executor.spawn.bind(executor);
      let pid = 0;
      t.mock.method(executor, 'spawn', async (...args: Parameters<IsolatedExecutor['spawn']>) => {
        const process = await spawn(...args);
        if (args[2].root.includes('lightmao-perception-image-')) {
          pid = process.child.pid!;
          controller.abort(Error('transport-cancelled'));
        }
        return process;
      });
      await assert.rejects(
        fitPerceptionImage({
          bytes: noisyPng(),
          mime: 'image/png',
          executor,
          binary,
          signal: controller.signal,
        }),
        /transport-cancelled/,
      );
      assert(pid > 0 && scratch.size > 0);
      assert.throws(() => process.kill(pid, 0), /ESRCH/);
    }),
);

test(
  'image observation and final scoring transport pass the real backend validator and bind originals, while old uncertain intents never replay',
  realOptions,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      const owner = 'owner',
        project = 'project',
        session = 'session',
        run = randomUUID(),
        store = new Store(join(root, 'local.sqlite')),
        apiStore = new Store(join(root, 'api.sqlite')),
        traces = new TraceService(store),
        bodies: any[] = [];
      let upstreamCalls = 0;
      const upstream = createServer(async (req, res) => {
        let text = '';
        for await (const part of req) text += part;
        const body = JSON.parse(text),
          metadata = JSON.parse(
            body.messages[1].content.find((part: any) => part.type === 'text').text,
          ),
          scored =
            metadata.evidence.some((item: any) => item.id.startsWith('reference-')) &&
            metadata.evidence.some((item: any) => item.id.startsWith('actual-'));
        upstreamCalls++;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Actual bounded fixture received',
                    observations: [
                      {
                        evidenceId: scored ? 'actual-final' : 'actual-frame',
                        text: 'Only supplied image',
                        confidence: 1,
                      },
                    ],
                    unknowns: ['Fixture cannot establish game quality'],
                    ...(scored
                      ? {
                          scores: visualCriteria.map((c) => ({
                            criterion: c.id,
                            score: 40,
                            band: 'partial',
                            evidenceIds: ['actual-final'],
                            reason: 'Fixture evidence only',
                          })),
                        }
                      : {}),
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          }),
        );
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const backend = new PerceptionService(apiStore, {
        arkKey: 'local-unbilled',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
        authorize: (caller) => assert.equal(caller, owner),
      });
      const app = Fastify();
      app.addHook('preHandler', async (req) => {
        assert.equal(req.headers.authorization, 'Bearer local-fixture');
        if (req.method === 'POST') bodies.push(req.body);
      });
      registerPerceptionRoutes(app, backend, () => ({ id: owner }) as any);
      await app.listen({ host: '127.0.0.1', port: 0 });
      const apiUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`,
        projects = { requireAccess: async () => ({ root }) } as unknown as ProjectService,
        refs = new ReferenceMediaService(
          store,
          root,
          projects,
          executor,
          apiUrl,
          traces,
          binary!.path,
        ),
        source = noisyPng(),
        sourceSha = digest(source),
        version = digest('actual project source');
      traces.start({ owner, project, session, run });
      try {
        const image = await refs.understandImage(
          owner,
          project,
          'large-new-capture',
          version,
          source,
          'image/png',
          'local-fixture',
          session,
          run,
        );
        assert.equal(image.status, 'completed');
        assert.equal(bodies[0].frames[0].mime, 'image/jpeg');
        const intent = store.list<any>('image-observation-intent', owner)[0];
        assert.equal(intent.sha256, sourceSha);
        assert.equal(intent.transport.original.sha256, sourceSha);
        assert.equal(image.inputManifest[0].sha256, intent.transport.encoded.sha256);
        assert.equal(image.sourceVersion, version);
        const referenceId = randomUUID(),
          refDir = join(root, 'reference-media', digest(owner), referenceId),
          referenceBytes = Buffer.from(bodies[0].frames[0].data, 'base64');
        await mkdir(refDir, { recursive: true });
        await writeFile(join(refDir, 'frame-0.jpg'), referenceBytes);
        store.put('reference-media', owner, {
          id: referenceId,
          projectId: project,
          name: 'Reference fixture',
          mime: 'video/mp4',
          bytes: 1,
          sha256: digest('reference source'),
          status: 'ready',
          createdAt: new Date().toISOString(),
          frames: [
            {
              id: 'frame-0',
              seconds: 0,
              sha256: digest(referenceBytes),
              bytes: referenceBytes.length,
            },
          ],
          audios: [],
        });
        const playtest = {
          id: randomUUID(),
          projectId: project,
          sessionId: session,
          runId: run,
          status: 'passed',
          sourceSha256: version,
          screenshotSha256: sourceSha,
          captures: [],
          startedAt: new Date().toISOString(),
          finalCaptureSeconds: 2,
        };
        const playtests = {
          get: () => playtest,
          verifyVersion: async () => {},
          screenshot: async () => source,
        } as unknown as PlaytestService;
        const score = await refs.evaluate(
          owner,
          project,
          referenceId,
          playtest.id,
          'local-fixture',
          session,
          run,
          playtests,
        );
        const completed = await backend.wait(owner, score.id, 5);
        assert.equal(completed.status, 'completed');
        const assessment = store.list<any>('visual-assessment', owner)[0],
          proof = assessment.imageProvenance.find((p: any) => p.id === 'actual-final');
        assert.equal(proof.original.sha256, sourceSha);
        assert.equal(proof.encoded.mime, 'image/jpeg');
        assert.equal(
          completed.inputManifest.find((f) => f.id === 'actual-final')!.sha256,
          proof.encoded.sha256,
        );
        assert.equal(assessment.sourceSha256, version);
        assert.equal(completed.sourceVersion, version);
        assert(
          bodies.every((b) =>
            b.frames.every(
              (f: any) => Buffer.from(f.data, 'base64').length <= PERCEPTION_IMAGE_MAX_BYTES,
            ),
          ),
        );
        // Reproduce two accepted POSTs whose local job-id acknowledgement was lost,
        // after newer terminal tasks have moved both originals outside the UI list.
        for (let i = 0; i < 82; i++)
          apiStore.put('perception-job', owner, {
            ...backend.get(owner, score.id),
            id: randomUUID(),
            ownerId: owner,
            key: 'retention-padding-' + i,
            requestId: 'retention-padding-' + i,
          });
        assert(!backend.list(owner, project).some((job) => [image.id, score.id].includes(job.id)));
        const { jobId: _imageAck, ...lostImageIntent } = intent;
        store.put('image-observation-intent', owner, lostImageIntent);
        const recoveredImage = await refs.understandImage(
          owner,
          project,
          'large-new-capture',
          version,
          source,
          'image/png',
          'local-fixture',
          session,
          run,
        );
        assert.equal(recoveredImage.id, image.id);
        assert.equal(
          store.get<any>('image-observation-intent', lostImageIntent.id, owner).jobId,
          image.id,
        );
        store.remove('visual-assessment', assessment.id, owner);
        const recoveredScore = await refs.evaluate(
          owner,
          project,
          referenceId,
          playtest.id,
          'local-fixture',
          session,
          run,
          playtests,
        );
        assert.equal(recoveredScore.id, score.id);
        assert.equal(bodies.length, 2, 'receipt recovery never submits another perception POST');
        assert.equal(upstreamCalls, 2, 'the original image and score each remain billed only once');
        const before = bodies.length,
          legacyId = digest([owner, apiUrl, project, 'old-400-capture', version].join('\0'));
        store.put('image-observation-intent', owner, {
          id: legacyId,
          projectId: project,
          sha256: sourceSha,
          sourceVersion: version,
          sessionId: session,
        });
        await assert.rejects(
          refs.understandImage(
            owner,
            project,
            'old-400-capture',
            version,
            source,
            'image/png',
            'local-fixture',
            session,
            run,
          ),
          /待核对/,
        );
        const legacyPlaytest = { ...playtest, id: 'old-400-playtest' },
          legacyScoreId =
            'visual:game-visual-v3:' +
            digest(digest('reference source') + ':' + version + ':' + legacyPlaytest.id);
        store.put('visual-assessment-intent', owner, {
          id: legacyScoreId,
          sessionId: session,
          coverage: [],
        });
        await assert.rejects(
          refs.evaluate(
            owner,
            project,
            referenceId,
            legacyPlaytest.id,
            'local-fixture',
            session,
            run,
            { ...playtests, get: () => legacyPlaytest } as unknown as PlaytestService,
          ),
          /待核对/,
        );
        assert.equal(bodies.length, before);
        assert.equal(upstreamCalls, 2);
        const count = store.list('image-observation-intent', owner).length;
        await assert.rejects(
          refs.understandImage(
            owner,
            project,
            'bad-local-image',
            version,
            Buffer.from('not PNG'),
            'image/png',
            'local-fixture',
            session,
            run,
          ),
          /魔数/,
        );
        assert.equal(store.list('image-observation-intent', owner).length, count);
        assert.equal(bodies.length, before);
        const cancelled = new AbortController(),
          spawn = executor.spawn.bind(executor);
        t.mock.method(executor, 'spawn', async (...args: Parameters<IsolatedExecutor['spawn']>) => {
          const process = await spawn(...args);
          if (args[2].root.includes('lightmao-perception-image-'))
            cancelled.abort(Error('cancel-before-intent'));
          return process;
        });
        await assert.rejects(
          refs.understandImage(
            owner,
            project,
            'cancelled-new-image',
            version,
            source,
            'image/png',
            'local-fixture',
            session,
            run,
            cancelled.signal,
          ),
          /cancel-before-intent/,
        );
        assert.equal(store.list('image-observation-intent', owner).length, count);
        assert.equal(bodies.length, before);
        const events = traces.events(owner, run).events;
        assert(events.some((e) => e.name === '实际画面传输编码已核对'));
        assert(events.some((e) => e.name === '评分画面传输编码已核对'));
      } finally {
        await refs.close();
        await backend.close();
        await app.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        traces.close();
        store.close();
        apiStore.close();
      }
    }),
);

test('built-in still encoder fits opaque and alpha screenshots without a media runtime', async () => {
  for (const alpha of [false, true]) {
    const bytes = noisyPng(640, 720, alpha);
    const result = await fitPerceptionImage({ bytes, mime: 'image/png', executor: {} as IsolatedExecutor });
    assert.equal(result.mime, alpha ? 'image/png' : 'image/jpeg');
    assert(result.bytes.length <= PERCEPTION_IMAGE_MAX_BYTES);
    assert.equal(result.provenance.original.sha256, digest(bytes));
    assert.equal(result.provenance.encoded.sha256, digest(result.bytes));
    assert.equal(result.provenance.ffmpegSha256, undefined);
    assert(result.provenance.decoderSha256);
    if (alpha) assert.equal(result.provenance.alpha, 'preserved');
  }
});
