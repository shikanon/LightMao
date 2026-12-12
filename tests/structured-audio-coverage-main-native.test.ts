import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import type { AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = ['apps/agent/server.ts', 'apps/agent/audio-coverage-read-focus.ts',
  'apps/agent/audio-coverage-handoff.ts', 'apps/agent/audio-fidelity-coverage.ts',
  'apps/agent/audio-fidelity-acceptance.ts', 'apps/agent/audio-fidelity-context.ts',
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/main-preflight-focus.ts', 'apps/agent/main-request-preparation.ts',
  'apps/agent/goal-execution-focus.ts', 'apps/agent/goal-observer.ts', 'apps/agent/structured-plan.ts',
  'apps/agent/workflows.ts', 'apps/agent/perception-tools.ts', 'apps/agent/reference-media.ts',
  'packages/shared/game-development-skills.ts', 'packages/shared/types.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/structured-audio-coverage-main-native.test.ts', 'scripts/audit-structured-audio-coverage.mts'];
const pins = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
function jsonLine(value: string) {
  for (const line of value.split('\n')) {
    try { const parsed = JSON.parse(line); if (parsed && typeof parsed === 'object') return parsed; } catch {}
  }
  assert.fail('No actual JSON tool response in Main request: ' + value);
}

// Ordinary source and built Main/API/Pi/SSE, real supplied recording and its
// native PCM timeline. Main decisions are explicit free protocol fixtures.
// No semantic model, media generation or evaluated case is created or resumed.
for (const runtime of process.env.LIGHTMAO_TEST_RUNTIME_MATRIX === '1' ? ['source', 'built'] : ['source']) {
  test(`ordinary ${runtime} Main schedules audio coverage and rejects status-page phase completion`,
    { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
      const createApi: typeof sourceApi = runtime === 'built'
        ? (await import(resolve('dist/api/server.js'))).createApi : sourceApi;
      const createLocalAgent: typeof sourceAgent = runtime === 'built'
        ? (await import(resolve('dist/agent/server.js'))).createLocalAgent : sourceAgent;
      const root = await realpath(await mkdtemp('/tmp/lm-structured-audio-main-')), before = await pins();
      const originalPath = resolve('examples/游戏录屏.mp4'), original = await readFile(originalPath);
      const decoder = await detectFfmpeg(); assert(decoder);
      let local!: Awaited<ReturnType<typeof createLocalAgent>>, owner = '', project: any, session: any, reference: any;
      let run!: Run, serial = 0, round = 0, lastId = '', lastName = '', passed = false;
      let statusPage: any, focus: any, scheduledPlan: AgentPlan | undefined, rejectedPlan: AgentPlan | undefined;
      let step: PlanStep | undefined, previousEvidence: unknown;
      const wires: any[] = [], effects: any[] = [], errors: string[] = [], consumed: any[] = [];
      const prior: PlanStep = { id: 'remaining-game', status: 'pending', text: '完整游戏仍需逐阶段核验',
        acceptance: '玩法、像素、生成连续动作、全部声音和同步须有独立证据' };
      const upstream = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
          const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
          const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw), round };
          wires.push(wire);
          assert(body.stream, 'No semantic model request is authorized by this fixture');
          const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
          const system: string = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
          const sourcePins = [...new Set([...system.matchAll(/"sourceVersion":"([a-f0-9]{64})"/gu)].map(m => m[1]))];
          const contractPins = [...new Set([...system.matchAll(/"contractHash":"([a-f0-9]{64})"/gu)].map(m => m[1]))];
          const previous = () => {
            const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastId);
            assert(message, 'Main must receive the actual preceding result');
            return text(message.content);
          };
          let call: [string, any] | undefined;
          if (!report) {
            round++;
            if (round === 1) call = ['load_capabilities', { groups: ['game', 'perception'] }];
            if (round === 2) {
              assert(system.includes(reference.id), 'Original reference must be delivered to Main');
              call = ['list_references', { view: 'audio_fidelity', referenceId: reference.id, offset: 0, limit: 16 }];
            }
            if (round === 3) {
              statusPage = jsonLine(previous());
              assert.equal(statusPage.version, 'audio-fidelity-coverage-context-v1');
              assert.equal(statusPage.completeRecordedAudio, false); assert(!statusPage.audioAssessmentRef);
              assert.equal(sourcePins.length, 1); assert.equal(contractPins.length, 1);
              assert.equal(statusPage.referenceVersion, sha(original));
              step = { id: 'audio', status: 'in_progress', action: 'assess',
                text: '补齐原片音轨审阅', acceptance: '完整原片覆盖经宿主核验',
                target: { kind: 'audio', scope: 'whole-game', sourceVersion: sourcePins[0],
                  referenceId: statusPage.referenceId, referenceVersion: statusPage.referenceVersion },
                expectedEvidence: [{ kind: 'audio-assessment' }] };
              consumed.push({ sourceWireSha256: sha(raw), originalStatus: statusPage,
                sourceVersion: sourcePins[0], contractHash: contractPins[0] });
              call = ['update_plan', { contractHash: contractPins[0], steps: [prior, step] }];
            }
            if (round === 4) {
              assert(!previous().includes('"error"'), previous());
              scheduledPlan = local.workflows.view(owner, session.id).plan;
              const lines = system.split('\n').flatMap(line => {
                try { const v = JSON.parse(line); return v.protocol === 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1' ? [v] : []; }
                catch { return []; }
              });
              focus = lines.find(v => v.audioCoverageRead); assert(focus, system);
              assert.deepEqual(focus.target, step!.target);
              assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'list_references' } });
              assert.equal(body.tools.length, 1);
              const args = focus.next.parameters, schema = body.tools[0].function.parameters;
              assert.deepEqual(schema.required, Object.keys(args)); assert.equal(schema.additionalProperties, false);
              for (const [key, value] of Object.entries(args)) assert.deepEqual(schema.properties[key].enum, [value]);
              consumed.push({ sourceWireSha256: sha(raw), focus });
              call = [focus.next.tool, args];
            }
            if (round === 5) {
              const page = jsonLine(previous());
              assert.equal(page.completeRecordedAudio, false); assert(!page.audioAssessmentRef);
              assert(page.totalMissingIntervals > 0);
              assert(page.frameOrderCoverage.native.totalMissingIntervals > 0);
              assert(page.frameOrderCoverage.parentPcm.totalMissingIntervals > 0);
              assert.equal(page.totalReviews, 0); assert.equal(page.wholeGameAcceptance, false);
              assert.equal(page.semanticSynchronization, 'unverified');
              assert.equal(page.continuousAudiovisualFidelity, false);
              assert.deepEqual(local.workflows.view(owner, session.id).plan, scheduledPlan);
              assert.equal(contractPins.length, 1);
              consumed.push({ sourceWireSha256: sha(raw), nativePage: page });
              call = ['update_plan', { contractHash: contractPins[0], steps: [prior,
                { ...step!, status: 'completed', expectedEvidence: [{ kind: 'audio-assessment', ref: page.statusReceiptRef }] }] }];
            }
            if (round === 6) {
              assert(previous().includes('"error"'), previous());
              rejectedPlan = local.workflows.view(owner, session.id).plan;
              assert.deepEqual(rejectedPlan, scheduledPlan);
              assert.equal(contractPins.length, 1);
              call = ['update_plan', { contractHash: contractPins[0], steps: [prior,
                { ...step!, id: 'audio-renamed', text: 'Different words for the same full-track obligation',
                  acceptance: 'Host must verify the same original coverage' }] }];
            }
            if (round === 7) {
              assert(!previous().includes('"error"'), previous());
              assert(!system.includes('LIGHTMAO_GOAL_EXECUTION_FOCUS_V1'), 'Rewording must not reopen a claimed read');
              const plan = local.workflows.view(owner, session.id).plan!;
              assert.equal(plan.steps[1].status, 'in_progress'); assert.equal(plan.steps[1].completion, undefined);
            }
            assert(round <= 7);
          }
          if (call) assert(body.tools.some((t: any) => t.function.name === call![0]), 'Required native declaration absent');
          const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function',
            id: lastId = 'audio-coverage-native-' + ++serial, function: {
              name: lastName = call[0], arguments: JSON.stringify(call[1]) } }] }
            : { role: 'assistant', content: report
              ? JSON.stringify({ summary: '原音轨样本仍全部缺审阅；原状态页不能完成阶段，完整游戏继续未验收。' })
              : '已读实际音轨缺口，完整原片音轨和游戏目标仍未验收。' };
          const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
            id: 'explicit-unpaid-structured-audio', choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
          }) + '\n\n';
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
          wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
          res.end(reply);
        } catch (error) {
          errors.push((error as Error).stack || String(error));
          if (!res.headersSent) res.writeHead(500); res.end('{}');
        }
      });
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-audio-coverage-protocol',
        arkBase: 'http://127.0.0.1:' + (upstream.address() as any).port });
      const gateway = captureNativeGatewayBodies(api.app);
      api.app.addHook('onRequest', async req => {
        if (req.url.startsWith('/api/perception')) effects.push({ method: req.method, url: req.url });
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
      try {
        const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
        const inject = async (method: 'GET' | 'POST', url: string, payload?: object) => {
          const result = await local.app.inject({ method, url, headers, payload });
          assert.equal(result.statusCode, 200, result.body); return result.json();
        };
        await inject('GET', '/local/bootstrap');
        project = await inject('POST', '/local/projects', { name: 'Free structured audio coverage protocol', engine: 'Web' });
        await writeFile(join(project.root, 'index.html'), '<!doctype html><title>Free coverage protocol</title><p>Audio phase remains unverified.</p>');
        reference = await local.references.upload(owner, project.id, '游戏录屏.mp4', 'video/mp4',
          (async function* () { yield original; })());
        reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready', reference.error);
        session = await inject('POST', '/local/sessions', { projectId: project.id });
        const goal = local.workflows.create(owner, session.id, project.id,
          '用当前原片验证全部音轨，完整游戏玩法画面动作声音同步仍须逐项实证', 'ark', { evidencePolicy: 'artifact' });
        local.workflows.plan(owner, session.id, project.id, { steps: [prior] });
        previousEvidence = structuredClone(goal.runtime?.verifiedEvidence || []);
        run = await inject('POST', `/local/sessions/${session.id}/runs`,
          { mode: 'ark', workMode: 'goal', prompt: '核对当前原片音轨覆盖并校准阶段', referenceIds: [reference.id] });
        const deadline = Date.now() + 85000;
        while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
          await delay(25);
        run = local.store.get<Run>('run', run.id, owner)!;
        assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error); assert.equal(round, 7);
        assert.equal(local.workflows.goal(owner, session.id)!.status, 'active');
        assert.deepEqual(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence || [], previousEvidence);
        assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
        assert.equal(local.store.list('audio-fidelity-coverage', owner).length, 0);
        assert.equal(local.store.list('audio-assessment', owner).length, 0);
        assert.equal(local.store.list('playtest', owner).length, 0);
        assert.equal(api.store.list('perception-job', owner).length, 0); assert.equal(api.store.list('generation', owner).length, 0);
        assert(effects.every(e => e.method === 'GET'));
        const claims = local.store.list<any>('goal-execution-focus', owner).filter(c => c.audioCoverageRead);
        assert.equal(claims.length, 1); assert.equal(claims[0].dispatched, true); assert.equal(claims[0].id, focus.key);
        assert.equal(local.store.list('audio-coverage-status', owner).length, 2);
        assert.equal(sha(await readFile(originalPath)), sha(original));
        passed = true;
      } finally {
        const kinds = ['agent-goal', 'agent-plan', 'run', 'trace-head', 'trace-event', 'trace-payload',
          'tool-detail', 'tool-payload', 'goal-execution-focus', 'audio-coverage-status', 'reference-media',
          'reference-audio-timeline', 'audio-assessment', 'audio-fidelity-coverage', 'goal-completion-candidate'];
        const records = Object.fromEntries(kinds.map(kind => [kind, local.store.list(kind, owner)]));
        await local.app.close(); await api.app.close(); upstream.closeAllConnections();
        await new Promise<void>(done => upstream.close(() => done()));
        const after = await pins(), evidence = join(root, 'evidence.json');
        await writeFile(evidence, JSON.stringify({ protocol: 'structured-audio-coverage-native-v1', runtime, root,
          owner, project, sessionId: session?.id, referenceId: reference?.id, run, wires, gateway, consumed,
          effects, errors, round, serial, lastName, step, scheduledPlan, rejectedPlan, records, previousEvidence, decoder,
          sourceAtStart: before, sourceAtEnd: after, original: { path: originalPath, sha256: sha(original), bytes: original.length },
          passed, fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
          fullGoalComplete: false, semanticSynchronization: 'unverified' }, null, 2), { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ evidence, runtime, passed, requests: wires.length, errors }));
        assert.deepEqual(after, before);
      }
    });
}
