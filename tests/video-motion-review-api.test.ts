import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { inspectEvidenceMp4 } from '../packages/shared/video-evidence.ts';
import { motionFixture, motionReply, motionSha } from './video-motion-review-fixture.ts';

test('authenticated motion API binds real dual MP4 bytes, preserves corrections and rejects truncated or promoted verdicts',
  { timeout: 60000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lm-video-motion-api-'));
    const executor = new IsolatedExecutor(root);
    t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
    assert((await executor.ready()).available);
    const binary = await detectFfmpeg(); assert(binary);
    await runMediaProcess(executor, binary, root, [
      '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=30:duration=1', '-an',
      '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-use_editlist', '0', 'fixture.mp4',
    ], undefined, 30000);
    const bytes = await readFile(join(root, 'fixture.mp4')), measured = inspectEvidenceMp4(bytes);
    const manifest = ['actual-video', 'reference-video'].map((id, i) => ({
      id, kind: 'video' as const, sha256: motionSha(bytes), bytes: bytes.length,
      seconds: i ? 9 : 2, durationSeconds: measured.durationSeconds,
      video: { codec: measured.codec, width: measured.width, height: measured.height,
        frameCount: measured.frameCount, modelSamplingFps: 5,
        timelineSha256: motionSha(JSON.stringify(measured.frameSeconds)), audioCaptured: false as const },
    }));
    const { context, job: identity } = motionFixture(manifest);
    let variant = 'revise';
    const calls: any[] = [];
    const upstream = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); calls.push(body);
      const review: any = motionReply(context);
      if (variant === 'revise') {
        review.decision = 'revise';
        review.criteria[1].status = 'different';
        review.criteria[1].reason = 'Protocol fixture: release pose differs';
        review.criteria[1].correction = 'Fix release pose; retain body root and separate effect.';
        review.criteria[5].status = 'uncertain';
        review.criteria[5].actual[0].visibility = 'not-sampled';
        review.criteria[5].reason = 'Exact impact frame not sampled.';
        review.uncertainties = ['Exact impact frame not sampled.'];
      }
      if (variant === 'outside') review.criteria[1].actual[0].endSeconds = 99;
      const output = { summary: 'Explicit unbilled protocol fixture; no real visual judgement.',
        observations: [], unknowns: ['No real model invoked.'],
        ...(variant === 'missing-verdict' ? {} : { videoMotionReview: review }) };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ finish_reason: variant === 'truncated' ? 'length' : 'stop',
          message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    t.after(async () => {
      upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    });
    const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-motion-protocol',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
    t.after(() => api.app.close());
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const input = () => ({
      requestId: crypto.randomUUID(), projectId: context.projectId, sessionId: context.sessionId,
      runId: identity.runId, purpose: 'vision', question: 'Compare supplied bounded video phases',
      sourceVersion: context.sourceVersion, referenceVersion: context.referenceVersion,
      videos: manifest.map(m => ({ id: m.id, offsetSeconds: m.seconds, durationSeconds: m.durationSeconds,
        mime: 'video/mp4', fps: m.video.modelSamplingFps, data: bytes.toString('base64') })),
      videoMotionReview: context,
    });
    const payload = input();
    const first = await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload });
    assert.equal(first.statusCode, 202, first.body);
    await api.perception.wait(owner, first.json().id, 5);
    const original = api.perception.get(owner, first.json().id);
    assert.equal(original.status, 'completed', JSON.stringify(original));
    assert.equal(original.result?.videoMotionReview?.decision, 'revise');
    assert.equal(original.result?.videoMotionReview?.criteria[1].actual[0].startSeconds, 2);
    assert.equal(original.result?.videoMotionReview?.criteria[1].reference[0].startSeconds, 9);
    assert.equal(original.result?.videoMotionReview?.criteria[5].status, 'uncertain');
    assert.equal(original.videoMotionReview?.contextSha256, motionSha(JSON.stringify(context)));
    assert.equal(original.visualScore, undefined);
    assert(calls[0].messages[0].content.includes('sampled-visible-phases-only'));
    assert.equal(calls[0].max_tokens, 4096);
    const parts = calls[0].messages[1].content;
    assert.equal(parts.filter((p: any) => p.type === 'video_url').length, 2);
    assert.equal(parts.filter((p: any) => p.type === 'input_audio').length, 0);
    for (const p of parts.filter((p: any) => p.type === 'video_url')) {
      assert.equal(motionSha(Buffer.from(p.video_url.url.split(',')[1], 'base64')), motionSha(bytes));
      assert.equal(p.video_url.fps, 5);
    }
    const archive = api.store.get('perception-response', original.id, owner);
    const repeated = await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload });
    assert.equal(repeated.json().id, original.id); assert.equal(calls.length, 1);
    for (const mode of ['matched', 'missing-verdict', 'outside', 'truncated', 'ordinary']) {
      variant = mode;
      const data: any = input();
      if (mode === 'ordinary') delete data.videoMotionReview;
      const response = await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload: data });
      assert.equal(response.statusCode, 202, response.body);
      await api.perception.wait(owner, response.json().id, 5);
      const job = api.perception.get(owner, response.json().id);
      assert.equal(job.status, mode === 'matched' ? 'completed' : 'failed', JSON.stringify(job));
      if (mode === 'truncated') assert.throws(() => api.perception.revalidate(owner, job.id), /完整/);
      if (mode !== 'matched') assert.equal(job.result, undefined);
    }
    const count = calls.length;
    for (const change of [
      (p: any) => p.videos.pop(),
      (p: any) => p.videoMotionReview.actual.sha256 = motionSha('foreign-video'),
      (p: any) => p.videoMotionReview.actual.video.modelSamplingFps = 4,
      (p: any) => p.videoMotionReview.actual.offsetSeconds = 3,
      (p: any) => p.videoMotionReview.actual.durationSeconds = 2,
      (p: any) => p.videoMotionReview.sessionId = crypto.randomUUID(),
      (p: any) => p.videoMotionReview.referenceVersion = motionSha('foreign-reference'),
      (p: any) => p.videoMotionReview.clipId = 'native-video',
    ]) {
      const data = structuredClone(input()); change(data);
      const response = await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload: data });
      assert.equal(response.statusCode, 400, response.body);
    }
    assert.equal(calls.length, count, 'unbound inputs never reach a provider');
    assert.deepEqual(api.store.get('perception-response', original.id, owner), archive);
  });
