import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import type { AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const monitored = [
  'apps/agent/server.ts', 'apps/agent/structured-read-focus.ts', 'apps/agent/structured-plan.ts',
  'apps/agent/workflows.ts', 'apps/agent/goal-observer.ts', 'apps/agent/read-coverage.ts',
  'apps/agent/goal-execution-focus.ts', 'apps/agent/main-request-execution-candidates.ts',
  'apps/agent/main-action-arbitration.ts', 'apps/agent/main-preflight-focus.ts',
  'apps/agent/main-request-preparation.ts', 'apps/agent/file-worker.ts', 'apps/agent/sandbox.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/structured-read-main-native.test.ts',
  'tests/structured-read-focus.test.ts', 'scripts/audit-structured-read.mts',
];
const fingerprints = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
for (const scenario of ['paged', 'source-drift'] as const)
test(`ordinary Main structured reads: ${scenario}`,
  { timeout: 60000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_STRUCTURED_READ_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-structured-read-main-'));
    const sourceAtStart = await fingerprints();
    const path = 'game.js', original = ('// 汉字🙂\n').repeat(1300) + 'export const feedback = "weak";\n';
    const changed = scenario === 'source-drift' ? original + '// external source change\n'
      : original.replace('"weak"', '"clear"');
    const steps: PlanStep[] = [
      { id: 'read', text: '建立当前文件依据', acceptance: '完整回读原文件',
        status: 'in_progress', action: 'read', target: { path }, expectedEvidence: [{ kind: 'file', ref: path }] },
      { id: 'edit', text: '调整反馈', acceptance: '当前文件包含修正',
        status: 'pending', action: 'edit', target: { path }, dependsOn: ['read'], expectedEvidence: [{ kind: 'file', ref: path }] },
    ];
    assert(original.length > 8000 && original.length < 12000);
    const requestBodies: any[] = [], errors: string[] = [];
    let api!: Awaited<ReturnType<typeof createApi>>, local!: Awaited<ReturnType<typeof createLocalAgent>>;
    let owner = '', session: any, project: any, started: Run | undefined, count = 0, lastCall = '', passed = false;
    let initial: AgentPlan | undefined, beforeDrift: AgentPlan | undefined, afterRejected: AgentPlan | undefined;
    let finalPlan: AgentPlan | undefined;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        const wire = { body: raw, sha256: sha(raw), reply: '', replySha256: '' }; requestBodies.push(wire);
        assert.equal(body.stream, true);
        const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        let call: [string, object] | undefined;
        const previous = () => JSON.stringify(body.messages.find((m: any) =>
          m.role === 'tool' && m.tool_call_id === lastCall)?.content || '');
        if (!report) {
          count++;
          if (scenario === 'source-drift') {
            if (count === 1) {
              assert.deepEqual(body.tools.map((t: any) => t.function.name), ['read_file']);
              assert.deepEqual(body.tools[0].function.parameters,
                { type: 'object', properties: {}, additionalProperties: false });
              await writeFile(join(project.root, path), changed);
              call = ['read_file', {}];
            }
            if (count === 2) assert(previous().includes('结构化回读执行前校准失败'), previous());
            assert(count <= 2);
          } else {
          if ([1, 2, 3, 8, 9, 10].includes(count)) {
            assert.deepEqual(body.tools.map((t: any) => t.function.name), ['read_file']);
            assert.deepEqual(body.tools[0].function.parameters,
              { type: 'object', properties: {}, additionalProperties: false });
            assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'read_file' } });
            assert.equal(body.parallel_tool_calls, false);
            assert(JSON.stringify(body.messages).includes('structuredRead'));
            const current = local.workflows.view(owner, session.id).plan!;
            assert.equal(current.steps[0].status, 'in_progress'); assert.equal(current.steps[0].completion, undefined);
            call = ['read_file', {}];
          }
          if (count === 4) {
            assert.equal(body.tool_choice, undefined);
            assert(previous().includes('nextOffset'));
            call = ['update_plan', { steps: [{ ...steps[0], status: 'completed' }, { ...steps[1], status: 'in_progress' }] }];
          }
          if (count === 5) {
            assert(!previous().includes('尚未完整读取'), previous());
            assert.equal(body.tool_choice, 'required');
            assert.deepEqual(body.tools.map((t: any) => t.function.name).toSorted(), ['edit_file', 'record_progress']);
            beforeDrift = structuredClone(local.workflows.view(owner, session.id).plan);
            call = ['edit_file', { oldText: '"weak"', newText: '"clear"' }];
          }
          if (count === 6) {
            assert.equal(await readFile(join(project.root, path), 'utf8'), changed);
            call = ['update_plan', { steps: steps.map(s => ({ ...s, status: 'completed' })) }];
          }
          if (count === 7) {
            assert(previous().includes('尚未完整读取'), previous());
            afterRejected = structuredClone(local.workflows.view(owner, session.id).plan);
            assert.deepEqual(afterRejected, beforeDrift);
            assert.equal(body.tool_choice, undefined);
            call = ['update_plan', { steps }];
          }
          if (count === 11) {
            assert.equal(body.tool_choice, undefined);
            call = ['update_plan', { steps: steps.map(s => ({ ...s, status: 'completed' })) }];
          }
          if (count === 12) {
            finalPlan = local.workflows.view(owner, session.id).plan;
            assert(finalPlan?.steps.every(s => s.status === 'completed' && s.completion?.evidence.length));
            assert.equal(body.tool_choice, undefined);
          }
          assert(count <= 12);
          }
        }
        const content = report ? JSON.stringify({ summary: '完成文件回读和两阶段校准；完整游戏目标仍需继续验证。' })
          : '文件阶段已校准，完整游戏目标仍未验证。';
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function',
          id: lastCall = 'read-main-' + count, function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-structured-read', choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
        }) + '\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply); res.end(wire.reply);
      } catch (error) {
        errors.push((error as Error).stack || String(error));
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    api = await createApi({ dataDir: join(root, 'api'), demo: true,
      arkKey: 'unbilled-loopback-read-fixture', arkBase: 'http://127.0.0.1:' + (upstream.address() as any).port });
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
      project = await inject('POST', '/local/projects', { name: 'Structured original paged read fixture', engine: 'Web' });
      await writeFile(join(project.root, path), original);
      session = await inject('POST', '/local/sessions', { projectId: project.id });
      local.workflows.create(owner, session.id, project.id, '按录屏持续完成完整游戏复刻', 'ark', { evidencePolicy: 'artifact' });
      local.workflows.plan(owner, session.id, project.id, { steps });
      initial = local.workflows.view(owner, session.id).plan;
      started = await inject('POST', `/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'goal', prompt: '继续' });
      const deadline = Date.now() + 30000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', started!.id, owner)?.status === 'running')
        await delay(20);
      const final = local.store.get<Run>('run', started!.id, owner)!;
      assert.deepEqual(errors, []); assert.equal(final.status, 'completed', final.error);
      assert.equal(count, scenario === 'paged' ? 12 : 2);
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'active');
      if (scenario === 'paged') {
      assert(beforeDrift && afterRejected && finalPlan);
      assert.notEqual(beforeDrift!.steps[0].completion!.sourceVersion, finalPlan!.steps[0].completion!.sourceVersion);
      assert(finalPlan!.steps.every(s => s.completion!.evidence[0].sha256 === sha(changed)));
      const events = local.traces.events(owner, started!.id);
      assert.equal(events.integrity, true);
      const trace = local.store.list<any>('trace-event', owner), payload = (e: any) =>
        JSON.parse(local.store.get<any>('trace-payload', e.payloadRef, owner)!.text);
      const decisions = trace.filter(e => e.kind === 'goal.action.arbitrated').map(payload);
      assert.equal(decisions.length, 12);
      for (const decision of decisions) assert.equal(arbitrateMainActions(decision.snapshot).sha256, decision.sha256);
      assert.equal(events.events.filter(e => e.kind === 'goal.action.executed').length, 7);
      assert.equal(local.store.list<any>('tool-detail', owner).filter(d => d.name === 'read_file').length, 6);
      assert.equal(local.store.list<any>('goal-execution-focus', owner).filter(d => d.structuredRead && d.dispatched).length, 6);
      } else {
        assert.equal(local.store.list<any>('tool-detail', owner).filter(d => d.name === 'read_file').length, 1);
        assert(local.store.list<any>('tool-detail', owner).filter(d => d.name === 'read_file').every(d => d.isError));
        assert(local.store.list<any>('goal-execution-focus', owner).every(d => !d.dispatched));
        assert.equal(local.traces.events(owner, started!.id).events.filter(e => e.kind === 'goal.action.executed').length, 0);
        assert(local.workflows.view(owner, session.id).plan!.steps.every(s => !s.completion));
      }
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(api.store.list('perception-job', owner).length, 0);
      passed = true;
    } finally {
      const records = Object.fromEntries(['trace-event', 'trace-head', 'trace-payload', 'tool-detail', 'tool-payload',
        'agent-plan', 'agent-goal', 'goal-checkpoint', 'goal-execution-focus', 'goal-completion-candidate', 'run']
        .map(kind => [kind, local.store.list(kind, owner)]));
      const apiRecords = Object.fromEntries(['generation', 'perception-job'].map(kind => [kind, api.store.list(kind, owner)]));
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const evidence = join(root, 'evidence.private.json'), sourceAtEnd = await fingerprints();
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-structured-read-v1', scenario, runtime, root, owner, project, started,
        original, changed, initial, beforeDrift, afterRejected, finalPlan, requestBodies, gatewayWires,
        errors, count, records, apiRecords, passed, sourceAtStart, sourceAtEnd,
        fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, runtime, passed, requests: requestBodies.length, errors }));
      assert.deepEqual(sourceAtEnd, sourceAtStart);
    }
  });
