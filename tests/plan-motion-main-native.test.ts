import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { motionReply } from './video-motion-review-fixture.ts';
import { verifyMotionWorkflowEvidence } from '../apps/agent/motion-workflow-evidence.ts';
import { planStepDefinitionHash, planDependenciesReady } from '../apps/agent/structured-plan.ts';
import type { VideoObservationIntent } from '../apps/agent/video-observation.ts';
import type { AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';
import type { MotionPlanAddress } from '../apps/agent/motion-plan-address.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const html = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let active=false;const c=document.querySelector('canvas').getContext('2d');
addEventListener('keydown',e=>{if(e.isTrusted&&e.code==='Space'&&!e.repeat)active=true});
function draw(){c.fillStyle=active?'red':'blue';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{active},
actions:active?[]:[{id:'start',label:'Start diagnostic recording',key:'SPACE',holdMs:20}]});
requestAnimationFrame(draw)}draw();</script>`;
const monitored = ['apps/agent/server.ts', 'apps/agent/workflows.ts', 'apps/agent/structured-plan.ts',
  'apps/agent/motion-workflow-evidence.ts', 'apps/agent/goal-observer.ts', 'apps/agent/reference-media.ts',
  'apps/agent/plan-motion-observations.ts', 'apps/api/server.ts',
  'apps/agent/motion-plan-address.ts', 'apps/agent/video-observation-summary.ts',
  'apps/agent/motion-result-read-focus.ts', 'apps/agent/goal-execution-focus.ts',
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/main-request-preparation.ts', 'apps/agent/main-preflight-focus.ts',
  'apps/agent/conversation-context.ts', 'apps/agent/capability-loader.ts',
  'apps/agent/skill-tools.ts', 'apps/agent/sandbox.ts', 'packages/shared/game-engines.ts',
  'apps/agent/perception-tools.ts', 'apps/agent/perception-result-inbox.ts', 'apps/agent/tool-context.ts',
  'apps/agent/playtests.ts', 'apps/agent/video-observation.ts', 'apps/agent/video-evidence.ts',
  'packages/shared/types.ts', 'packages/shared/long-horizon.ts', 'packages/shared/video-motion-review.ts',
  'packages/shared/game-development-skills.ts', 'dist/agent/server.js', 'dist/api/server.js',
  'tests/plan-motion-main-native.test.ts', 'tests/motion-plan-address.test.ts', 'scripts/audit-plan-motion.mts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main calibrates original motion diagnosis and declared sampled phases without global acceptance',
  { skip: process.platform !== 'darwin', timeout: 150000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_PLAN_MOTION_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-plan-motion-main-')), sourceAtStart = await sources();
    const decoder = await detectFfmpeg(); assert(decoder);
    const generator = new IsolatedExecutor(join(root, 'generator'));
    try {
      assert((await generator.ready()).available);
      await runMediaProcess(generator, decoder, root, ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
        '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'original.mp4'], undefined, 20000);
    } finally { await generator.close(); }
    let local!: Awaited<ReturnType<typeof createLocalAgent>>, owner = '', session: any, project: any, reference: any;
    let run!: Run, turn = 0, lastCall = '', playId = '', ordinaryId = '', reviseId = '', matchedId = '', token = '';
    let diagnosticPlan: AgentPlan, matchedPlan: AgentPlan, passed = false, tamperMode = '';
    let baselineGlobalEvidence: unknown;
    const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], errors: string[] = [], refusals: any[] = [];
    const addresses = new Map<string, MotionPlanAddress>(), consumedMessages: any[] = [], consumedFocus: any[] = [];
    const intentFor = (ref: string) => local.store.list<VideoObservationIntent>('video-observation-intent', owner)
      .find(i => i.jobId === ref)!;
    const step = (ref: string, decision?: 'matched', phases?: ('context' | 'impact')[]): PlanStep => ({
      id: 'motion', action: 'assess', text: '读取原双视频动作依据', acceptance: '声明范围满足原始证据',
      status: 'completed', target: addresses.get(ref)?.target || { kind: 'motion', scope: 'phases',
        referenceId: reference.id, referenceVersion: reference.sha256,
        // Deliberately invalid ordinary-video negative case, not a inferred pin.
        motionContextSha256: sha('ordinary-has-no-motion-context') },
      expectedEvidence: [{ kind: 'motion-assessment', ref, ...(decision ? { decision } : {}), ...(phases ? { phases } : {}) }],
    });
    const inspect = (review: boolean, start = 0) => ['inspect_playtest_capture', {
      playtestId: playId, captureKind: 'video', videoClipId: 'video-0',
      videoWindow: { startSeconds: start, durationSeconds: .4, fps: 5 },
      referenceVideo: { referenceId: reference.id, window: { startSeconds: .9, durationSeconds: .4, fps: 4 } },
      ...(review ? { videoReview: 'motion' } : {}),
    }] as [string, any];
    const supplemental = async () => {
      const host = {
        store: local.store, ownerId: owner, projectId: project.id, sessionId: session.id, phaseOnly: true,
        eligibleRunIds: new Set([run.id]), goalId: local.workflows.goal(owner, session.id)!.id,
        runGoal: (id: string) => local.store.get<Run>('run', id, owner)?.goalId,
        reference: (id: string) => local.references.get(owner, id), playtest: (id: string) => local.playtests.get(owner, id),
        readOriginal: async (intent: VideoObservationIntent) => {
          const actual = await local.playtests.capturedVideoSample(owner, intent.playtestId!, intent.clipId,
            { requireCurrentSource: true });
          const read = await local.references.readPlaytestVideoObservation(owner, project.id, actual,
            token, session.id, new Set([run.id]), new Set([reference.id]), intent.jobId!);
          const after = await local.playtests.capturedVideoSample(owner, intent.playtestId!, intent.clipId,
            { requireCurrentSource: true });
          assert(actual.bytes.equals(after.bytes)); assert.deepEqual(actual.metadata, after.metadata);
          return read;
        },
        verifyVersion: (id: string) => local.playtests.verifyVersion(owner, id, project.root),
        producedAfterAmendment: () => {},
      };
      await assert.rejects(() => verifyMotionWorkflowEvidence({ ...host, phaseOnly: false }, matchedId), /阶段/);
      refusals.push({ name: 'global-boundary', rejected: true });
      const originalIntent = structuredClone(intentFor(matchedId));
      for (const mode of ['wrong-binding', 'wrong-manifest', 'unknown', 'missing-verdict', 'out-of-window', 'intent-race']) {
        tamperMode = mode;
        try {
          await assert.rejects(() => verifyMotionWorkflowEvidence(host, matchedId));
          refusals.push({ name: mode, rejected: true });
        } finally {
          tamperMode = '';
          local.store.put('video-observation-intent', owner, originalIntent);
        }
      }
      const folder = join(root, 'agent', 'video-observations', owner);
      const receiptFiles = (await readdir(folder)).filter(f => f.endsWith('.json'));
      const receipts = await Promise.all(receiptFiles.map(async file => JSON.parse(await readFile(join(folder, file), 'utf8'))));
      const receipt = receipts.find(r => r.manifestSha256 === originalIntent.windowManifestSha256); assert(receipt);
      const mp4 = join(folder, receipt.id + '.mp4'), before = await readFile(mp4), corrupt = Buffer.from(before);
      corrupt[corrupt.length - 1] ^= 1;
      await writeFile(mp4, corrupt);
      try {
        await assert.rejects(() => verifyMotionWorkflowEvidence(host, matchedId), /窗口字节|谱系/);
        refusals.push({ name: 'sealed-window-bytes', rejected: true });
      } finally { await writeFile(mp4, before); }
      const old = structuredClone(matchedPlan.steps[0]); delete old.completion!.evidence[0].assessment!.motion;
      assert.equal(planDependenciesReady({ ...step(matchedId), id: 'next', dependsOn: [old.id] }, [old]), false);
      const nativeProof = matchedPlan.steps[0].completion!.evidence;
      for (const [name, target] of [
        ['source-pin', { ...step(matchedId).target, sourceVersion: sha('old-source') }],
        ['reference-pin', { ...step(matchedId).target, referenceVersion: sha('other-reference') }],
      ]) {
        await assert.rejects(() => local.workflows.planWithVerification(owner, session.id, project.id,
          { steps: [{ ...step(matchedId), target }] }, false, async () => nativeProof), /范围、参考、评分/);
        refusals.push({ name, rejected: true });
      }
      assert.deepEqual(local.workflows.view(owner, session.id).plan!.steps[0].completion, matchedPlan.steps[0].completion);
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        // The separate image policy check is not a Main turn.
        if (body.stream && body.response_format?.type === 'json_object' &&
            text(body.messages[0].content).includes('sendImages')) {
          const delta = { role: 'assistant', content: JSON.stringify({sendImages:'unspecified'}) };
          const frame = (delta: object, finish_reason: string | null) =>
            'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
          res.writeHead(200, { 'content-type': 'text/event-stream' })
            .end(frame(delta, null) + frame({}, 'stop') + 'data: [DONE]\n\n');
          return;
        }
        if (!body.stream) {
          const prompt = JSON.parse(body.messages.at(-1).content[0].text);
          const review = prompt.videoMotionReview ? motionReply(prompt.videoMotionReview) : undefined;
          if (review && prompt.videoMotionReview.actual.offsetSeconds < .3) {
            review.decision = 'revise'; review.criteria[1].status = 'different';
            review.criteria[1].reason = 'Explicit unbilled body mismatch fixture';
            review.criteria[1].correction = 'Inspect actual body pose before editing the responsible renderer';
            review.criteria[5].status = 'uncertain'; review.criteria[5].actual[0].visibility = 'not-sampled';
            delete review.criteria[5].actual[0].startSeconds; delete review.criteria[5].actual[0].endSeconds;
            review.criteria[5].reason = 'Unobserved timing remains unknown'; review.uncertainties = ['Impact remains unsampled'];
          }
          const output = { summary: 'Explicit unbilled motion protocol fixture only',
            observations: prompt.evidence.map((e: any) => ({ evidenceId: e.id, confidence: .5,
              text: 'Unbilled clip context fixture', timeBasis: 'clip-relative', startSeconds: 0, endSeconds: .1 })),
            unknowns: ['Full game, complete motion and synchronization remain unverified'],
            ...(review ? { videoMotionReview: review } : {}) };
          const reply = JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
            usage: { total_tokens: 2 } });
          perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
        const previous = () => text(body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall)?.content);
        const receiptId = () => {
          const id = previous().match(/任务 ([a-f0-9-]{36}) ·/u)?.[1]; assert(id, previous()); return id;
        };
        const consumeAddress = (origin: 'submission' | 'read') => {
          const message = previous(), id = receiptId();
          const line = message.split('\n').find(line => line.startsWith('motionPlanAddress='));
          assert(line, message);
          const address = JSON.parse(line.slice('motionPlanAddress='.length)) as MotionPlanAddress;
          assert.equal(address.protocol, 'motion-plan-address-v1'); assert.equal(address.grantsAcceptance, false);
          assert.equal(address.read.parameters.jobId, id); assert.equal(address.expectedEvidence[0].ref, id);
          if (addresses.has(id)) assert.deepEqual(addresses.get(id), address);
          addresses.set(id, address);
          consumedMessages.push({ origin, requestSha256: wire.sha256, toolCallId: lastCall,
            messageSha256: sha(message), address });
          return id;
        };
        const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        let call: [string, any] | undefined;
        if (!report) {
          switch (++turn) {
            case 1: call = ['load_capabilities', { groups: ['game', 'perception'] }]; break;
            case 2: call = ['run_browser_playtest', { goal: 'Record original diagnostic pixels and trusted input',
              maxDurationSeconds: 30, audioSampleSeconds: 0, videoSample: { seconds: 3 },
              viewport: { width: 320, height: 240 },
              actionRules: [{ when: [{ field: 'active', op: 'eq', value: false }], actionId: 'start' }],
              stopWhen: { all: [{ field: 'active', op: 'eq', value: true }], holdMs: 1100 },
              assertions: [{ field: 'active', op: 'eq', value: true }] }]; break;
            case 3:
              assert.match(previous(), /passed/);
              playId = previous().match(/([a-f0-9-]{36}) · passed/u)?.[1] || '';
              assert(playId, previous());
              consumedMessages.push({ origin: 'playtest', requestSha256: wire.sha256, toolCallId: lastCall,
                messageSha256: sha(previous()), playtestId: playId });
              call = inspect(false); break;
            case 4:
              ordinaryId = receiptId(); assert(!previous().includes('motionPlanAddress='));
              call = ['get_perception_result', { jobId: ordinaryId, waitSeconds: 25 }]; break;
            case 5: call = ['update_plan', { steps: [step(ordinaryId)] }]; break;
            case 6:
              assert.match(previous(), /普通视频观察/); refusals.push({ name: 'ordinary-not-motion', message: previous() });
              call = inspect(true); break;
            case 7:
              reviseId = consumeAddress('submission');
              call = ['get_perception_result', { jobId: reviseId, waitSeconds: 25 }]; break;
            case 8:
              assert.equal(consumeAddress('read'), reviseId);
              assert.match(previous(), /动作结论 revise/);
              assert.match(previous(), /timing=uncertain/);
              assert.match(previous(), /Impact remains unsampled/);
              assert.match(previous(), /Explicit unbilled body mismatch/);
              baselineGlobalEvidence = structuredClone(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence);
              call = ['update_plan', { steps: [{ ...step(reviseId), status: 'in_progress' }] }]; break;
            case 9: {
              assert(!previous().includes('"error"'), previous());
              const system = body.messages.filter((m: any) => m.role === 'system')
                .map((m: any) => text(m.content)).find((m: string) => m.includes('"resultRead"'));
              assert(system);
              const focus = system.split('\n').flatMap((line: string) => {
                try { const v = JSON.parse(line); return v.protocol === 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1' ? [v] : []; }
                catch { return []; }
              }).find((v: any) => v.resultRead);
              assert(focus); assert.equal(focus.resultRead.jobId, reviseId);
              assert.deepEqual(focus.target, addresses.get(reviseId)!.target);
              assert.deepEqual(focus.next, { tool: 'get_perception_result', parameters: { jobId: reviseId } });
              assert.equal(focus.executesTool, false); assert.equal(focus.grantsAcceptance, false);
              assert.equal(focus.progressGranted, false);
              assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'get_perception_result' } });
              assert.equal(body.tools.length, 1);
              assert.deepEqual(body.tools[0].function.parameters, { type: 'object',
                properties: { jobId: { type: 'string', enum: [reviseId] } },
                required: ['jobId'], additionalProperties: false });
              consumedFocus.push({ requestSha256: wire.sha256, systemSha256: sha(system), focus });
              call = [focus.next.tool, focus.next.parameters]; break;
            }
            case 10:
              assert.equal(consumeAddress('read'), reviseId);
              assert.match(previous(), /动作结论 revise/);
              assert.match(previous(), /timing=uncertain/);
              call = ['update_plan', { steps: [step(reviseId)] }]; break;
            case 11:
              assert(!previous().includes('"error"'), previous());
              diagnosticPlan = local.workflows.view(owner, session.id).plan!;
              assert.equal(diagnosticPlan.steps[0].completion!.evidence[0].assessment!.motion!.decision, 'revise');
              call = ['update_plan', { steps: [step(reviseId, 'matched')] }]; break;
            case 12:
              assert.match(previous(), /范围、参考、评分/);
              assert.deepEqual(local.workflows.view(owner, session.id).plan, diagnosticPlan!);
              refusals.push({ name: 'revise-not-matched', message: previous() }); call = inspect(true, .4); break;
            case 13:
              matchedId = consumeAddress('submission');
              call = ['get_perception_result', { jobId: matchedId, waitSeconds: 25 }]; break;
            case 14:
              assert.equal(consumeAddress('read'), matchedId);
              assert.match(previous(), /动作结论 matched/);
              call = ['update_plan', { steps: [step(matchedId, 'matched', ['impact'])] }]; break;
            case 15:
              assert.match(previous(), /范围、参考、评分/);
              assert.deepEqual(local.workflows.view(owner, session.id).plan, diagnosticPlan!);
              refusals.push({ name: 'unsampled-impact', message: previous() });
              call = ['update_plan', { steps: [{ ...step(matchedId, 'matched', ['context']),
                target: { ...step(matchedId).target, motionContextSha256: step(reviseId).target!.motionContextSha256 } }] }]; break;
            case 16:
              assert.match(previous(), /范围、参考、评分/);
              assert.deepEqual(local.workflows.view(owner, session.id).plan, diagnosticPlan!);
              refusals.push({ name: 'different-window-context', message: previous() });
              call = ['update_plan', { steps: [{ ...step(matchedId, 'matched', ['context']), text: '修复试玩回读只是另一种解释' }] }]; break;
            case 17:
              assert(!previous().includes('"error"'), previous());
              matchedPlan = local.workflows.view(owner, session.id).plan!;
              assert.equal(planStepDefinitionHash(local.workflows.view(owner, session.id).plan!.steps[0]),
                planStepDefinitionHash(matchedPlan!.steps[0]));
              await supplemental(); break;
            default: throw Error('Unexpected extra Main request');
          }
        }
        // Game and perception tools are now dispatched through the loaded capability.
        if (call && ['run_browser_playtest', 'analyze_reference', 'evaluate_game_visuals',
          'inspect_playtest_capture', 'get_perception_result', 'list_references'].includes(call[0]) &&
          !body.tools.some((t: any) => t.function.name === call![0]))
          call = ['invoke_capability', { tool: call[0], arguments: call[1] }];
        if (call) assert(body.tools.some((t: any) => t.function.name === call![0]), call[0]);
        const content = '原动作诊断与局部相位保持原范围，完整游戏继续验证。';
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: lastCall = 'motion-phase-' + turn,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: report ? JSON.stringify({ summary: content }) : content };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply); res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
      } catch (error) {
        errors.push((error as Error).stack || String(error));
        if (!res.headersSent) res.writeHead(500); res.end('{}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-motion-calibration',
      arkBase: `http://127.0.0.1:${(upstream.address() as any).port}/api/v3` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    api.app.addHook('onSend', async (req, reply, payload) => {
      if (!req.url.startsWith('/api/perception')) return payload;
      let response = typeof payload === 'string' ? payload : '';
      if (req.method === 'GET' && req.url === '/api/perception/' + matchedId && tamperMode) {
        const job = JSON.parse(response);
        if (tamperMode === 'wrong-binding') job.videoMotionReview.contextSha256 = sha('foreign-context');
        if (tamperMode === 'wrong-manifest') job.inputManifest[0].sha256 = sha('foreign-video');
        if (tamperMode === 'unknown') { job.status = 'unknown'; delete job.result; }
        if (tamperMode === 'missing-verdict') delete job.result.videoMotionReview;
        if (tamperMode === 'out-of-window') job.result.videoMotionReview.criteria[0].actual[0].endSeconds = 99;
        if (tamperMode === 'intent-race') {
          const intent = intentFor(matchedId);
          local.store.put('video-observation-intent', owner, { ...intent, inputSha256: sha('race') });
        }
        response = JSON.stringify(job);
      }
      effects.push({ method: req.method, url: req.url, status: reply.statusCode, request: req.body,
        response, tamperMode });
      return response;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; token = login.token; const headers = { authorization: 'Bearer ' + token };
      await local.app.inject({ url: '/local/bootstrap', headers });
      project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Unbilled original motion calibration', engine: 'Web' } })).json();
      await writeFile(join(project.root, 'index.html'), html);
      reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4',
        (async function* () { yield await readFile(join(root, 'original.mp4')); })());
      reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers, payload: { projectId: project.id } })).json();
      local.workflows.create(owner, session.id, project.id, '持续验证完整游戏的动作证据', 'ark', { evidencePolicy: 'artifact' });
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { mode: 'ark', workMode: 'goal', goalIntent: 'continue', expertTeamChoice: 'game-development', referenceIds: [reference.id], prompt: '继续' } });
      assert.equal(started.statusCode, 200, started.body); run = started.json();
      const deadline = Date.now() + 110000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
        await delay(25);
      run = local.store.get<Run>('run', run.id, owner)!;
      assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error); assert.equal(turn, 17);
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(effects.filter(e => e.method === 'POST').length, 3);
      assert.equal(local.playtests.get(owner, playId).inputActions, 1);
      assert.equal(local.workflows.goal(owner, session.id)!.status, 'active');
      assert.deepEqual(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence, baselineGlobalEvidence);
      assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
      assert.equal(consumedFocus.length, 1);
      const focus = consumedFocus[0].focus;
      const claim = local.store.get<any>('goal-execution-focus', focus.key, owner);
      assert(claim?.dispatched); assert.deepEqual(claim.resultRead, focus.resultRead);
      assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html); passed = true;
    } finally {
      const records = Object.fromEntries(['agent-plan', 'agent-goal', 'trace-event', 'trace-head', 'trace-payload',
        'tool-detail', 'tool-payload', 'video-observation-intent', 'playtest', 'reference-media', 'goal-execution-focus']
        .map(kind => [kind, local.store.list(kind, owner)]));
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({ protocol: 'native-plan-motion-v1', runtime, root, owner, sessionId: session?.id,
        project, run, reference, wires, gatewayWires, perceptions, effects, errors, refusals, records, consumedMessages, consumedFocus,
        diagnosticPlan: diagnosticPlan!, matchedPlan: matchedPlan!, baselineGlobalEvidence,
        sourceAtStart, sourceAtEnd, passed, fixtureAuthored: true, realProviderCalls: 0,
        evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, runtime, passed, requests: wires.length, errors }));
      assert.deepEqual(sourceAtStart, sourceAtEnd);
    }
  });
