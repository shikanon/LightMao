import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { Store } from '../packages/shared/store.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { GoalFailureRecoveryJournal } from '../apps/agent/goal-failure-recovery.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { inspectCapturedWav } from '../apps/agent/playtest-audio.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import {
  createReferenceFrameTools,
  isReferenceDerivedAsset,
  readReferenceFrameOrigin,
} from '../apps/agent/reference-frame-tools.ts';
import { decodePng } from '../packages/shared/rgba-png.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import {
  referenceWindowIntentSchema,
  referenceWindowObservationIntentSchema,
  matchesReferenceWindowReceipt,
  referenceFrameFromEvidence,
} from '../apps/agent/reference-window-contract.ts';
const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');

test('overview evidence resolves only against the linked original analysis and matching frame manifest', () => {
  const id = randomUUID();
  const frame = { id: 'frame-0', sha256: hash('actual image'), bytes: 99, seconds: 4 };
  const reference: ReferenceMedia = {
    id: randomUUID(),
    projectId: randomUUID(),
    name: 'Source',
    mime: 'video/mp4',
    bytes: 1000,
    sha256: hash('original source'),
    status: 'ready',
    createdAt: new Date().toISOString(),
    frames: [frame],
    audios: [],
    analyses: [{ purpose: 'vision', jobId: id, status: 'completed' }],
  };
  const job = {
    id,
    projectId: reference.projectId,
    requestId: `reference:${reference.id}:vision`,
    purpose: 'vision' as const,
    sourceVersion: reference.sha256,
    inputManifest: [{ ...frame, id: 'reference-frame-0', kind: 'image' as const }],
  };
  const local = { get: () => undefined };
  assert.deepEqual(
    referenceFrameFromEvidence(local, 'owner', reference, job, 'reference-frame-0'),
    { frameId: frame.id },
  );
  assert.equal(
    referenceFrameFromEvidence(local, 'owner', reference, job, 'reference-motion-0'),
    undefined,
  );
  assert.equal(
    referenceFrameFromEvidence(
      local,
      'owner',
      { ...reference, analyses: [] },
      job,
      'reference-frame-0',
    ),
    undefined,
  );
  for (const altered of [
    { ...job, projectId: randomUUID() },
    { ...job, id: randomUUID() },
    { ...job, inputManifest: [{ ...job.inputManifest[0], sha256: hash('different image') }] },
  ])
    assert.equal(
      referenceFrameFromEvidence(local, 'owner', reference, altered, 'reference-frame-0'),
      undefined,
    );
});

test(
  'the audio window tool sends real bounded PCM at the decoded offset and recovers the same lost receipt',
  { timeout: 60000 },
  async () => {
    const binary = await detectFfmpeg();
    assert(binary);
    const root = await mkdtemp(join(tmpdir(), 'lm-audio-window-'));
    const store = new Store(join(root, 'local.sqlite'));
    const executor = new IsolatedExecutor(join(root, 'runtime'));
    await executor.ready();
    let modelCalls = 0;
    let posts = 0;
    let wire: {
      model: string;
      messages: {
        role: string;
        content: { type: string; input_audio?: { data: string; format: string } }[];
      }[];
    };
    const upstream = createServer(async (req, res) => {
      let request = '';
      for await (const chunk of req) request += chunk;
      wire = JSON.parse(request);
      modelCalls++;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'The actual audio fixture is audible',
                  observations: [
                    {
                      evidenceId: 'reference-audio',
                      text: 'A continuous tone is present',
                      confidence: 1,
                      startSeconds: 0,
                      endSeconds: 0.1,
                    },
                  ],
                  unknowns: ['Only the input window was heard'],
                }),
              },
            },
          ],
          usage: { total_tokens: 20 },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: join(root, 'api'),
      demo: true,
      arkKey: 'audio-window-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    api.app.addHook('onSend', async (req, _, payload) => {
      if (req.method === 'POST' && req.url === '/api/perception' && ++posts === 1)
        req.raw.socket.destroy();
      return payload;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner = login.user.id,
      project = randomUUID(),
      session = randomUUID(),
      run = randomUUID();
    const workflow = new WorkflowService(store);
    store.put('project', owner, { id: project, access: 'write', status: 'active' });
    const goal = workflow.create(owner, session, project, '复刻实录中的游戏声音', 'ark', {});
    store.put('run', owner, {
      id: run,
      goalId: goal.id,
      projectId: project,
      sessionId: session,
      status: 'running',
      mode: 'ark',
      workMode: 'goal',
      prompt: goal.objective,
      text: '',
      startedAt: goal.createdAt,
      toolCount: 0,
    });
    workflow.begin(owner, goal.id, run);
    const references = new ReferenceMediaService(
      store,
      root,
      { requireAccess: async () => {} } as any,
      executor,
      api.app.listeningOrigin,
      new TraceService(store),
      binary.path,
      (actor, input, context) => workflow.authorizePerceptionSubmission(actor, input, context),
    );
    try {
      await runMediaProcess(executor, binary, root, [
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=420:duration=3:sample_rate=24000',
        '-c:a',
        'pcm_s16le',
        'source.wav',
      ]);
      const source = await readFile(join(root, 'source.wav'));
      const ref = await references.upload(
        owner,
        project,
        'source.wav',
        'audio/wav',
        (async function* () {
          yield source;
        })(),
      );
      const ready = await references.wait(owner, ref.id);
      assert.equal(ready.status, 'ready');
      const [analyze] = createPerceptionTools({
        references,
        playtests: {} as any,
        owner,
        project,
        session,
        run,
        token: login.token,
        allowed: ['analyze_reference'],
        runs: new Set([run]),
        referenceIds: new Set([ref.id]),
      });
      const args = {
        referenceId: ref.id,
        purpose: 'audio',
        audioWindow: { startSeconds: 1.2, durationSeconds: 0.6, focus: 'Describe the sound' },
      };
      assert.equal(
        (await analyze.execute('mixed', { ...args, purpose: 'vision' })).details?.failed,
        true,
      );
      assert.equal(
        (
          await analyze.execute('out-of-range', {
            ...args,
            audioWindow: { ...args.audioWindow, startSeconds: 2.7 },
          })
        ).details?.failed,
        true,
      );
      assert.equal(posts, 0);
      const first = await analyze.execute('drop-response', args);
      assert.equal(first.details?.failed, true);
      assert.equal(posts, 1);
      const intent = referenceWindowObservationIntentSchema.parse(
        store.list('reference-window-observation-intent', owner)[0],
      );
      assert.equal(intent.purpose, 'audio');
      if (intent.purpose !== 'audio') throw Error('Expected audio intent');
      assert.equal(intent.jobId, undefined);
      assert.equal(intent.sample.audio.offsetSeconds, 0, 'new WAV observations use the explicit model frame-order clock');
      assert.equal(intent.sample.pipelineVersion, 'reference-audio-window-v2');
      if (intent.sample.pipelineVersion !== 'reference-audio-window-v2') throw Error('Expected container PTS binding');
      assert.equal(intent.sample.segments[0].ptsSamples, 1.2 * 24000);
      assert.equal(intent.sample.audio.durationSeconds, 0.6);
      assert.equal(intent.sample.sourceSha256, hash(source));
      const replay = await analyze.execute('resume-window', args);
      const content = replay.content[0];
      if (content.type !== 'text') throw Error('Expected audio receipt');
      const job = JSON.parse(content.text);
      assert(matchesReferenceWindowReceipt(job, intent));
      assert.equal(job.frameSelection, undefined);
      const finished = await references.perception(owner, project, job.id, login.token, 25);
      assert.equal(finished.status, 'completed', finished.error);
      assert.equal(modelCalls, 1);
      assert.equal(posts, 1);
      const audio = wire!.messages
        .find((m) => m.role === 'user')!
        .content.find((part) => part.type === 'input_audio')!;
      assert.equal(audio.input_audio?.format, 'wav');
      const pcm = Buffer.from(audio.input_audio!.data, 'base64');
      assert.equal(hash(pcm), intent.sample.audio.sha256);
      assert.equal(inspectCapturedWav(pcm).frameCount, 14400);
      assert(inspectCapturedWav(pcm).rms > 0);
      const summary = summarizeToolOutput(
        'get_perception_result',
        JSON.stringify({ ...finished, filler: 'X'.repeat(1900) }),
        false,
      );
      assert.match(summary, /模型音频帧序窗口：从 0 秒起，实采 0\.6 秒/u);
      assert.match(summary, /原PTS间隙\/重叠和音画同步未验证/u);
      assert.doesNotMatch(summary, /导出\/导入动作帧/u);
      assert.deepEqual(references.get(owner, ref.id), ready);
    } finally {
      await references.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'original-video window sends actual dense PTS frames, preserves source/overview, and reconciles a lost submit response without a second model call',
  { timeout: 90000 },
  async () => {
    const binary = await detectFfmpeg();
    assert(binary, 'existing FFmpeg is required');
    const root = await mkdtemp(join(tmpdir(), 'lm-reference-window-'));
    const store = new Store(join(root, 'local.sqlite'));
    const executor = new IsolatedExecutor(join(root, 'runtime'));
    await executor.ready();
    let modelCalls = 0,
      posts = 0,
      exports = 0,
      drop = true,
      deny = false;
    const upstream = createServer(async (req, res) => {
      for await (const _ of req) {
        /* consume the actual image request */
      }
      modelCalls++;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Actual temporal fixture frames received',
                  observations: [],
                  unknowns: ['Unsampled motion and audio are unobserved'],
                }),
              },
            },
          ],
          usage: { total_tokens: 20 },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: join(root, 'api'),
      demo: true,
      arkKey: 'temporal-window-protocol-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as any).port}`,
    });
    api.app.addHook('onSend', async (req, _, payload) => {
      if (req.method === 'POST' && req.url === '/api/assets') exports++;
      if (req.method === 'POST' && req.url === '/api/perception') {
        posts++;
        if (drop) {
          drop = false;
          req.raw.socket.destroy();
        }
      }
      return payload;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner = login.user.id,
      project = randomUUID(),
      session = randomUUID(),
      run = randomUUID();
    const workflow = new WorkflowService(store),
      journal = new GoalFailureRecoveryJournal(store);
    store.put('project', owner, { id: project, access: 'write', status: 'active' });
    const goal = workflow.create(owner, session, project, '根据原视频复刻角色攻击动画', 'ark', {});
    store.put('run', owner, {
      id: run,
      goalId: goal.id,
      projectId: project,
      sessionId: session,
      status: 'running',
      mode: 'ark',
      workMode: 'goal',
      prompt: goal.objective,
      text: '',
      startedAt: goal.createdAt,
      toolCount: 0,
    });
    workflow.begin(owner, goal.id, run);
    const currentGoal = workflow.goal(owner, session)!;
    journal.append(owner, currentGoal, 'activated', {
      incidentId: hash('host-restart'),
      sourceRunId: run,
      failure: { kind: 'host_restart' },
      status: 'active',
      attempts: 0,
      quarantines: [],
      reason: 'Actual recovery fixture',
    });
    journal.settleWork(owner, currentGoal, run);
    assert.equal(journal.read(owner, currentGoal)?.state.status, 'settled');
    const references = new ReferenceMediaService(
      store,
      root,
      { requireAccess: async () => {} } as any,
      executor,
      api.app.listeningOrigin,
      new TraceService(store),
      binary.path,
      (actor, input, context) => {
        if (deny) throw Error('scope refused before submission');
        workflow.authorizePerceptionSubmission(actor, input, context);
      },
    );
    try {
      await runMediaProcess(executor, binary, root, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x96:rate=24:duration=3',
        '-an',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        'source.mp4',
      ]);
      const original = await readFile(join(root, 'source.mp4'));
      const ref = await references.upload(
        owner,
        project,
        'source.mp4',
        'video/mp4',
        (async function* () {
          yield original;
        })(),
      );
      for (let i = 0; i < 300 && references.get(owner, ref.id).status === 'preparing'; i++)
        await delay(20);
      const ready = references.get(owner, ref.id);
      assert.equal(ready.status, 'ready');
      const before = JSON.stringify(ready);
      const window = {
        startSeconds: 1,
        durationSeconds: 0.6,
        frameCount: 8,
        crop: { x: 10, y: 12, width: 80, height: 64 },
        focus: 'Track actual body and separate effect motion',
      };
      await assert.rejects(() =>
        references.analyze(
          owner,
          project,
          ref.id,
          'vision',
          login.token,
          session,
          run,
          undefined,
          window,
        ),
      );
      assert.equal(posts, 1);
      const first = referenceWindowIntentSchema.parse(
        store.list('reference-window-observation-intent', owner)[0],
      );
      assert.equal(first.jobId, undefined, 'lost response retains the original immutable intent');
      const job = await references.analyze(
        owner,
        project,
        ref.id,
        'vision',
        login.token,
        session,
        'later-run',
        undefined,
        window,
      );
      assert(matchesReferenceWindowReceipt(job, first));
      const finished = await references.perception(owner, project, job.id, login.token, 25);
      assert.equal(finished.status, 'completed', finished.error);
      assert.equal(modelCalls, 1);
      assert.equal(posts, 1);
      assert.equal(job.inputManifest.length, 8);
      for (let i = 0; i < job.inputManifest.length; i++) {
        const f = job.inputManifest[i];
        assert(f.seconds >= 1 && f.seconds <= 1.6);
        if (i) assert(f.seconds > job.inputManifest[i - 1].seconds);
        const local = await readFile(
          join(
            root,
            'reference-media',
            hash(owner),
            ref.id,
            'motion-windows',
            first.id,
            `frame-${i}.jpg`,
          ),
        );
        assert.equal(hash(local), f.sha256);
        assert.equal(local.length, f.bytes);
      }
      assert(
        new Set(job.inputManifest.map((f) => f.sha256)).size > 1,
        'actual moving frames, not duplicated stills',
      );
      assert.equal(
        JSON.stringify(references.get(owner, ref.id)),
        before,
        'overview is not replaced by a cropped window',
      );
      assert.equal(
        hash(await readFile(join(root, 'reference-media', hash(owner), ref.id, 'original'))),
        hash(original),
      );
      // The animation frames actually observed by the model can now become
      // generation references and local comparisons, without another vision call.
      assert.deepEqual((job as any).frameSelection, {
        referenceId: ref.id,
        windowIntentId: first.id,
        frameIds: Array.from({ length: 8 }, (_, i) => 'frame-' + i),
      });
      const projectRoot = join(root, 'frame-project');
      await mkdir(projectRoot);
      const tools = createReferenceFrameTools({
        references,
        store,
        executor,
        apiUrl: api.app.listeningOrigin,
        owner,
        project,
        session,
        run,
        token: login.token,
        referenceIds: new Set([ref.id]),
        root: projectRoot,
      });
      const exporter = tools.find((t) => t.name === 'export_reference_frame')!,
        importer = tools.find((t) => t.name === 'import_reference_frame')!,
        unpack = (r: any) => JSON.parse(r.content[0].text),
        selection = { referenceId: ref.id, frameId: 'frame-0', windowIntentId: first.id };
      const sampled = unpack(await exporter.execute('export-window-sample', selection));
      assert.equal(sampled.status, 'completed', sampled.error);
      assert.equal(sampled.manifest.version, 'reference-frame-png-v3');
      assert.equal(sampled.manifest.seconds, first.sample.frames[0].seconds);
      assert.notEqual(
        sampled.manifest.seconds,
        ready.frames[0].seconds,
        'frame-0 is window-local, not overview frame-0',
      );
      assert.deepEqual(sampled.manifest.sampleFrameDimensions, { width: 80, height: 64 });
      assert.deepEqual(sampled.manifest.window.sampleCrop, window.crop);
      assert(isReferenceDerivedAsset(store, owner, project, [ref.id], sampled.asset.id));
      const sampledOrigin = readReferenceFrameOrigin(store, owner, project, [ref.id], sampled.asset.id)!;
      assert.deepEqual(sampledOrigin.frameSelection, selection);
      assert.equal(sampledOrigin.windowIntentId, first.id);
      assert.equal(sampledOrigin.sampledSeconds, first.sample.frames[0].seconds);
      assert.equal(sampledOrigin.resolution, 'sample');
      assert(!isReferenceDerivedAsset(store, owner, project, [], sampled.asset.id));
      assert(!isReferenceDerivedAsset(store, owner, randomUUID(), [ref.id], sampled.asset.id));
      const observed = {
        referenceId: ref.id,
        observation: { jobId: finished.id, evidenceId: 'reference-motion-0' },
      };
      const repeated = unpack(await exporter.execute('same-window-by-observation', observed));
      assert.equal(repeated.asset.id, sampled.asset.id);
      assert.equal(exports, 1, 'the same frame export is uploaded only once');
      const native = unpack(
        await exporter.execute('export-window-native', { ...observed, resolution: 'native' }),
      );
      assert.equal(native.status, 'completed', native.error);
      assert.notEqual(native.asset.id, sampled.asset.id);
      assert.equal(native.manifest.width, 160);
      assert.equal(native.manifest.height, 96);
      assert.equal(native.manifest.nativeFrame.observedSeconds, first.sample.frames[0].seconds);
      assert.equal(native.manifest.window.sampleSha256, sampled.manifest.window.sampleSha256);
      assert(isReferenceDerivedAsset(store, owner, project, [ref.id], native.asset.id));
      const nativeOrigin = readReferenceFrameOrigin(store, owner, project, [ref.id], native.asset.id)!;
      assert.deepEqual(nativeOrigin.frameSelection, selection);
      assert.equal(nativeOrigin.decodedSeconds, first.sample.frames[0].seconds);
      assert.equal(nativeOrigin.frameSha256, first.sample.frames[0].sha256);
      assert.equal(nativeOrigin.stageFit, 'not-verified');
      const downloaded = await fetch(
        api.app.listeningOrigin + '/api/assets/' + native.asset.id + '/download',
        {
          headers: { authorization: 'Bearer ' + login.token },
        },
      );
      const nativeBytes = Buffer.from(await downloaded.arrayBuffer()),
        nativePixels = decodePng(nativeBytes);
      assert.equal(hash(nativeBytes), native.asset.sha256);
      // x=100 is outside the observed crop but valid in the original video:
      // native coordinates must never silently become crop-local coordinates.
      const crop = { x: 100, y: 30, width: 20, height: 24 };
      const imported = unpack(
        await importer.execute('import-native-motion', {
          ...observed,
          crop,
          path: 'reference/attack-frame.png',
        }),
      );
      assert.equal(imported.reference.generated, false, imported.error);
      assert.equal(imported.reference.seconds, first.sample.frames[0].seconds);
      assert.deepEqual(imported.reference.window, native.manifest.window);
      const cropped = decodePng(await readFile(join(projectRoot, 'reference/attack-frame.png')));
      assert.equal(cropped.width, crop.width);
      assert.equal(cropped.height, crop.height);
      for (let y = 0; y < cropped.height; y++)
        assert.deepEqual(
          cropped.data.subarray(y * crop.width * 4, (y + 1) * crop.width * 4),
          nativePixels.data.subarray(
            ((y + crop.y) * 160 + crop.x) * 4,
            ((y + crop.y) * 160 + crop.x + crop.width) * 4,
          ),
        );
      const localAgain = unpack(
        await importer.execute('import-native-motion-again', {
          ...selection,
          crop,
          path: 'reference/attack-frame.png',
        }),
      );
      assert.equal(localAgain.reused, true);
      assert.equal(exports, 2, 'local imports do not upload');
      assert.equal(modelCalls, 1, 'export/import does not repeat perception or generation');
      for (const invalid of [
        { ...selection, windowIntentId: 'f'.repeat(64) },
        { ...selection, windowIntentId: '../escape' },
        { ...selection, frameId: 'frame-8' },
        { ...selection, frameId: 'frame-00' },
        { ...observed, frameId: 'frame-0' },
        { ...observed, observation: { ...observed.observation, evidenceId: 'reference-frame-0' } },
        { ...observed, observation: { ...observed.observation, jobId: randomUUID() } },
      ])
        assert.equal((await exporter.execute('invalid-window', invalid)).details?.failed, true);
      const savedIntent = store.get<any>('reference-window-observation-intent', first.id, owner)!;
      for (const modified of [
        { ...savedIntent, ownerId: randomUUID() },
        { ...savedIntent, projectId: randomUUID() },
        { ...savedIntent, referenceId: randomUUID() },
        { ...savedIntent, sample: { ...savedIntent.sample, decoderSha256: 'e'.repeat(64) } },
      ]) {
        store.put('reference-window-observation-intent', owner, modified);
        assert(!isReferenceDerivedAsset(store, owner, project, [ref.id], native.asset.id));
        assert.equal(readReferenceFrameOrigin(store, owner, project, [ref.id], native.asset.id), undefined);
      }
      store.put('reference-window-observation-intent', owner, savedIntent);
      const sampledFile = join(
        root,
        'reference-media',
        hash(owner),
        ref.id,
        'motion-windows',
        first.id,
        'frame-0.jpg',
      );
      const savedPixels = await readFile(sampledFile);
      await writeFile(sampledFile, Buffer.concat([savedPixels, Buffer.from([1])]));
      assert.equal((await exporter.execute('tampered-window', selection)).details?.failed, true);
      await writeFile(sampledFile, savedPixels);
      assert.equal(exports, 2, 'invalid or changed window pixels are not uploaded');
      assert.equal(
        JSON.stringify(references.get(owner, ref.id)),
        before,
        'export leaves overview intact',
      );
      assert.equal(
        (
          await references.analyze(
            owner,
            project,
            ref.id,
            'vision',
            login.token,
            session,
            run,
            undefined,
            window,
          )
        ).id,
        job.id,
      );
      assert.equal(posts, 1);
      assert(
        !matchesReferenceWindowReceipt(
          {
            ...job,
            inputManifest: job.inputManifest.map((f, i) => (i ? f : { ...f, seconds: 0 })),
          },
          first,
        ),
      );
      assert(
        !matchesReferenceWindowReceipt(
          {
            ...job,
            inputManifest: job.inputManifest.map((f, i) =>
              i ? f : { ...f, sha256: '0'.repeat(64) },
            ),
          },
          first,
        ),
      );
      await assert.rejects(
        () =>
          references.analyze(
            owner,
            project,
            ref.id,
            'audio',
            login.token,
            session,
            run,
            undefined,
            window,
          ),
        /视觉动作/,
      );
      await assert.rejects(
        () =>
          references.analyze(
            owner,
            'other',
            ref.id,
            'vision',
            login.token,
            session,
            run,
            undefined,
            window,
          ),
        /不属于/,
      );
      await assert.rejects(
        () =>
          references.analyze(
            owner,
            project,
            ref.id,
            'vision',
            login.token,
            session,
            run,
            undefined,
            { ...window, startSeconds: 2.8 },
          ),
        /超出/,
      );
      const tool = createPerceptionTools({
        references,
        playtests: {} as any,
        owner,
        project,
        session,
        run,
        token: login.token,
        allowed: ['analyze_reference'],
        runs: new Set([run]),
        referenceIds: new Set(),
      }).find((t) => t.name === 'analyze_reference')!;
      const denied = await tool.execute(
        'scope',
        { referenceId: ref.id, purpose: 'vision', window } as any,
        new AbortController().signal,
      );
      assert.match(JSON.stringify(denied.content), /引用/);
      deny = true;
      await assert.rejects(
        () =>
          references.analyze(
            owner,
            project,
            ref.id,
            'vision',
            login.token,
            session,
            run,
            undefined,
            { ...window, startSeconds: 1.8 },
          ),
        /scope refused/,
      );
      assert.equal(store.list('reference-window-observation-intent', owner).length, 1);
      assert.equal(posts, 1);
      deny = false;
      workflow.recordCreditState(owner, session, workflow.goal(owner, session)!.revision, {
        status: 'exhausted',
        backend: api.app.listeningOrigin,
        requestId: 'private-fixture-credit-exhausted',
        observedAt: new Date().toISOString(),
        remaining: 0,
      });
      const currentTool = createPerceptionTools({
        references,
        playtests: {} as any,
        owner,
        project,
        session,
        run,
        token: login.token,
        allowed: ['analyze_reference'],
        runs: new Set([run]),
        referenceIds: new Set([ref.id]),
      }).find((t) => t.name === 'analyze_reference')!;
      const refused = await currentTool.execute(
        'exhausted',
        { referenceId: ref.id, purpose: 'vision', window: { ...window, startSeconds: 1.8 } } as any,
        new AbortController().signal,
      );
      const detail = JSON.parse(
        refused.content
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join(''),
      );
      assert.equal(detail.code, 'GOAL_PERCEPTION_DRAFT_NOT_STARTED', JSON.stringify(detail));
      assert.equal(detail.submission, 'not_started');
      assert.equal(detail.notStarted, true);
      assert.equal(posts, 1);
      assert.equal(store.list('reference-window-observation-intent', owner).length, 1);
      await writeFile(
        join(root, 'reference-media', hash(owner), ref.id, 'original'),
        Buffer.alloc(original.length),
      );
      await assert.rejects(
        () =>
          references.analyze(
            owner,
            project,
            ref.id,
            'vision',
            login.token,
            session,
            run,
            undefined,
            { ...window, startSeconds: 1.8 },
          ),
        /哈希变化/,
      );
      assert.equal(posts, 1);
    } finally {
      await references.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
