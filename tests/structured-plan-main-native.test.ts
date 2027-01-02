import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = ['apps/agent/server.ts', 'apps/agent/workflows.ts', 'apps/agent/structured-plan.ts',
  'apps/agent/main-action-arbitration.ts', 'apps/agent/main-preflight-focus.ts',
  'apps/agent/main-request-preparation.ts', 'apps/agent/main-request-context.ts',
  'apps/agent/main-request-source-intake.ts', 'apps/agent/main-request-source-deliveries.ts',
  'apps/agent/main-request-source-integration.ts', 'apps/agent/main-request-disposition.ts',
  'apps/agent/main-request-asset-candidates.ts',
  'apps/agent/game-asset-handoff-focus.ts', 'apps/agent/native-replay-focus.ts',
  'apps/agent/browser-replay-focus.ts', 'apps/agent/first-playtest-focus.ts',
  'apps/agent/audio-coverage-read-focus.ts', 'apps/agent/event-result-read-focus.ts',
  'apps/agent/motion-result-read-focus.ts',
  'apps/agent/main-request-execution-candidates.ts',
  'apps/agent/main-request-playtest-observation.ts', 'apps/agent/playtest-rendering-context.ts',
  'apps/agent/playtest-audio-recipe.ts', 'apps/agent/playtest-motion-wiring.ts',
  'apps/agent/goal-execution-focus.ts', 'apps/agent/goal-observer.ts', 'packages/shared/types.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/structured-plan-main-native.test.ts',
  'scripts/audit-plan-completion-runtime.mts',
  'tests/main-request-execution-candidates.test.ts', 'tests/main-request-playtest-observation.test.ts',
  'scripts/audit-structured-action-arbitration.mts', 'scripts/audit-main-playtest-observation.mts'];
const fingerprints = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
test('ordinary Main checks each structured phase, executes the chosen edit and replays original decision traces',
  { timeout: 60000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_STRUCTURED_PLAN_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-structured-main-'));
    const sourceAtStart = await fingerprints();
    const path = 'game.js', original = 'export const feedback = "weak";\n', changed = 'export const feedback = "clear";\n';
    const steps: PlanStep[] = [
      { id: 'read', text: '建立当前文件依据', acceptance: '当前文件已完整读取',
        // Completion refusal is tested before activating the read candidate.
        // Active paged read scheduling has its own native protocol fixture.
        status: 'pending', action: 'read', target: { path }, expectedEvidence: [{ kind: 'file', ref: path }] },
      { id: 'edit', text: '让反馈符合阶段要求', acceptance: '当前文件已包含修正',
        status: 'pending', action: 'edit', target: { path }, dependsOn: ['read'], expectedEvidence: [{ kind: 'file', ref: path }] },
    ];
    const requestBodies: { body: string; sha256: string; reply: string; replySha256: string }[] = [], errors: string[] = [];
    let api!: Awaited<ReturnType<typeof createApi>>, local!: Awaited<ReturnType<typeof createLocalAgent>>;
    let owner = '', session: any, project: any, started: Run | undefined, count = 0, lastCall = '', passed = false;
    let initial: AgentPlan | undefined, afterRejected: AgentPlan | undefined, finalPlan: AgentPlan | undefined;
    let beforeDrift: AgentPlan | undefined, afterDriftRejected: AgentPlan | undefined;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        assert.equal(body.stream, true);
        const wire = { body: raw, sha256: sha(raw), reply: '', replySha256: '' }; requestBodies.push(wire);
        const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        let call: [string, any] | undefined;
        let content = report ? JSON.stringify({ summary: '按真实文件完成两阶段；完整游戏目标仍需继续验证。' })
          : '本轮两阶段有当前文件证据，仍未完成完整游戏目标。';
        if (!report) {
          count++;
          const previous = () => text(body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall)?.content);
          if (count === 1) call = ['update_plan', { steps: [{ ...steps[0], status: 'completed' }, steps[1]] }];
          if (count === 2) {
            assert.match(previous(), /尚未完整读取/);
            afterRejected = local.workflows.view(owner, session.id).plan;
            assert.deepEqual(afterRejected, initial);
            assert.deepEqual(local.workflows.goal(owner, session.id)?.runtime?.verifiedEvidence, []);
            call = ['read_file', { path, offset: 0, limit: 4000 }];
          }
          if (count === 3) {
            assert(previous().includes(original.trim()));
            call = ['update_plan', { steps: [{ ...steps[0], status: 'completed' }, { ...steps[1], status: 'in_progress' }] }];
          }
          if (count === 4) {
            assert(!previous().includes('"error"'), previous());
            assert.equal(body.tool_choice, 'required');
            assert.deepEqual(body.tools.map((t: any) => t.function.name).toSorted(), ['edit_file', 'record_progress']);
            assert(JSON.stringify(body.messages).includes('LIGHTMAO_GOAL_EXECUTION_FOCUS_V1'));
            assert.equal(local.workflows.view(owner, session.id).plan?.steps[0].completion?.evidence[0].ref, join(project.root, path));
            beforeDrift = structuredClone(local.workflows.view(owner, session.id).plan);
            call = ['edit_file', { oldText: original.trim(), newText: changed.trim() }];
          }
          if (count === 5) {
            assert.equal(await readFile(join(project.root, path), 'utf8'), changed);
            call = ['update_plan', { steps: steps.map(s => ({ ...s, status: 'completed' })) }];
          }
          if (count === 6) {
            assert.match(previous(), /尚未完整读取/);
            afterDriftRejected = structuredClone(local.workflows.view(owner, session.id).plan);
            assert.deepEqual(afterDriftRejected, beforeDrift);
            assert.equal(body.tool_choice, undefined, 'a stale dependency must not focus another edit');
            call = ['read_file', { path, offset: 0, limit: 4000 }];
          }
          if (count === 7) {
            assert(previous().includes(changed.trim()));
            call = ['update_plan', { steps: steps.map(s => ({ ...s, status: 'completed' })) }];
          }
          if (count === 8) {
            assert(!previous().includes('"error"'), previous());
            assert(!JSON.stringify(body.messages).includes('LIGHTMAO_GOAL_EXECUTION_FOCUS_V1'));
            finalPlan = local.workflows.view(owner, session.id).plan;
            assert(finalPlan?.steps.every(s => s.status === 'completed' && s.completion?.evidence.length));
          }
          assert(count <= 8);
        }
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function',
          id: lastCall = 'structured-' + count, function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-structured-plan', choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
        }) + '\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply); res.end(wire.reply);
      } catch (error) {
        errors.push((error as Error).message);
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    api = await createApi({ dataDir: join(root, 'api'), demo: true,
      arkKey: 'unbilled-loopback-structured-fixture', arkBase: 'http://127.0.0.1:' + (upstream.address() as any).port });
    const gatewayWires = captureNativeGatewayBodies(api.app);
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
      project = await inject('POST', '/local/projects', { name: 'Structured phases fixture', engine: 'Web' });
      await writeFile(join(project.root, path), original);
      session = await inject('POST', '/local/sessions', { projectId: project.id });
      const goal = local.workflows.create(owner, session.id, project.id, '按录屏持续完成完整游戏复刻', 'ark', { evidencePolicy: 'artifact' });
      local.workflows.plan(owner, session.id, project.id, { steps });
      initial = local.workflows.view(owner, session.id).plan;
      started = await inject('POST', `/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'goal', goalIntent: 'continue', prompt: '继续' });
      const deadline = Date.now() + 30000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', started!.id, owner)?.status === 'running')
        await delay(20);
      const final = local.store.get<Run>('run', started!.id, owner)!;
      assert.deepEqual(errors, []); assert.equal(final.status, 'completed', final.error);
      assert.equal(count, 8); assert(afterRejected && finalPlan && beforeDrift && afterDriftRejected);
      assert.equal(local.workflows.goal(owner, session.id)?.id, goal.id);
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'active');
      assert.notEqual(beforeDrift!.steps[0].completion!.sourceVersion, finalPlan!.steps[0].completion!.sourceVersion);
      assert.equal(finalPlan!.steps[0].completion!.sourceVersion, finalPlan!.steps[1].completion!.sourceVersion);
      assert.equal(finalPlan!.steps[0].completion!.evidence[0].sha256, sha(changed));
      assert.equal(finalPlan!.steps[1].completion!.evidence[0].sha256, sha(changed));
      const events = local.traces.events(owner, started!.id);
      assert.equal(events.integrity, true);
      const decisions = local.store.list<any>('trace-event', owner).filter(e => e.kind === 'goal.action.arbitrated')
        .map(e => JSON.parse(local.store.get<any>('trace-payload', e.payloadRef, owner)!.text));
      assert(decisions.length >= 6);
      for (const archived of decisions) assert.equal(arbitrateMainActions(archived.snapshot).sha256, archived.sha256);
      const preparations = local.store.list<any>('trace-event', owner).filter(e => e.kind === 'goal.request.prepared')
        .map(e => JSON.parse(local.store.get<any>('trace-payload', e.payloadRef, owner)!.text));
      assert.equal(preparations.length, count);
      for (const d of decisions) {
        assert(preparations.some(p => p.sha256 === d.snapshot.preparation?.sha256));
        assert.equal(d.snapshot.preparation.progressGranted, false);
        assert(d.candidates.find((c: any) => c.kind === 'asset').reasons.some((r: string) =>
          r === 'asset:source-delivery-missing'));
        assert(d.candidates.find((c: any) => c.kind === 'integration').reasons.some((r: string) =>
          r === 'source-deliveries:task-missing'));
      }
      const executionOperations = ['media-wiring', 'browser-replay', 'first-godot-playtest',
        'first-browser-playtest', 'reviewed-execution', 'planned-repair', 'main-file-creation'];
      for (const preparation of preparations) {
        for (const operation of executionOperations) {
          const record = preparation.records.find((r: any) => r.stage === 'execution' && r.facts.operation === operation);
          assert(record, `Missing internal execution candidate ${operation}`);
          assert(['selected', 'deferred', 'unavailable'].includes(record.facts.disposition));
          if (record.facts.disposition !== 'selected') assert(record.reasons.length);
        }
      }
      assert(preparations.some(p => p.records.some((r: any) => r.facts.operation === 'planned-repair' &&
        r.status === 'ready' && r.facts.disposition === 'selected')));
      assert(decisions.some(d => d.selected?.kind === 'execution'));
      assert(events.events.some(e => e.kind === 'goal.action.calibrated'));
      assert.equal(events.events.filter(e => e.kind === 'goal.action.executed').length, 1);
      assert.equal(local.store.list('tool-detail', owner).filter((d: any) => d.name === 'edit_file').length, 1);
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(api.store.list('perception-job', owner).length, 0);
      passed = true;
    } finally {
      const records = Object.fromEntries(['trace-event', 'trace-head', 'trace-payload', 'tool-detail', 'tool-payload', 'agent-plan', 'agent-goal',
        'goal-checkpoint', 'goal-execution-focus', 'goal-completion-candidate', 'run']
        .map(kind => [kind, local.store.list(kind, owner)]));
      const apiRecords = Object.fromEntries(['generation', 'perception-job'].map(kind => [kind, api.store.list(kind, owner)]));
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const evidence = join(root, 'evidence.private.json');
      const sourceAtEnd = await fingerprints();
      await writeFile(evidence, JSON.stringify({ protocol: 'native-structured-plan-runtime-v2', runtime, root, owner, project, started,
        initial, afterRejected, beforeDrift, afterDriftRejected, finalPlan, requestBodies, gatewayWires, errors, count, records, apiRecords,
        passed, sourceAtStart, sourceAtEnd,
        fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2),
      { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, runtime, passed, requests: requestBodies.length, errors }));
      assert.deepEqual(sourceAtEnd, sourceAtStart);
    }
  });
