// Native upload/decoder, API job, Pi/SSE and report; diagnostic video and
// loopback providers only. This never produces a game or fidelity verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { inspectEvidenceMp4 } from '../packages/shared/video-evidence.ts';
import { videoObservationIntentSchema, matchesVideoObservationReceipt } from '../apps/agent/video-observation.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any) => typeof v === 'string' ? v : JSON.stringify(v);
test('native original continuous video retains reference source in actual Main wires and no-tool report',
  { skip: process.platform !== 'darwin', timeout: 60000 }, async () => {
    const frozenRoot = process.env.LIGHTMAO_REFERENCE_VIDEO_NATIVE_RUNTIME_ROOT;
    const frozenSha = process.env.LIGHTMAO_REFERENCE_VIDEO_NATIVE_RUNTIME_SHA256;
    assert.equal(!!frozenRoot, !!frozenSha, 'frozen video fixture requires its exact runtime hash');
    const frozen = frozenRoot ? await loadReferenceRuntime(frozenRoot, frozenSha) : undefined;
    const dir = await mkdtemp('/tmp/lightmao-native-reference-video-');
    const executor = new IsolatedExecutor(join(dir, 'generator'));
    assert.equal((await executor.ready()).available, true);
    const binary = await detectFfmpeg();
    assert(binary, 'Native video fixture requires the actual available FFmpeg');
    try {
      await runMediaProcess(executor, binary, dir, [
        '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=10',
        '-t', '3', '-an', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p',
        '-use_editlist', '0', '-movflags', '+faststart', 'original.mp4',
      ]);
    } finally { await executor.close(); }
    const video = await readFile(join(dir, 'original.mp4'));
    const nativeVideo = inspectEvidenceMp4(video);
    assert(nativeVideo.frameCount >= 29);
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let held: ServerResponse | undefined, referenceId = '', owner = '', phase = 1, count = 0;
    let nativeJob: PerceptionJob | undefined;
    const wires: { raw: string; body: any; phase: number; report: boolean }[] = [];
    const gatewayWires: { raw: string; body: any }[] = [];
    const videoWires: { raw: string; body: any }[] = [], errors: string[] = [];
    const reportInboxes: any[] = [], mainInboxes: any[] = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        if (body.messages?.some((m: any) => Array.isArray(m.content) &&
          m.content.some((p: any) => p.type === 'video_url'))) {
          videoWires.push({ raw, body });
          assert.equal(videoWires.length, 1, 'The original continuous video analysis must not be resubmitted');
          held = res;
          return;
        }
        if (body.stream === false) {
          assert(body.messages.some((m: any) => text(m.content).includes('<review_snapshot')));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: JSON.stringify({
              action: 'continue', summary: '保留原任务，读取原片连续视频回执。',
              newAttempts: [{ hypothesis: '异步视频结果已完成，后续请求应收到原始身份。',
                steps: ['读取现有目录与原始回执。'], successSignal: '后续请求保留同一视频回执。' }],
              completionAssessment: { status: 'not_ready', explanation: '没有游戏验收证据。',
                missingEvidence: ['实际游戏'] },
            }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }));
          return;
        }
        assert.equal(body.stream, true);
        const report = body.messages.some((m: any) => m.role === 'system' &&
          text(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'));
        wires.push({ raw, body, phase, report });
        if (phase === 2) {
          assert(nativeJob);
          const inbox = report
            ? body.messages.map((m: any) => {
              try { return JSON.parse(text(m.content)); } catch { return undefined; }
            }).find((m: any) => m?.protocol === 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1')
              ?.receipt.perceptionResultInbox
            : body.messages.filter((m: any) => m.role === 'system')
              .flatMap((m: any) => text(m.content).split('\n')).map((line: string) => {
                try { return JSON.parse(line); } catch { return undefined; }
              }).find((v: any) => v?.protocol === 'perception-result-inbox-v1');
          assert(inbox, 'The actual Main gateway must contain the original video inbox');
          if (report) {
            assert.equal(body.tools?.length ?? 0, 0);
            reportInboxes.push(inbox);
          } else mainInboxes.push(inbox);
          const item = inbox.items.find((i: any) => i.nativeJobId === nativeJob!.id);
          assert(item, 'The same completed original video UUID must reach Main and its report');
          assert.equal(item.status, 'completed');
          assert.equal(item.sourceRelation, 'reference_bytes');
          assert.equal(item.referenceId, referenceId);
          assert.equal(item.sourceVersion, nativeJob.sourceVersion);
          assert.equal(item.terminalUpdatedAt, nativeJob.updatedAt);
          assert.equal(item.originalSubmission.intentKind, 'video-observation-intent');
          assert.equal(inbox.grantsAcceptance, false);
          assert.equal(inbox.grantsPermissions, false);
        }
        const calls = report ? [] : [{
          index: 0, id: 'native-original-video-' + phase + '-' + (++count), type: 'function',
          function: {
            name: phase === 1 && count === 1 ? 'analyze_reference' : 'list_files',
            arguments: JSON.stringify(phase === 1 && count === 1 ? {
              referenceId, purpose: 'vision',
              videoWindow: { startSeconds: 0, durationSeconds: 2, fps: 5,
                focus: 'Describe the actual diagnostic color-grid motion' },
            } : { path: '.' }),
          },
        }];
        const delta = report ? { role: 'assistant', content: JSON.stringify({
          summary: phase === 1 ? '原片连续视频观察已提交；没有游戏验收证据。' :
            '同一原片视频回执已到达；实际游戏和影音一致性尚未验收。',
        }) } : { role: 'assistant', tool_calls: calls };
        const frame = (value: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-native-reference-video', choices: [{ index: 0, delta: value, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 60, total_tokens: 1060 } } : {}),
        }) + '\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(frame(delta, null) + frame({}, report ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n');
      } catch (e) {
        errors.push(String(e));
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    try {
      const base = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port;
      api = await ((frozen?.createApi ?? createApi) as typeof createApi)({
        dataDir: join(dir, 'api'), demo: true, arkKey: 'unbilled-original-video-fixture',
        arkBase: base, permissionMode: 'full' });
      api.app.addHook('preParsing', (req, _reply, payload, done) => {
        if (req.url === '/api/v1/chat/completions') {
          const chunks: Buffer[] = [];
          payload.on('data', chunk => chunks.push(Buffer.from(chunk)));
          payload.on('end', () => {
            const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
            if (body.stream === true) gatewayWires.push({ raw, body });
          });
        }
        done(null, payload);
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      local = await ((frozen?.createLocalAgent ?? createLocalAgent) as typeof createLocalAgent)({
        dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
      await local.app.listen({ host: '127.0.0.1', port: 0 });
      const call = async (url: string, payload?: object) => {
        const r = await local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      };
      const until = async (check: () => boolean) => {
        const deadline = Date.now() + 22000;
        while (!check() && !errors.length && Date.now() < deadline)
          await new Promise<void>(done => setTimeout(done, 20));
        assert.deepEqual(errors, []);
        assert(check(), JSON.stringify({ count, phase, mainInboxes, reportInboxes }));
      };
      await call('/local/bootstrap');
      const project = await call('/local/projects', { name: 'Native original video fixture', engine: 'Web' });
      const form = new FormData();
      form.append('file', new Blob([video], { type: 'video/mp4' }), 'native-original.mp4');
      const uploaded = await fetch(local.app.listeningOrigin + '/local/projects/' + project.id + '/references',
        { method: 'POST', headers, body: form });
      assert.equal(uploaded.status, 202);
      referenceId = (await uploaded.json() as ReferenceMedia).id;
      await until(() => local!.store.get<ReferenceMedia>('reference-media', referenceId, owner)?.status === 'ready');
      assert.equal(local.store.get<ReferenceMedia>('reference-media', referenceId, owner)!.sha256, sha(video));
      const session = await call('/local/sessions', { projectId: project.id });
      const first = await call('/local/sessions/' + session.id + '/runs', {
        prompt: '建立原片连续视频观察任务，并查看现有目录，保留未验收事项。',
        mode: 'ark', workMode: 'goal', goalOptions: { evidencePolicy: 'playtest', visualMinScore: 90 },
        referenceIds: [referenceId],
      });
      await until(() => local!.store.get<Run>('run', first.id, owner)?.status !== 'running');
      assert(held);
      const intent = videoObservationIntentSchema.parse(local.store.list('video-observation-intent', owner)[0]);
      assert.equal(intent.mode, 'reference');
      const queued = api.store.get<PerceptionJob>('perception-job', intent.jobId!, owner)!;
      assert(['queued', 'running'].includes(queued.status));
      assert.equal(matchesVideoObservationReceipt(queued, intent), true);
      const original = local.store.list<ToolDetail>('tool-detail', owner)
        .find(d => d.runId === first.id && d.name === 'analyze_reference')!;
      assert(original && !original.isError && original.state === 'completed');
      const archive = local.store.get<{ text: string }>('tool-payload', original.id, owner)!;
      assert.equal(sha(archive.text), original.sha256);
      const originalResult = JSON.parse(JSON.parse(archive.text).result.content[0].text);
      assert(['queued', 'running'].includes(originalResult.job.status));
      assert.equal(originalResult.job.id, queued.id);
      const originalIntent = JSON.stringify(local.store.get('video-observation-intent', intent.id, owner));
      const goal = local.workflows.goal(owner, session.id)!;
      const contractId = `${goal.id}:v${goal.contractVersion}`;
      const contract = local.store.get<any>('goal-contract', contractId, owner)!;
      assert(contract);
      held.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          summary: 'The actual bounded synthetic grid is visible.',
          observations: [{ evidenceId: 'reference-video', text: 'A moving diagnostic color grid',
            confidence: 0.9, timeBasis: 'source-absolute', startSeconds: 0, endSeconds: 1.6 }],
          unknowns: ['No game content or sound is evaluated.'],
        }) } }], usage: { total_tokens: 20 },
      }));
      await until(() => api!.store.get<PerceptionJob>('perception-job', intent.jobId!, owner)?.status === 'completed');
      nativeJob = api.store.get<PerceptionJob>('perception-job', intent.jobId!, owner)!;
      assert.equal(matchesVideoObservationReceipt(nativeJob, intent), true);
      const videoPart = videoWires[0].body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
        .find((p: any) => p.type === 'video_url');
      const decoded = Buffer.from(videoPart.video_url.url.split(',')[1], 'base64');
      assert.equal(sha(decoded), intent.expectedManifest[0].sha256);
      assert.equal(decoded.length, intent.expectedManifest[0].bytes);
      assert.equal(inspectEvidenceMp4(decoded).frameCount, intent.expectedManifest[0].video.frameCount);
      phase = 2; count = 0;
      await local.tick();
      await until(() => local!.workflows.goal(owner, session.id)?.status === 'active');
      const continued = await call('/local/sessions/' + session.id + '/runs', {
        prompt: '继续', mode: 'ark', workMode: 'goal', referenceIds: [referenceId],
      });
      assert.notEqual(continued.id, first.id);
      assert.equal(continued.goalId, goal.id);
      await until(() => reportInboxes.length > 0 && local!.store.get<Run>('run', continued.id, owner)?.status !== 'running');
      assert.equal(mainInboxes.length, 4);
      assert.equal(reportInboxes.length, 1);
      assert.equal(videoWires.length, 1);
      assert.equal(api.store.list('perception-job', owner).length, 1);
      assert.equal(JSON.stringify(local.store.get('video-observation-intent', intent.id, owner)), originalIntent);
      assert.equal(local.store.get<{ text: string }>('tool-payload', original.id, owner)!.text, archive.text);
      assert.deepEqual(local.store.get('goal-contract', contractId, owner), contract);
      assert.equal(local.workflows.goal(owner, session.id)?.contractHash, goal.contractHash);
      for (const kind of ['generation', 'playtest', 'visual-assessment', 'goal-completion-candidate'])
        assert.equal(local.store.list(kind, owner).length + api.store.list(kind, owner).length, 0);
      assert.notEqual(local.workflows.goal(owner, session.id)?.status, 'completed');
      assert.equal(gatewayWires.length, wires.length);
      const allEvents = local.store.list<TraceEvent>('trace-event', owner);
      for (const wire of gatewayWires) {
        const event = allEvents.find(e => e.kind === 'model.request' && e.payloadRef &&
          JSON.stringify(JSON.parse(local!.store.get<{ text: string }>('trace-payload', e.payloadRef, owner)!.text)) === wire.raw);
        assert(event);
        const { hash, ...body } = event;
        assert.equal(hash, sha(JSON.stringify(body)));
        const payload: { text: string; sha256: string } =
          local.store.get<{ text: string; sha256: string }>('trace-payload', event.payloadRef!, owner)!;
        assert.equal(sha(payload.text), payload.sha256);
        assert.equal(event.payloadSha256, payload.sha256);
        const transport = allEvents.find(e => e.kind === 'model.http_request' && e.spanId === event.spanId)!;
        assert(transport);
        const actual = local.traces.payloadValue(owner, transport.traceId, transport.payloadRef!) as any;
        assert.equal(actual.requestBody.sha256, sha(wire.raw));
        assert.equal(actual.requestBody.bytes, Buffer.byteLength(wire.raw));
      }
      const exitAuthentication = frozenRoot ? await authenticateReferenceRuntime(frozenRoot, frozenSha) : null;
      if (process.env.LIGHTMAO_REFERENCE_VIDEO_NATIVE_REPORT)
        await writeFile(process.env.LIGHTMAO_REFERENCE_VIDEO_NATIVE_REPORT, JSON.stringify({
          protocol: 'native-reference-video-inbox-v1', dir, verified: true,
          runtime: frozen?.identity ?? { mode: 'source' }, exitAuthentication,
          firstRunId: first.id, secondRunId: continued.id, nativeJob, intent,
          originalVideoSha256: sha(video), originalArchiveSha256: original.sha256,
          generator: binary, nativeVideo, wires, gatewayWires, videoWires, mainInboxes, reportInboxes,
          providerVideoRequests: 1, originalRecordsUnchanged: true, grantsAcceptance: false,
          fullGoalComplete: false,
        }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ proof: 'native-reference-video-inbox',
        providerVideoRequests: 1, mainRequests: mainInboxes.length,
        reports: reportInboxes.length, authenticatedWires: gatewayWires.length, grantsAcceptance: false }));
    } finally {
      if (local) await local.app.close();
      if (api) await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      if (!process.env.LIGHTMAO_REFERENCE_VIDEO_NATIVE_REPORT) await rm(dir, { recursive: true, force: true });
    }
  });
