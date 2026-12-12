import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createApi } from '../apps/api/server.ts';
import { Store } from '../packages/shared/store.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { attachmentMotionReferenceSelection } from '../apps/agent/reference-window-contract.ts';
import { TraceService } from '../apps/agent/trace.ts';
import {
  ConversationAttachmentService,
  createConversationAttachmentTools,
  isCompletedConversationAsset,
} from '../apps/agent/conversation-attachments.ts';

test('generated-video inspection admits completed assets of the current conversation, including delegated runs, without admitting guessed or unfinished assets', () => {
  const video = {
    projectId: 'p',
    requestId: 'artist-run:media:one',
    status: 'completed',
    kind: 'video',
    asset: { id: 'v' },
  } as GenerationJob;
  const runs = new Set(['main-run', 'artist-run']);
  assert(isCompletedConversationAsset([video], 'p', runs, 'v'));
  assert(!isCompletedConversationAsset([video], 'other-project', runs, 'v'));
  assert(!isCompletedConversationAsset([video], 'p', new Set(['unrelated-run']), 'v'));
  assert(!isCompletedConversationAsset([video], 'p', runs, 'guessed'));
  for (const status of ['queued', 'running', 'failed', 'unknown', 'cancelled'] as const)
    assert(!isCompletedConversationAsset([{ ...video, status } as GenerationJob], 'p', runs, 'v'));
  const image = { ...video, kind: 'image', layers: [{ asset: { id: 'layer' } }] } as GenerationJob;
  assert(isCompletedConversationAsset([image], 'p', runs, 'layer'));
  assert(!isCompletedConversationAsset([{ ...image, kind: 'video' }], 'p', runs, 'layer'));
});

test(
  'an authorized generated video sends actual timestamped frames once; a lost response reconciles the same paid job and source bytes remain unchanged',
  { timeout: 90000 },
  async () => {
    const decoder = await detectFfmpeg();
    assert(decoder, 'FFmpeg is required for this video capability test');
    const root = await mkdtemp(join(tmpdir(), 'lm-video-attachment-'));
    const store = new Store(join(root, 'local.sqlite'));
    const executor = new IsolatedExecutor(join(root, 'runtime'));
    await executor.ready();
    let calls = 0,
      wire: any,
      assetId = '',
      dropSubmit = false;
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      wire = JSON.parse(raw);
      calls++;
      const referenceOnly = wire.messages[1].content.some(
        (part: { text?: string }) => part.text?.startsWith('证据 reference-motion-0，'),
      );
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Protocol fixture received actual video samples',
                  observations: [
                    {
                      evidenceId: referenceOnly ? 'reference-motion-0' : `actual-attachment-${assetId}-frame-0`,
                      text: 'Sampled frame received',
                      confidence: 1,
                    },
                  ],
                  unknowns: ['Unsampled motion and audio are not observed'],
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
      arkKey: 'attachment-video-protocol-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    api.app.addHook('onSend', async (req, _, payload) => {
      if (dropSubmit && req.method === 'POST' && req.url === '/api/perception') {
        dropSubmit = false;
        req.raw.socket.destroy();
      }
      return payload;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const scope = {
      ownerId: login.user.id,
      token: login.token,
      projectId: 'video-project',
      sessionId: 'video-session',
      runId: 'main-run',
    };
    const service = new ConversationAttachmentService({
      store,
      dataDir: root,
      apiUrl: api.app.listeningOrigin,
      executor,
      ffmpegPath: decoder.path,
    });
    const references = new ReferenceMediaService(
      store,
      root,
      { requireAccess: async () => {} } as never,
      executor,
      api.app.listeningOrigin,
      new TraceService(store),
      decoder.path,
    );
    async function upload(name: string, mime: string, bytes: Buffer) {
      const form = new FormData();
      form.append('file', new Blob([bytes as any], { type: mime }), name);
      const response = await fetch(api.app.listeningOrigin + '/api/assets', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + login.token },
        body: form,
      });
      assert(response.ok);
      return response.json() as Promise<{ id: string; sha256: string }>;
    }
    try {
      await runMediaProcess(executor, decoder, root, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=96x64:rate=12:duration=2',
        '-an',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        'animation.mp4',
      ]);
      const source = await readFile(join(root, 'animation.mp4'));
      const asset = await upload('animation.mp4', 'video/mp4', source);
      assetId = asset.id;
      const job = {
        projectId: scope.projectId,
        requestId: 'artist-run:media:one',
        status: 'completed',
        kind: 'video',
        asset,
      } as GenerationJob;
      const tool = createConversationAttachmentTools({
        ...scope,
        service,
        allowed: ['analyze_attachment'],
        assetIds: new Set(),
        authorizeGeneratedAsset: async (id) =>
          isCompletedConversationAsset(
            [job],
            scope.projectId,
            new Set(['main-run', 'artist-run']),
            id,
          ),
      })[0];
      const denied = await tool.execute('guessed', { assetId: randomUUID() });
      assert((denied.details as any).failed);
      assert.equal(calls, 0);
      const first = await tool.execute('inspect', { assetId });
      assert(!(first.details as any).failed, JSON.stringify(first.content));
      const value = JSON.parse(first.content.find((p) => p.type === 'text')!.text);
      assert.equal(value.assessmentScope, 'video-samples-diagnostic-only');
      assert.equal(value.wholeGameAcceptance, false);
      assert.equal(value.audioAnalyzed, false);
      const sample = value.attachment.sample;
      assert.equal(sample.sourceSha256, createHash('sha256').update(source).digest('hex'));
      assert.equal(sample.durationSeconds, 2);
      assert.equal(sample.frames.length, 5);
      assert.equal(sample.frames[0].seconds, 0);
      assert(sample.frames.at(-1).seconds >= 1.8);
      assert(
        sample.frames.some((f: any) => f.seconds !== f.requestedSeconds),
        'decode PTS must be retained instead of relabeling seeks',
      );
      assert(
        new Set(sample.frames.map((f: any) => f.sha256)).size > 1,
        'motion samples must contain distinct actual pixels',
      );
      const result = await api.perception.wait(scope.ownerId, value.id, 5);
      assert.equal(result.status, 'completed');
      assert.equal(result.purpose, 'vision');
      assert.equal(result.sourceVersion, asset.sha256);
      assert.equal(result.inputManifest.length, 5);
      assert.equal(wire.model, 'doubao-seed-evolving');
      assert.doesNotMatch(tool.description, /命中|收势|游戏/u);
      assert.doesNotMatch(JSON.stringify(wire.messages), /角色动作|命中|游戏|战斗|试玩/u);
      assert.match(JSON.stringify(wire.messages), /实际采样时间/u);
      assert.equal(wire.messages[1].content.filter((p: any) => p.type === 'image_url').length, 5);
      for (const [index, frame] of result.inputManifest.entries()) {
        assert.equal(frame.seconds, sample.frames[index].seconds);
        assert.equal(frame.sha256, sample.frames[index].sha256);
      }
      const again = await tool.execute('same-inspection', { assetId });
      assert.equal(JSON.parse(again.content.find((p) => p.type === 'text')!.text).id, value.id);
      assert.equal(calls, 1);
      dropSubmit = true;
      const input = { assetId, question: 'Inspect sampled motion and background again' };
      await assert.rejects(service.inspect(scope, input));
      const lost = api.store.list<any>('perception-job', scope.ownerId).at(-1);
      await api.perception.wait(scope.ownerId, lost.id, 5);
      const recovered = (await service.inspect({ ...scope, runId: 'later-run' }, input)) as any;
      assert.equal(recovered.id, lost.id);
      assert.equal(calls, 2, 'lost acknowledgement never resubmits');
      const broken = await upload('broken.mp4', 'video/mp4', Buffer.from('not a video'));
      await assert.rejects(service.inspect(scope, { assetId: broken.id }));
      assert.equal(calls, 2, 'decode failures must not submit a paid request');
      const downloaded = await fetch(api.app.listeningOrigin + `/api/assets/${assetId}/download`, {
        headers: { authorization: 'Bearer ' + login.token },
      });
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), source);

      await runMediaProcess(executor, decoder, root, [
        '-y', '-i', 'animation.mp4', '-vf', 'hflip', '-an', '-c:v', 'libx264', 'reference.mp4',
      ]);
      const original = await readFile(join(root, 'reference.mp4'));
      const ref = await references.upload(scope.ownerId, scope.projectId, 'reference.mp4', 'video/mp4',
        (async function* () { yield original; })());
      assert.equal((await references.wait(scope.ownerId, ref.id)).status, 'ready');
      const observed = await references.analyze(
        scope.ownerId, scope.projectId, ref.id, 'vision', scope.token, scope.sessionId, scope.runId,
        undefined, { startSeconds: 0.25, durationSeconds: 1.25, frameCount: 6, focus: 'test motion' },
      );
      assert('frameSelection' in observed);
      assert.equal((await api.perception.wait(scope.ownerId, observed.id, 5)).status, 'completed');
      const observedSelection = observed.frameSelection as { referenceId: string; windowIntentId: string };
      const referenceWindow = attachmentMotionReferenceSelection.parse({
        referenceId: observedSelection.referenceId, windowIntentId: observedSelection.windowIntentId,
      });
      const { referenceId, windowIntentId } = referenceWindow;
      const pairedTool = createConversationAttachmentTools({
        ...scope, service, allowed: ['analyze_attachment'], assetIds: new Set([assetId]),
        readMotionReference: (selection, signal) => references.attachmentMotionReference(
          scope.ownerId, scope.projectId, selection, signal,
        ),
      })[0];
      await assert.rejects(references.attachmentMotionReference(scope.ownerId, 'other-project', referenceWindow));
      assert((await pairedTool.execute('mixed', { assetId, referenceAssetId: assetId, referenceWindow })).details.failed);
      assert.equal(calls, 3, 'invalid selection did not submit an additional job');
      const pairedInput = { assetId, referenceWindow };
      dropSubmit = true;
      assert((await pairedTool.execute('lost-pair', pairedInput)).details.failed);
      const pairId = api.store.list<any>('perception-job', scope.ownerId).at(-1).id;
      const pair = await api.perception.wait(scope.ownerId, pairId, 5);
      assert.equal(pair.status, 'completed');
      assert.match(JSON.stringify(wire.messages), /命中和收势/u);
      assert.equal(pair.referenceVersion, ref.sha256);
      assert.equal(pair.sourceVersion, asset.sha256);
      assert.notEqual(pair.sourceVersion, pair.referenceVersion);
      assert.equal(pair.inputManifest.length, 9);
      const selected = await references.attachmentMotionReference(scope.ownerId, scope.projectId, referenceWindow);
      assert.deepEqual(pair.inputManifest.slice(0, 4).map(({ id, seconds, sha256 }) => ({ id, seconds, sha256 })),
        selected.frames.map(({ id, seconds, bytes }) => ({ id, seconds, sha256: createHash('sha256').update(bytes).digest('hex') })));
      const againPair = await pairedTool.execute('recover-pair', pairedInput);
      const pairValue = JSON.parse(againPair.content.find((p) => p.type === 'text')!.text);
      assert.equal(pairValue.id, pair.id, JSON.stringify(pairValue));
      assert.equal(pairValue.assessmentScope, 'paired-video-samples-diagnostic-only');
      assert.equal(pairValue.wholeGameAcceptance, false);
      assert.deepEqual(pairValue.referenceMotion, selected.binding);
      assert.equal(calls, 4, 'lost comparison acknowledgement does not resubmit');
      const focusedInput = {
        ...pairedInput,
        candidateWindow: { startSeconds: 0.8, durationSeconds: 0.7, frameCount: 4 },
      };
      const focusedResult = await pairedTool.execute('focus-candidate', focusedInput);
      assert(!focusedResult.details.failed, JSON.stringify(focusedResult.content));
      const focused = JSON.parse(focusedResult.content.find((p) => p.type === 'text')!.text);
      assert.notEqual(focused.id, pairId);
      const focusedJob = await api.perception.wait(scope.ownerId, focused.id, 5);
      assert.equal(focusedJob.status, 'completed');
      assert.deepEqual(focusedJob.inputManifest.slice(0, 4), pair.inputManifest.slice(0, 4));
      const focusedFrames = focusedJob.inputManifest.slice(4);
      assert(focusedFrames.length >= 2 && focusedFrames.length <= 4);
      assert(focusedFrames.every((frame) => frame.seconds >= 0.8 && frame.seconds <= 1.5));
      const againFocused = await pairedTool.execute('read-focus', focusedInput);
      const againValue = JSON.parse(againFocused.content.find((p) => p.type === 'text')!.text);
      assert.equal(againValue.id, focused.id);
      assert.deepEqual(againValue.candidateWindow, focusedInput.candidateWindow);
      assert.equal(calls, 5, 'the same focused review uses its original request receipt');
      const ownerHash = createHash('sha256').update(scope.ownerId).digest('hex');
      await writeFile(join(root, 'reference-media', ownerHash, referenceId, 'motion-windows', windowIntentId, 'frame-5.jpg'), 'changed');
      assert((await pairedTool.execute('changed-reference', pairedInput)).details.failed);
      assert.equal(calls, 5, 'changed reference bytes did not submit a job');
      const archive = await upload('archive.mp4', 'video/mp4', original);
      assetId = archive.id;
      const historical = await service.inspect(scope, {
        assetId, question: '按实际采样时间检查角色动作相位、身份一致性、背景均匀性、特效与触边情况，区分观察和未知。',
      });
      assert(historical && typeof historical === 'object' && 'id' in historical && typeof historical.id === 'string');
      assert.equal((await api.perception.wait(scope.ownerId, historical.id, 5)).status, 'completed');
      const reused = await service.inspect(scope, { assetId });
      assert(reused && typeof reused === 'object' && 'id' in reused);
      assert.equal(reused.id, historical.id, 'the new default retains an existing default video receipt');
      assert.equal(calls, 6, 'changing the default prompt does not bill for the same video twice');
    } finally {
      await service.close();
      await references.close();
      await executor.close();
      await api.app.close();
      store.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
