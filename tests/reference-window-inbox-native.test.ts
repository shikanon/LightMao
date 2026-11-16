// Real upload, decoder, API job, Pi/SSE, trace and no-tool report; loopback
// providers only. This fixture never produces a game or fidelity verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { referenceWindowObservationIntentSchema, matchesReferenceWindowReceipt } from '../apps/agent/reference-window-contract.ts';
import { audioReferenceWindowSchema } from '../packages/shared/reference-audio-selection.ts';
import { snapshotGameContractAudioEvidence, verifyGameContractAudioEvidence } from '../apps/agent/game-contract-audio-evidence.ts';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any) => typeof v === 'string' ? v : JSON.stringify(v);
const summary = '原始音轨窗口已完成分析；游戏玩法、画面、连续音轨尚未验收。';
const nativeSource = process.env.LIGHTMAO_REFERENCE_WINDOW_NATIVE_SOURCE;
test('native reference window original queued audio reaches next Main wire and report through authenticated GET' +
  (nativeSource ? ' with exact original PTS and frame-order selection' : ''),
  { timeout: 100000 }, async () => {
    const frozenRoot = process.env.LIGHTMAO_REFERENCE_WINDOW_NATIVE_RUNTIME_ROOT;
    const frozenSha = process.env.LIGHTMAO_REFERENCE_WINDOW_NATIVE_RUNTIME_SHA256;
    assert.equal(!!frozenRoot, !!frozenSha, 'frozen window fixture requires its exact runtime hash');
    const frozen = frozenRoot ? await loadReferenceRuntime(frozenRoot, frozenSha) : undefined;
    const dir = await mkdtemp('/tmp/lightmao-native-reference-window-');
    const wav = Buffer.alloc(44 + 24000 * 2 * 3);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
    wav.writeUInt32LE(wav.length - 44, 40);
    for (let i = 0; i < 72000; i++) wav.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), 44 + i * 2);
    // An existing recording is read only and imported through a new public
    // account/project. Its original job and original databases are never used
    // as this new local protocol fixture's submission or Goal identity.
    const source = nativeSource ? await readFile(nativeSource) : wav;
    let audioWindow: any = { startSeconds: 1.2, durationSeconds: 0.6, focus: 'Describe the actual bounded tone' };
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let held: ServerResponse | undefined, referenceId = '', owner = '', phase = 1, count = 0;
    let nativeJob: PerceptionJob | undefined;
    const wires: { raw: string; body: any; phase: number; report: boolean }[] = [];
    const gatewayWires: { raw: string; body: any }[] = [];
    const audioWires: { raw: string; body: any }[] = [], errors: string[] = [];
    const reportInboxes: any[] = [], mainInboxes: any[] = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        if (body.messages?.some((m: any) => Array.isArray(m.content) &&
          m.content.some((p: any) => p.type === 'input_audio'))) {
          audioWires.push({ raw, body });
          assert.equal(audioWires.length, 1, 'No second audio generation or analysis is authorized');
          held = res;
          return;
        }
        if (body.stream === false) {
          assert(body.messages.some((m: any) => text(m.content).includes('<review_snapshot')));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: JSON.stringify({
              action: 'continue', summary: '保留原目标和原任务，检查后续音轨状态。',
              newAttempts: [{ hypothesis: '原异步音轨结果已完成，可继续读取原始身份。',
                steps: ['读取现有状态并保留未验收事项。'], successSignal: '后续请求包含原完成回执。' }],
              completionAssessment: { status: 'not_ready', explanation: '尚无完整游戏证据。', missingEvidence: ['实际游戏'] },
            }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }));
          return;
        }
        assert.equal(body.stream, true);
        const report = body.messages.some((m: any) => m.role === 'system' &&
          text(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'));
        wires.push({ raw, body, phase, report });
        if (nativeSource && phase === 1 && !report && count === 1) {
          const preceding = body.messages.find((m: any) =>
            m.role === 'tool' && m.tool_call_id === 'native-window-1-1');
          assert(preceding, 'Exact selection must come from actual Main-visible tool output');
          const page = JSON.parse(text(preceding.content).split('\n')[1]);
          assert(page.selections?.length);
          audioWindow = audioReferenceWindowSchema.parse(page.selections[0]);
          assert('native' in audioWindow);
          assert.equal(audioWindow.native.sampleRate, 44100);
          assert((audioWindow.native.endPtsSample - audioWindow.native.startPtsSample) / 44100 < .1);
        }
        if (phase >= 2) {
          assert(nativeJob);
          let inbox: any;
          if (report) {
            assert.equal(body.tools?.length ?? 0, 0);
            inbox = body.messages.map((m: any) => {
              try { return JSON.parse(text(m.content)); } catch { return undefined; }
            }).find((m: any) => m?.protocol === 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1')
              ?.receipt.perceptionResultInbox;
            reportInboxes.push(inbox);
          } else {
            inbox = body.messages.filter((m: any) => m.role === 'system')
              .flatMap((m: any) => text(m.content).split('\n')).map((line: string) => {
                try { return JSON.parse(line); } catch { return undefined; }
              }).find((v: any) => v?.protocol === 'perception-result-inbox-v1');
            assert(inbox, 'Actual gateway messages must include the automatic inbox');
            mainInboxes.push(inbox);
          }
          const item = inbox?.items.find((i: any) => i.nativeJobId === nativeJob!.id);
          assert(item, 'Main and its no-tool report must receive the original native UUID: ' +
            JSON.stringify({ phase, report, inbox,
              observations: local!.store.list<TraceEvent>('trace-event', owner)
                .filter(e => e.kind.startsWith('goal.perception_result.')).map(e => ({
                  kind: e.kind, value: local!.traces.payloadValue(owner, e.traceId, e.payloadRef!),
                })),
              runs: local!.store.list<Run>('run', owner).map(r => ({
                id: r.id, goalId: r.goalId, referenceIds: r.referenceIds,
              })),
            }));
          assert.equal(item.status, phase === 3 ? 'unknown' : 'completed');
          assert.equal(item.sourceRelation, 'reference_bytes');
          assert.equal(item.referenceId, referenceId);
          assert.equal(item.sourceVersion, nativeJob.sourceVersion);
          assert.equal(item.terminalUpdatedAt, phase === 3 ? undefined : nativeJob.updatedAt);
          assert.equal(inbox.grantsAcceptance, false);
          assert.equal(inbox.grantsPermissions, false);
        }
        const analyze = phase === 1 && count === (nativeSource ? 1 : 0);
        const select = nativeSource && phase === 1 && count === 0;
        const calls = report ? [] : [{
          index: 0, id: 'native-window-' + phase + '-' + (++count), type: 'function',
          function: {
            name: select ? 'list_references' : analyze ? 'analyze_reference' : 'list_files',
            arguments: JSON.stringify(select ? {
              referenceId, view: 'audio_timeline', timelineView: 'segments', offset: 0, limit: 16,
            } : analyze ? {
              referenceId, purpose: 'audio',
              audioWindow,
            } : { path: '.' }),
          },
        }];
        if (analyze)
          assert(body.tools.some((t: any) => t.function.name === 'analyze_reference'));
        const delta = report ? { role: 'assistant', content: JSON.stringify({
          summary: phase === 1 ? '原始音轨窗口已提交，尚在排队；没有游戏验收证据。' :
            phase === 3 ? '原始音轨任务状态未知，保留原身份和全部未验收事项。' : summary,
        }) }
          : { role: 'assistant', tool_calls: calls };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-native-window', choices: [{ index: 0, delta, finish_reason: finish }],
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
      api = await ((frozen?.createApi ?? createApi) as typeof createApi)({ dataDir: join(dir, 'api'), demo: true,
        arkKey: 'unbilled-reference-window-fixture', arkBase: base, permissionMode: 'full' });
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
        assert(check(), JSON.stringify({ count, phase, reportInboxes, mainInboxes,
          runs: local!.store.list<Run>('run', owner).map(r => ({ status: r.status, error: r.error })) }));
      };
      await call('/local/bootstrap');
      const project = await call('/local/projects', { name: 'Native reference window fixture', engine: 'Web' });
      const form = new FormData();
      form.append('file', new Blob([source], { type: nativeSource ? 'application/octet-stream' : 'audio/wav' }),
        nativeSource ? 'native-original.nut' : 'native-original.wav');
      const uploaded = await fetch(local.app.listeningOrigin + '/local/projects/' + project.id + '/references',
        { method: 'POST', headers, body: form });
      assert.equal(uploaded.status, 202);
      referenceId = (await uploaded.json() as ReferenceMedia).id;
      await until(() => local!.store.get<ReferenceMedia>('reference-media', referenceId, owner)?.status === 'ready');
      const reference = local.store.get<ReferenceMedia>('reference-media', referenceId, owner)!;
      assert.equal(reference.sha256, sha(source));
      const session = await call('/local/sessions', { projectId: project.id });
      const first = await call('/local/sessions/' + session.id + '/runs', {
        prompt: '建立原始音轨窗口观察任务，并继续查看现有目录，保留所有未验收事项。',
        mode: 'ark', workMode: 'goal', goalOptions: { evidencePolicy: 'playtest', visualMinScore: 90 },
        referenceIds: [referenceId],
      });
      await until(() => local!.store.get<Run>('run', first.id, owner)?.status !== 'running');
      assert(held);
      const intent = referenceWindowObservationIntentSchema.parse(
        local.store.list('reference-window-observation-intent', owner)[0]);
      assert.equal(intent.purpose, 'audio');
      if (nativeSource && intent.purpose === 'audio') {
        assert.equal(intent.sample.pipelineVersion, 'reference-audio-window-v3-native-selection');
        assert.deepEqual(intent.sample.window, audioWindow);
      }
      const queued = api.store.get<PerceptionJob>('perception-job', intent.jobId!, owner)!;
      assert(queued);
      assert(['queued', 'running'].includes(queued.status));
      const original = local.store.list<ToolDetail>('tool-detail', owner).find(d => d.runId === first.id && d.name === 'analyze_reference')!;
      assert(original && !original.isError && original.state === 'completed');
      const archive = local.store.get<{ text: string }>('tool-payload', original.id, owner)!;
      assert.equal(sha(archive.text), original.sha256);
      const originalResult = JSON.parse(JSON.parse(archive.text).result.content[0].text);
      assert(['queued', 'running'].includes(originalResult.status));
      assert.equal(originalResult.id, queued.id);
      assert.equal(matchesReferenceWindowReceipt(queued, intent), true);
      const originalIntent = JSON.stringify(local.store.get('reference-window-observation-intent', intent.id, owner));
      const originalArchive = archive.text;
      const goal = local.workflows.goal(owner, session.id)!;
      const contractId = `${goal.id}:v${goal.contractVersion}`;
      const contract = local.store.get<any>('goal-contract', contractId, owner)!;
      assert(contract);
      assert.equal(contract.sha256, goal.contractHash);
      held.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ summary: 'The actual bounded reference tone is audible',
          observations: [{ evidenceId: 'reference-audio', text: 'A continuous tone', confidence: 1,
            startSeconds: intent.purpose === 'audio' ? intent.sample.audio.offsetSeconds : 0,
            endSeconds: intent.purpose === 'audio'
              ? intent.sample.audio.offsetSeconds + intent.sample.audio.durationSeconds : 1 }],
          unknowns: ['Full game unverified'] }) } }], usage: { total_tokens: 20 },
      }));
      await until(() => api!.store.get<PerceptionJob>('perception-job', intent.jobId!, owner)?.status === 'completed');
      nativeJob = api.store.get<PerceptionJob>('perception-job', intent.jobId!, owner)!;
      assert.equal(matchesReferenceWindowReceipt(nativeJob, intent), true);
      const audioPart = audioWires[0].body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
        .find((p: any) => p.type === 'input_audio');
      const decoded = Buffer.from(audioPart.input_audio.data, 'base64');
      assert.equal(sha(decoded), intent.purpose === 'audio' ? intent.sample.audio.sha256 : '');
      assert.equal(decoded.length, intent.purpose === 'audio' ? intent.sample.audio.bytes : 0);
      const audioEvidence = snapshotGameContractAudioEvidence(local.store, owner, reference,
        [{ ownerId: owner, job: nativeJob }]);
      assert.equal(audioEvidence.length, 1);
      assert.equal(audioEvidence[0].sourceRef.id, nativeJob.id);
      assert.equal(audioEvidence[0].grantsAcceptance, false);
      assert.equal(audioEvidence[0].coverage, 'submitted-audio-clips-only');
      assert.equal(verifyGameContractAudioEvidence(local.store, { owner, projectId: project.id },
        { kind: 'reference', id: referenceId, sha256: reference.sha256 }, audioEvidence[0]).length, 2);
      if (nativeSource) {
        assert.deepEqual(audioEvidence[0].window?.native, audioWindow.native);
        assert.equal(audioEvidence[0].clips[0].clock?.clock, 'decoded-frame-order');
        assert.equal(audioEvidence[0].clips[0].clock?.semanticSynchronization, 'unverified');
        for (const field of ['startPtsSample', 'endPtsSample', 'firstSample'] as const) {
          const changed = structuredClone(audioEvidence[0]);
          changed.window!.native![field]++;
          assert.throws(() => verifyGameContractAudioEvidence(local!.store,
            { owner, projectId: project.id },
            { kind: 'reference', id: referenceId, sha256: reference.sha256 }, changed),
          /provenance/u);
        }
      }
      phase = 2; count = 0;
      await local.tick();
      await until(() => local!.workflows.goal(owner, session.id)?.status === 'active');
      const continued = await call('/local/sessions/' + session.id + '/runs', {
        prompt: '继续',
        mode: 'ark', workMode: 'goal', referenceIds: [referenceId],
      });
      assert.notEqual(continued.id, first.id);
      assert.equal(continued.goalId, goal.id);
      assert(!continued.prompt.includes(nativeJob.id));
      await until(() => reportInboxes.length > 0 &&
        local!.store.get<Run>('run', continued.id, owner)?.status !== 'running');
      assert(mainInboxes.length > 0);
      const laterRuns: string[] = [];
      if (nativeSource) {
        const completedJob = structuredClone(nativeJob);
        const restart = async () => {
          await local!.app.close();
          local = await ((frozen?.createLocalAgent ?? createLocalAgent) as typeof createLocalAgent)({
            dataDir: join(dir, 'agent'), apiUrl: api!.app.listeningOrigin, tickMs: 3600000 });
          await local.app.listen({ host: '127.0.0.1', port: 0 });
        };
        for (const nextPhase of [3, 4]) {
          // Complete the ordinary independent review of the preceding Main
          // boundary while its backend is resolved. An unresolved external
          // task correctly holds that review; it is not an inbox failure.
          api.store.put('perception-job', owner, completedJob);
          await local!.tick();
          await until(() => local!.workflows.goal(owner, session.id)?.status === 'active');
          // Explicit local backend status transition, no new submission.
          // Keep the original completed job for exact restoration.
          api.store.put('perception-job', owner, nextPhase === 3 ? {
            ...completedJob, status: 'unknown', result: undefined, outputSha256: undefined,
          } : completedJob);
          assert.equal(snapshotGameContractAudioEvidence(local.store, owner, reference,
            [{ ownerId: owner, job: api.store.get<PerceptionJob>('perception-job', completedJob.id, owner)! }]).length,
          nextPhase === 3 ? 0 : 1);
          phase = nextPhase; count = 0;
          await restart();
          await call('/local/bootstrap');
          const resumed = await call('/local/sessions/' + session.id + '/goal/control', {
            action: 'resume', revision: local!.workflows.goal(owner, session.id)!.revision,
          });
          assert.equal(resumed.id, goal.id);
          assert.equal(resumed.contractHash, goal.contractHash);
          const previousReports = reportInboxes.length, previousMain = mainInboxes.length;
          const previousRuns = new Set(local!.store.list<Run>('run', owner).map(r => r.id));
          // Resume does not attest the host or erase its persisted backoff.
          // Wait for the original due time, then use the public native wake;
          // that call may itself dispatch the next ordinary Main boundary.
          const recovery = local!.workflows.failureRecovery(owner, session.id);
          assert.equal(recovery?.status, 'waiting');
          assert(recovery.nextCheckAt);
          await until(() => Date.now() >= Date.parse(recovery.nextCheckAt!));
          const desktopKey = await readFile(join(dir, 'agent/desktop-control.key'));
          const wake: { statusCode: number; body: string } = await local!.app.inject({
            method: 'POST', url: '/local/native/wake',
            headers: { 'x-lightmao-desktop-key': desktopKey.toString('hex') }, payload: {} });
          assert.equal(wake.statusCode, 200, wake.body);
          const checked = local!.workflows.failureRecovery(owner, session.id);
          assert(checked && !['waiting', 'claimed', 'held'].includes(checked.status),
            JSON.stringify(checked));
          const automatic: Run | undefined = local!.store.list<Run>('run', owner).find(r =>
            r.goalId === goal.id && !previousRuns.has(r.id));
          const next: Run = automatic ?? await call('/local/sessions/' + session.id + '/runs', {
            prompt: '继续', mode: 'ark', workMode: 'goal', referenceIds: [referenceId],
          });
          laterRuns.push(next.id);
          assert.equal(next.goalId, goal.id);
          assert(!next.prompt.includes(completedJob.id));
          await until(() => reportInboxes.length > previousReports &&
            mainInboxes.length > previousMain &&
            local!.store.get<Run>('run', next.id, owner)?.status !== 'running');
        }
        assert.deepEqual(api.store.get('perception-job', completedJob.id, owner), completedJob);
        assert.equal(sha(await readFile(nativeSource)), sha(source));
      }
      assert.equal(audioWires.length, 1);
      assert.equal(api.store.list('perception-job', owner).length, 1);
      assert.equal(local.store.list('reference-window-observation-intent', owner).length, 1);
      assert.equal(JSON.stringify(local.store.get('reference-window-observation-intent', intent.id, owner)), originalIntent);
      assert.equal(local.store.get<{ text: string }>('tool-payload', original.id, owner)!.text, originalArchive);
      assert.deepEqual(local.store.get('goal-contract', contractId, owner), contract);
      assert.equal(local.workflows.goal(owner, session.id)?.contractHash, goal.contractHash);
      for (const kind of ['generation', 'playtest', 'visual-assessment', 'goal-completion-candidate'])
        assert.equal(local.store.list(kind, owner).length + api.store.list(kind, owner).length, 0);
      assert.notEqual(local.workflows.goal(owner, session.id)?.status, 'completed');
      // Authenticate actual gateway JSON against each immutable request payload.
      assert.equal(gatewayWires.length, wires.length);
      const allEvents = local.store.list<TraceEvent>('trace-event', owner);
      const events = allEvents.filter(e => e.kind === 'model.request');
      assert.equal(events.length, gatewayWires.length);
      for (const [index, wire] of gatewayWires.entries()) {
        const transport = allEvents.find(e => {
          if (e.kind !== 'model.http_request' || !e.payloadRef) return false;
          const actual = local!.traces.payloadValue(owner, e.traceId, e.payloadRef) as any;
          return actual.requestBody?.sha256 === sha(wire.raw);
        });
        assert(transport, 'Actual HTTP bytes must equal the original same-span transport digest');
        const event = events.find(e => e.traceId === transport.traceId && e.spanId === transport.spanId);
        assert(event, 'Actual transport must belong to the original model.request');
        const { hash, ...body } = event;
        assert.equal(hash, sha(JSON.stringify(body)));
        const payload: { text: string; sha256: string } = local.store.get<{ text: string; sha256: string }>('trace-payload', event.payloadRef!, owner)!;
        assert.equal(sha(payload.text), payload.sha256);
        assert.equal(event.payloadSha256, payload.sha256);
        // Trace deliberately redacts thinking, including forced-tool settings.
        // Authenticate those exact bytes at both original HTTP layers; compare
        // every other trace field without reconstructing or rewriting it.
        const expectedTrace = structuredClone(wire.body);
        if ('thinking' in expectedTrace) {
          assert.deepEqual(expectedTrace.thinking, { type: 'disabled' });
          expectedTrace.thinking = '[redacted]';
        }
        assert.deepEqual(JSON.parse(payload.text), expectedTrace);
        const { model: gatewayModel, ...gatewayPayload } = wire.body;
        const { model: upstreamModel, ...upstreamPayload } = wires[index].body;
        assert.equal(gatewayModel, 'doubao');
        assert.equal(upstreamModel, 'deepseek-v4-1-flash-261017');
        assert(['high', 'none'].includes(gatewayPayload.reasoning_effort));
        assert.deepEqual({ ...gatewayPayload, thinking: gatewayPayload.thinking ??
          { type: gatewayPayload.reasoning_effort === 'none' ? 'disabled' : 'enabled' } },
        upstreamPayload, 'Only the physical model and explicit DeepSeek thinking adaptation may differ');
        const actual = local.traces.payloadValue(owner, transport.traceId, transport.payloadRef!) as any;
        assert.equal(actual.requestBody.sha256, sha(wire.raw));
        assert.equal(actual.requestBody.bytes, Buffer.byteLength(wire.raw));
      }
      const exitAuthentication = frozenRoot
        ? await authenticateReferenceRuntime(frozenRoot, frozenSha) : null;
      if (process.env.LIGHTMAO_REFERENCE_WINDOW_NATIVE_REPORT)
        await writeFile(process.env.LIGHTMAO_REFERENCE_WINDOW_NATIVE_REPORT, JSON.stringify({
          protocol: 'native-reference-window-inbox-v1', dir, verified: true,
          runtime: frozen?.identity ?? { mode: 'source' }, exitAuthentication,
          firstRunId: first.id, secondRunId: continued.id, nativeJob, intent,
          originalArchiveSha256: original.sha256, wires, gatewayWires, audioWires, mainInboxes, reportInboxes,
          providerAudioRequests: 1, originalRecordsUnchanged: true, grantsAcceptance: false,
          originalSource: { path: nativeSource ?? null, sha256: sha(source), bytes: source.length },
          audioEvidence,
          laterRunIds: laterRuns, unknownAndRestoredAfterRestart: !!nativeSource,
          explicitNativeGoalResume: !!nativeSource,
          traceComparison: 'all original fields with the existing thinking redaction',
          thinkingSettingsAuthenticatedByOriginalHttp: true,
          fullGoalComplete: false,
        }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ proof: 'native-reference-window-inbox',
        runtimeSha256: frozen?.identity.mode === 'frozen-release' ? frozen.identity.sha256 : null,
        originalJobId: nativeJob.id, providerAudioRequests: 1,
        mainRequests: mainInboxes.length, reports: reportInboxes.length,
        authenticatedWires: gatewayWires.length, grantsAcceptance: false }));
    } finally {
      if (local) await local.app.close();
      if (api) await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      if (!process.env.LIGHTMAO_REFERENCE_WINDOW_NATIVE_REPORT) await rm(dir, { recursive: true, force: true });
    }
  });
