import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { planDependenciesReady } from '../apps/agent/structured-plan.ts';
import type { AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
function jsonLine(s: string) {
  for (const line of s.split('\n')) {
    try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {}
  }
  assert.fail('No native JSON result delivered to Main: ' + s);
}
const monitored = ['apps/agent/server.ts', 'apps/agent/workflows.ts', 'apps/agent/structured-plan.ts',
  'apps/agent/plan-audio-evidence-reference.ts', 'apps/agent/audio-coverage-read-focus.ts',
  'apps/agent/audio-coverage-handoff.ts', 'apps/agent/audio-fidelity-coverage.ts',
  'apps/agent/audio-fidelity-acceptance.ts', 'apps/agent/audio-fidelity-context.ts', 'apps/agent/goal-observer.ts',
  'apps/agent/main-request-preparation.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/goal-execution-focus.ts', 'apps/agent/reference-media.ts', 'apps/agent/playtests.ts',
  'packages/shared/game-development-skills.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/plan-audio-phase-main-native.test.ts', 'scripts/audit-plan-audio-phase.mts'];
const pins = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const html = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let inputs=0,pressedAt;const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();o.frequency.value=440;g.gain.value=.06;
o.connect(g).connect(ac.destination);o.start();ac.resume();
addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat&&!inputs){inputs++;pressedAt=performance.now()}});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{inputs,
phase:inputs?'hit':'ready',finished:inputs&&t-pressedAt>1200},actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});
requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`;

// Public Main/API/Pi/SSE, real BrowserDriver sound and sealed FFmpeg reference.
// Main choices and two-clip judgments are explicit unpaid protocol fixtures.
for (const runtime of process.env.LIGHTMAO_TEST_RUNTIME_MATRIX === '1' ? ['source', 'built'] : ['source']) {
  test(`ordinary ${runtime} Main calibrates full native audio and releases a structured dependency`,
    { skip: process.platform !== 'darwin', timeout: 180000 }, async () => {
      const createApi: typeof sourceApi = runtime === 'built'
        ? (await import(resolve('dist/api/server.js'))).createApi : sourceApi;
      const createLocalAgent: typeof sourceAgent = runtime === 'built'
        ? (await import(resolve('dist/agent/server.js'))).createLocalAgent : sourceAgent;
      const root = await realpath(await mkdtemp('/tmp/lm-audio-phase-main-')), before = await pins();
      const decoder = await detectFfmpeg(); assert(decoder);
      const generator = new IsolatedExecutor(join(root, 'generator'));
      try {
        assert((await generator.ready()).available);
        await runMediaProcess(generator, decoder, root, ['-f', 'lavfi', '-i',
          'sine=frequency=440:duration=0.04:sample_rate=44100',
          '-af', "asetpts='if(eq(N,1024),0,PTS)'", '-c:a', 'pcm_s16le', 'overlap.nut']);
      } finally { await generator.close(); }
      const originalPath = join(root, 'overlap.nut'), original = await readFile(originalPath);
      let local!: Awaited<ReturnType<typeof createLocalAgent>>, owner = '', session: any, project: any, reference: any;
      let stage = 'positive', turn = 0, serial = 0, lastId = '', lastName = '', lastArgs: any, run!: Run, passed = false;
      let playId = '', aggregateRef = '', audio!: PlanStep, next!: PlanStep, saved!: AgentPlan, completed!: AgentPlan;
      let selections: any[] = [], selectedJobs: string[] = [], sourceVersion = '', globalEvidence: unknown;
      const remaining: PlanStep = { id: 'remaining-game', status: 'pending',
        text: '完整游戏仍待全部阶段证据', acceptance: '玩法、像素、生成连续动作、全部声音、事件与同步须逐项核验' };
      const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], errors: string[] = [], runs: any[] = [], refusals: any[] = [];
      let negativeProposed = false, unknownPageRead = false, omittedProposed = false, negativePlan: AgentPlan;
      const upstream = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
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
            const parts = body.messages[1].content, protocol = JSON.parse(parts[0].text).audioFidelityReview;
            assert.equal(parts.filter((p: any) => p.type === 'input_audio').length, 2);
            assert.equal(protocol.version, 'game-audio-fidelity-v2-frame-order');
            const output = { summary: 'Explicit free dual-clip protocol; no actual semantic judgment.',
              observations: ['actual', 'reference'].map(side => ({ evidenceId: protocol[side].evidenceId,
                confidence: .5, text: 'Original clip address only; semantic event identity remains unknown.',
                startSeconds: protocol[side].offsetSeconds,
                endSeconds: protocol[side].offsetSeconds + protocol[side].durationSeconds })),
              unknowns: ['Actual model fidelity, event identity, continuous game audio and synchronization are unverified.'],
              audioFidelityReview: { version: protocol.version, decision: 'faithful',
                criteria: ['music', 'effects', 'speech', 'mix', 'timing'].map(criterion => ({
                  criterion, status: 'matched', confidence: .98,
                  ...Object.fromEntries(['actual', 'reference'].map(side => [side, {
                    evidenceId: protocol[side].evidenceId, description: 'Explicit free protocol fixture.',
                    startSeconds: protocol[side].offsetSeconds,
                    endSeconds: protocol[side].offsetSeconds + protocol[side].durationSeconds,
                  }])),
                })), uncertainties: [] } };
            const reply = JSON.stringify({ choices: [{ finish_reason: 'stop',
              message: { role: 'assistant', content: JSON.stringify(output) } }], usage: { total_tokens: 20 } });
            perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply), stage });
            res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
          }
          const wire: any = { body: raw, sha256: sha(raw), stage, turn }; wires.push(wire);
          const system: string = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
          const previous = () => {
            const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastId);
            assert(message, 'Original preceding tool result must be delivered to Main'); return text(message.content);
          };
          const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
          const focus = system.split('\n').flatMap(line => {
            try { const v = JSON.parse(line); return v.protocol === 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1' ? [v] : []; } catch { return []; }
          })[0];
          let call: [string, any] | undefined;
          if (!report && stage === 'positive') {
            turn++;
            switch (turn) {
              case 1: call = ['load_capabilities', { groups: ['game', 'perception'] }]; break;
              case 2: call = ['run_browser_playtest', { goal: 'Capture actual native sound and trusted input',
                videoSample: { seconds: 4, includeAudio: true }, maxDurationSeconds: 30,
                viewport: { width: 320, height: 240 },
                actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
                stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
                assertions: [{ field: 'inputs', op: 'eq', value: 1 }] }]; break;
              case 3:
                playId = /^([a-f0-9-]{36}) · passed ·/mu.exec(previous())?.[1] || '';
                assert(playId);
                call = ['list_references', { referenceId: reference.id, view: 'audio_timeline', timelineView: 'segments', offset: 0, limit: 16 }];
                break;
              case 4:
                selections = jsonLine(previous()).selections; assert.equal(selections.length, 2);
                call = ['inspect_playtest_capture', { playtestId: playId, captureKind: 'audio', audioClipId: 'audio-0',
                  audioReview: 'fidelity', audioWindow: { startSample: 100, endSample: 650 },
                  referenceAudio: { referenceId: reference.id, window: selections[0] } }]; break;
              case 5:
                selectedJobs[0] = jsonLine(previous()).observation.id;
                call = ['get_perception_result', { jobId: selectedJobs[0], waitSeconds: 25 }]; break;
              case 6:
                call = ['inspect_playtest_capture', { playtestId: playId, captureKind: 'audio', audioClipId: 'audio-0',
                  audioReview: 'fidelity', audioWindow: { startSample: 100, endSample: 650 },
                  referenceAudio: { referenceId: reference.id, window: selections[1] } }]; break;
              case 7:
                selectedJobs[1] = jsonLine(previous()).observation.id;
                call = ['get_perception_result', { jobId: selectedJobs[1], waitSeconds: 25 }]; break;
              case 8: call = ['list_references', { view: 'audio_fidelity', referenceId: reference.id, offset: 0, limit: 16 }]; break;
              case 9: {
                const page = jsonLine(previous()); assert.equal(page.completeRecordedAudio, true); aggregateRef = page.audioAssessmentRef; assert(aggregateRef);
                sourceVersion = [...new Set([...system.matchAll(/"sourceVersion":"([a-f0-9]{64})"/gu)].map(m => m[1]))][0];
                assert.equal(sourceVersion, local.workflows.goal(owner, session.id)!.runtime!.sourceVersion);
                audio = { id: 'audio', action: 'assess', status: 'in_progress', text: '任意文字说明完整原片声音义务',
                  acceptance: '当前源码完整原片音轨覆盖通过宿主核验',
                  target: { kind: 'audio', scope: 'whole-game', sourceVersion, referenceId: reference.id, referenceVersion: reference.sha256 },
                  expectedEvidence: [{ kind: 'audio-assessment' }] };
                next = { id: 'next', action: 'read', status: 'pending', dependsOn: [audio.id],
                  text: '后续只读输入', acceptance: '完整回读当前输入文件', target: { path: 'next.txt' },
                  expectedEvidence: [{ kind: 'file', ref: 'next.txt' }] };
                call = ['update_plan', { steps: [remaining, audio, next] }]; break;
              }
              case 10:
                assert(!previous().includes('"error"'), previous());
                saved = local.workflows.view(owner, session.id).plan!;
                assert.equal(planDependenciesReady(next, saved.steps), false);
                assert(focus?.audioCoverageRead); assert.deepEqual(focus.next.parameters,
                  { view: 'audio_fidelity', referenceId: reference.id, offset: 0, limit: 16 });
                assert.equal(body.tools.length, 1); assert.deepEqual(body.tool_choice,
                  { type: 'function', function: { name: 'list_references' } });
                call = [focus.next.tool, focus.next.parameters]; break;
              case 11: {
                const page = jsonLine(previous()); assert.equal(page.audioAssessmentRef, aggregateRef);
                assert.equal(page.frameOrderCoverage.native.totalMissingIntervals, 0);
                assert.equal(page.frameOrderCoverage.parentPcm.totalMissingIntervals, 0);
                assert.equal(page.wholeGameAcceptance, false);
                globalEvidence = structuredClone(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence);
                call = ['update_plan', { steps: [remaining, { ...audio, status: 'completed' }, { ...next, status: 'in_progress' }] }]; break;
              }
              case 12:
                assert(!previous().includes('"error"'), previous());
                completed = local.workflows.view(owner, session.id).plan!;
                assert.equal(planDependenciesReady(completed.steps[2], completed.steps), true);
                assert.equal(completed.steps[1].completion!.evidence[0].ref, aggregateRef);
                assert.deepEqual(completed.steps[1].expectedEvidence, [{ kind: 'audio-assessment' }]);
                assert(body.tools.some((t: any) => t.function.name === 'read_file'));
                assert.equal(focus.target.path, completed.steps[2].target!.path);
                assert.deepEqual(focus.next, { tool: 'read_file', parameters: {} });
                call = [focus.next.tool, focus.next.parameters]; break;
              case 13: assert(previous().includes('native dependent input')); break;
              default: assert.fail('Unexpected positive Main request');
            }
          } else if (!report) {
            turn++;
            if (lastName === 'update_plan') {
              assert(previous().includes('"error"'), previous());
              assert.deepEqual(local.workflows.view(owner, session.id).plan, negativePlan!);
              refusals.push({ stage, response: previous(), proposal: lastArgs, unchangedPlan: negativePlan! });
            }
            if (focus?.audioCoverageRead) {
              call = [focus.next.tool, focus.next.parameters];
            } else if (!negativeProposed) {
              negativeProposed = true;
              call = ['update_plan', { steps: [remaining, { ...audio, id: 'recheck', status: 'completed',
                expectedEvidence: [{ kind: 'audio-assessment', ref: aggregateRef }] }, { ...next, dependsOn: ['recheck'] }] }];
            } else if (stage === 'unknown' && !unknownPageRead) {
              unknownPageRead = true;
              call = ['list_references', { view: 'audio_fidelity', referenceId: reference.id, offset: 0, limit: 16 }];
            } else if (stage === 'unknown' && !omittedProposed) {
              assert.equal(jsonLine(previous()).completeRecordedAudio, false);
              omittedProposed = true;
              call = ['update_plan', { steps: [remaining, { ...audio, id: 'recheck', status: 'completed' }, { ...next, dependsOn: ['recheck'] }] }];
            }
            assert(turn < 8);
          }
          if (call?.[0] === 'update_plan') {
            const contractHash = local.workflows.goal(owner, session.id)!.contractHash;
            assert(system.includes(`"contractHash":"${contractHash}"`));
            call[1].contractHash = contractHash;
          }
          // Game and perception tools are now dispatched through the loaded capability.
          if (call && ['run_browser_playtest', 'analyze_reference', 'evaluate_game_visuals',
            'inspect_playtest_capture', 'get_perception_result', 'list_references'].includes(call[0]) &&
            !body.tools.some((t: any) => t.function.name === call![0]))
            call = ['invoke_capability', { tool: call[0], arguments: call[1] }];
          if (call) assert(body.tools.some((t: any) => t.function.name === call![0]), call[0]);
          const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function',
            id: lastId = 'native-audio-phase-' + ++serial,
            function: { name: lastName = call[0], arguments: JSON.stringify(lastArgs = call[1]) } }] }
            : { role: 'assistant', content: report ? JSON.stringify({ summary: '协议阶段收据已核对，完整游戏仍待实证。' })
              : '已核对原音轨阶段和依赖；免费协议判断不证明真实复刻质量。' };
          const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
          }) + '\n\n';
          wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
          wire.replySha256 = sha(wire.reply);
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
        } catch (error) {
          errors.push((error as Error).stack || String(error)); if (!res.headersSent) res.writeHead(500); res.end('{}');
        }
      });
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-free-audio-phase',
        arkBase: 'http://127.0.0.1:' + (upstream.address() as any).port });
      const gateway = captureNativeGatewayBodies(api.app);
      api.app.addHook('onSend', async (req, reply, payload) => {
        if (req.url.startsWith('/api/perception')) effects.push({ stage, method: req.method, url: req.url,
          status: reply.statusCode, request: req.body, response: typeof payload === 'string' ? payload : undefined });
        return payload;
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
      try {
        const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
        const inject = async (method: 'POST' | 'GET', url: string, payload?: object) => {
          const r = await local.app.inject({ method, url, headers, payload }); assert.equal(r.statusCode, 200, r.body); return r.json();
        };
        await inject('GET', '/local/bootstrap');
        project = await inject('POST', '/local/projects', { name: 'Free native audio phase protocol', engine: 'Web' });
        await writeFile(join(project.root, 'index.html'), html);
        await writeFile(join(project.root, 'next.txt'), 'native dependent input\n');
        reference = await local.references.upload(owner, project.id, 'overlap.nut', 'video/quicktime',
          (async function* () { yield original; })());
        reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
        session = await inject('POST', '/local/sessions', { projectId: project.id });
        local.workflows.create(owner, session.id, project.id, '核验完整原片声音阶段，完整游戏玩法画面动作事件同步继续待实证', 'ark', { evidencePolicy: 'artifact' });
        local.workflows.plan(owner, session.id, project.id, { steps: [remaining] });
        const execute = async () => {
          turn = 0; lastId = ''; lastName = ''; negativeProposed = unknownPageRead = omittedProposed = false;
          run = await inject('POST', `/local/sessions/${session.id}/runs`,
            { mode: 'ark', workMode: 'goal', goalIntent: 'continue', expertTeamChoice: 'game-development', referenceIds: [reference.id], prompt: '继续' });
          const deadline = Date.now() + 65000;
          while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running') await delay(25);
          run = local.store.get<Run>('run', run.id, owner)!;
          assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error);
          runs.push({ stage, run, turn, goal: local.workflows.goal(owner, session.id) });
        };
        await execute();
        assert.equal(turn, 13); assert.equal(perceptions.length, 2);
        assert.deepEqual(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence, globalEvidence);
        const originalJobs = selectedJobs.map(id => api.store.get<any>('perception-job', id, owner));
        const reset = () => {
          local.workflows.plan(owner, session.id, project.id, {
            contractHash: local.workflows.goal(owner, session.id)!.contractHash,
            steps: [remaining, { ...audio, id: 'recheck' }, { ...next, dependsOn: ['recheck'] }] });
          negativePlan = local.workflows.view(owner, session.id).plan!;
        };
        stage = 'unknown'; reset(); api.store.put('perception-job', owner, { ...originalJobs[0], status: 'unknown' });
        await execute(); api.store.put('perception-job', owner, originalJobs[0]);
        assert.deepEqual(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence, globalEvidence);
        const pcmPath = join(root, 'agent/reference-media', sha(owner), reference.id, 'audio-container-v2/audio.wav');
        const pcm = await readFile(pcmPath), changed = Buffer.from(pcm); changed[changed.length - 1] ^= 1;
        stage = 'changed-parent'; reset(); await writeFile(pcmPath, changed);
        try { await execute(); } finally { await writeFile(pcmPath, pcm); }
        assert.deepEqual(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence, globalEvidence);
        stage = 'changed-source'; reset(); await writeFile(join(project.root, 'index.html'), html + '\n<!-- changed current source -->');
        try { await execute(); } finally { await writeFile(join(project.root, 'index.html'), html); }
        assert.equal(perceptions.length, 2); assert.equal(effects.filter(e => e.method === 'POST').length, 2);
        assert(effects.filter(e => e.stage !== 'positive').every(e => e.method === 'GET'));
        assert.equal(local.store.list('playtest', owner).length, 1);
        assert.equal(local.store.list('playtest-audio-observation-intent', owner).length, 2);
        assert.equal(local.store.list('audio-fidelity-coverage', owner).length, 1);
        assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
        assert.equal(local.workflows.goal(owner, session.id)!.status, 'active');
        assert.deepEqual(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence, []);
        assert.equal(refusals.length, 4);
        assert.equal(sha(await readFile(originalPath)), sha(original));
        passed = true;
      } finally {
        const kinds = ['agent-goal', 'agent-plan', 'run', 'goal-checkpoint', 'trace-head', 'trace-event', 'trace-payload',
          'tool-detail', 'tool-payload', 'playtest', 'playtest-audio-observation-intent', 'audio-assessment',
          'audio-fidelity-coverage', 'reference-media', 'reference-audio-timeline', 'audio-coverage-status',
          'goal-execution-focus', 'goal-completion-candidate'];
        const records = Object.fromEntries(kinds.map(kind => [kind, local.store.list(kind, owner)]));
        const apiRecords = Object.fromEntries(['perception-job', 'perception-input', 'generation'].map(kind => [kind, api.store.list(kind, owner)]));
        await local.app.close(); await api.app.close(); upstream.closeAllConnections();
        await new Promise<void>(done => upstream.close(() => done()));
        const after = await pins(), evidence = join(root, 'evidence.json');
        await writeFile(evidence, JSON.stringify({ protocol: 'native-audio-phase-v1', runtime, root, owner, project,
          sessionId: session?.id, reference, decoder, original: { path: originalPath, sha256: sha(original), bytes: original.length },
          runs, wires, perceptions, gateway, effects, errors, refusals, selections, selectedJobs,
          sourceVersion, audio, next, saved, completed, aggregateRef, globalEvidence, records, apiRecords,
          sourceAtStart: before, sourceAtEnd: after, passed, fixtureAuthored: true, realProviderCalls: 0,
          evaluatedCaseWrites: 0, fullGoalComplete: false, semanticSynchronization: 'unverified' }, null, 2),
        { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ evidence, runtime, passed, requests: wires.length, errors }));
        assert.deepEqual(after, before);
      }
    });
}
