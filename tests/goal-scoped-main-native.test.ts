import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { readGoalAmendmentLineage } from '../apps/agent/goal-scoped-amendment.ts';
import { verifyGoalRecoveryContext } from '../apps/agent/goal-recovery-context.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { Run, Session, ToolDetail } from '../packages/shared/types.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : '';
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => resolve = done);
  return { promise, resolve };
}
function reply(res: ServerResponse, calls: Array<[string, object]>, content: string, count: number) {
  const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([name, args], index) => ({
    index, id: `scoped-main-${count}-${index}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  })) } : { role: 'assistant', content };
  const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
    id: 'explicit-unbilled-scoped-main', choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n';
  const raw = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
  res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(raw);
  return raw;
}

for (const staleTerminal of [false, true])
test('ordinary authenticated running Main appends complete scoped constraints and refuses both old responses' +
  (staleTerminal ? ' including a terminal reply' : ' with tool batches'),
  { timeout: 60000 }, async t => {
    const root = await realpath(await mkdtemp('/tmp/lm-scoped-main-'));
    const built = process.env.LIGHTMAO_SCOPED_MAIN_RUNTIME === 'dist';
    const createApi: typeof sourceApi = built
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = built
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined,
      api: Awaited<ReturnType<typeof createApi>> | undefined;
    let owner = '', sessionId = '', goalId = '', mainId = '', count = 0;
    let firstHash = '', secondHash = '';
    const firstReady = deferred(), firstRelease = deferred(),
      secondReady = deferred(), secondRelease = deferred();
    const constraints = [
      '保留完整原始目标。只调整已声明的技能伤害模块。\n' +
        '全部玩法、角色身份、连续动作和完整音轨同步都必须按原规格终验。'.repeat(85) + '\nFIRST_FULL_TERMINAL_CONSTRAINT',
      '再次核对已声明技能模块；原始目标和所有前序约束逐字保留。\nSECOND_FULL_TERMINAL_CONSTRAINT',
    ];
    const wires: Array<{ request: string; sha256: string; reply?: string }> = [], errors: string[] = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        assert.equal(body.stream, true);
        const wire = { request: raw, sha256: hash(raw), reply: '' }; wires.push(wire);
        const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        const calls: Array<[string, object]> = [];
        if (!report) {
          count++;
          const marker = system.match(/<lightmao-goal-contract>\n([\s\S]*?)\n<\/lightmao-goal-contract>/u);
          assert(marker, 'actual model request must contain a normative contract');
          const policy = JSON.parse(marker[1]);
          assert.equal(policy.goalId, goalId);
          if (count === 3 || count === 6) {
            const declaration = body.tools.find((tool: any) => tool.function.name === 'update_plan')?.function;
            assert(declaration?.parameters.required.includes('contractHash'));
            assert.equal(declaration.parameters.properties.contractHash.const, policy.contractHash);
          }
          if (count === 1) calls.push(['read_file', { path: 'gameplay/rules.js', limit: 1000 }]);
          else if (count === 2) {
            assert(body.tools.some((tool: any) => tool.function.name === 'write_file'),
              'stale mutation fixture must use a genuinely declared write tool');
            firstReady.resolve(); await firstRelease.promise;
            calls.push(['write_file', { path: 'gameplay/rules.js', content: 'export const damage=999;\n' }],
              ['read_file', { path: 'runtime/animation.js', limit: 1000 }]);
          } else if (count === 3) {
            assert.equal(policy.contractHash, firstHash);
            assert.deepEqual(policy.userConstraints.map((c: any) => c.text), [constraints[0]]);
            assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes('MAIN_REQUEST_GOAL_CHANGED')));
            calls.push(['update_plan', { contractHash: firstHash, steps: [{
              id: 'read-contract', text: '按完整当前约束回读合同',
              acceptance: '实际回读当前合同，不授予最终验收', status: 'in_progress',
              action: 'read', target: { path: 'docs/game-contract.json' },
              expectedEvidence: [{ kind: 'file', ref: 'docs/game-contract.json' }],
            }] }]);
          } else if (count === 4) {
            assert.equal(policy.contractHash, firstHash);
            calls.push(['read_file', {}]);
          } else if (count === 5) {
            assert(body.messages.some((m: any) => m.role === 'tool' &&
              text(m.content).includes('Free native Main boundary fixture')));
            secondReady.resolve(); await secondRelease.promise;
            if (!staleTerminal)
              calls.push(['write_file', { path: 'gameplay/rules.js', content: 'export const damage=777;\n' }]);
          } else if (count === 6) {
            assert.equal(policy.contractHash, secondHash);
            assert.deepEqual(policy.userConstraints.map((c: any) => c.text), constraints);
            calls.push(['update_plan', { contractHash: secondHash, steps: [{
              id: 'read-audio', text: '按全部原始义务和两次当前约束回读音轨模块',
              acceptance: '实际回读当前音轨模块，不授予最终验收', status: 'in_progress',
              action: 'read', target: { path: 'runtime/audio.js' },
              expectedEvidence: [{ kind: 'file', ref: 'runtime/audio.js' }],
            }] }]);
          } else if (count === 7) {
            calls.push(['read_file', {}]);
          } else {
            assert.equal(count, 8);
            assert.equal(policy.contractHash, secondHash);
            assert.deepEqual(policy.userConstraints.map((c: any) => c.text), constraints);
            assert(body.messages.some((m: any) => m.role === 'tool' && text(m.content).includes('export {damage}')));
          }
        }
        wire.reply = reply(res, calls, report
          ? JSON.stringify({ summary: '已核对两次完整用户约束，旧响应的工具未执行。原始验收仍待真实运行证据。' })
          : '两次约束已读取，旧响应未改写原模块；最终验收仍未完成。', count);
      } catch (error) {
        errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
        firstReady.resolve(); secondReady.resolve();
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const executor = new IsolatedExecutor(join(root, 'agent'));
    t.after(async () => {
      firstRelease.resolve(); secondRelease.resolve();
      await local?.app.close(); await executor.close(); await api?.app.close();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(done => upstream.close(() => done()));
      if (process.env.LIGHTMAO_SCOPED_MAIN_CAPTURE !== '1') await rm(root, { recursive: true, force: true });
    });
    api = await createApi({ dataDir: join(root, 'api'), demo: true,
      arkKey: 'explicit-unbilled-scoped-main-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['writer', 'workspace']) {
      const enabled: { statusCode: number; body: string } = await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id,
        headers, payload: { installed: true, enabled: true } });
      assert.equal(enabled.statusCode, 200, enabled.body);
    }
    const invoke = (url: string, payload?: object) =>
      local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
    assert.equal((await invoke('/local/bootstrap')).statusCode, 200);
    const project = (await invoke('/local/projects', { name: 'Free running Main boundaries', engine: 'Web' })).json();
    const files = {
      'index.html': '<!doctype html><canvas></canvas>',
      'gameplay/rules.js': 'export const damage=2;\n',
      'runtime/animation.js': 'export {damage} from "../gameplay/rules.js";\n',
      'runtime/audio.js': 'export {damage} from "./animation.js";\n',
      'docs/game-contract.json': JSON.stringify({ entry: 'index.html',
        observedFacts: ['Free native Main boundary fixture; no game acceptance.'], timeUnit: 'seconds',
        modules: { entry: { path: 'index.html', owner: 'main' },
          rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
          animation: { path: 'runtime/animation.js', owner: 'framework' },
          audio: { path: 'runtime/audio.js', owner: 'framework' } },
        events: { hit: { producer: { path: 'gameplay/rules.js' },
          consumers: [{ path: 'runtime/animation.js' }, { path: 'runtime/audio.js' }] } } }),
    };
    for (const [path, content] of Object.entries(files))
      await executor.file(project.root, true, 'write_file', { path, content });
    const originalSource = await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
    sessionId = (await invoke('/local/sessions', { projectId: project.id })).json().id;
    const original = local.workflows.create(owner, sessionId, project.id,
      '修复原模块、角色、连续动作及完整同步音轨，保留所有原始验收义务。', 'ark',
      { evidencePolicy: 'artifact', visualMinScore: 90 });
    goalId = original.id;
    const skill = await api.app.inject({ method:'POST', url:'/api/skills', headers, payload:{
      name:'Scope fixture',description:'Check source scope',category:'测试',content:'# Inspect the source',
      enabled:true,scope:{kind:'global'},
    }});
    assert.ok(skill.statusCode < 300,skill.body);
    const skillIds = [skill.json().id];
    const response = await invoke('/local/sessions/' + sessionId + '/runs',
      { prompt: '继续', mode: 'ark', workMode: 'goal',goalIntent:'continue',skillIds });
    assert.equal(response.statusCode, 200, response.body);
    mainId = response.json<Run>().id;
    await firstReady.promise; assert.deepEqual(errors, []);
    const scope = { kind: 'local', expectedGoalContractHash: original.contractHash,
      expectedGameContractSha256: hash(files['docs/game-contract.json']),
      expectedMainSourceSha256: originalSource.sha256, moduleIds: ['rules'], eventIds: [] };
    const originalRunCount = local.store.list('run', owner).length;
    const relevant = () => ['agent-goal', 'goal-contract', 'goal-user-amendment-v1', 'run', 'session']
      .map(kind => local!.store.list(kind, owner));
    const before = relevant();
    for (const bad of [
      { goalAmendmentScope: { ...scope, expectedMainSourceSha256: 'a'.repeat(64) } },
      { goalAmendmentScope: { ...scope, moduleIds: ['missing'] } },
      { goalAmendmentScope: scope, skillIds: ['new-authority'] },
      {},
    ]) {
      const refused = await invoke('/local/sessions/' + sessionId + '/runs',
        { prompt: constraints[0], mode: 'ark', goalIntent: 'amend', ...bad });
      assert.equal(refused.statusCode, 409, refused.body); assert.deepEqual(relevant(), before);
    }
    // The real session write fails inside the normative receipt transaction.
    // Both the DB and the controlled Main's runtime object must remain usable.
    local.store.db.exec(`CREATE TRIGGER reject_scoped_main_session BEFORE UPDATE ON records
      WHEN OLD.kind='session' AND EXISTS(
        SELECT 1 FROM records WHERE kind='goal-user-amendment-v1')
      BEGIN SELECT RAISE(ABORT,'free native scoped session commit rejection'); END;`);
    try {
      const refused = await invoke('/local/sessions/' + sessionId + '/runs',
        { prompt: constraints[0], mode: 'ark', goalIntent: 'amend', goalAmendmentScope: scope });
      assert.equal(refused.statusCode, 500, refused.body);
      assert.deepEqual(relevant(), before);
    } finally { local.store.db.exec('DROP TRIGGER reject_scoped_main_session'); }
    const first = await invoke('/local/sessions/' + sessionId + '/runs',
      { prompt: constraints[0], mode: 'ark', goalIntent: 'amend', goalAmendmentScope: scope });
    assert.equal(first.statusCode, 200, first.body); assert.equal(first.json<Run>().id, mainId);
    firstHash = local.workflows.goal(owner, sessionId)!.contractHash!;
    assert.notEqual(firstHash, original.contractHash);
    assert.equal(local.store.list('run', owner).length, originalRunCount);
    firstRelease.resolve();
    await secondReady.promise; assert.deepEqual(errors, []);
    const second = await invoke('/local/sessions/' + sessionId + '/runs',
      { prompt: constraints[1], mode: 'ark', goalIntent: 'amend',skillIds,
        goalAmendmentScope: { ...scope, expectedGoalContractHash: firstHash } });
    assert.equal(second.statusCode, 200, second.body); assert.equal(second.json<Run>().id, mainId);
    assert.deepEqual(second.json<Run>().skillIds,skillIds);
    secondHash = local.workflows.goal(owner, sessionId)!.contractHash!;
    secondRelease.resolve();
    const deadline = Date.now() + 25000;
    while (!errors.length && local.store.get<Run>('run', mainId, owner)?.status === 'running' &&
      Date.now() < deadline) await delay(20);
    const final = local.store.get<Run>('run', mainId, owner)!;
    assert.deepEqual(errors, []); assert.equal(final.status, 'completed', final.error);
    assert.equal(count, 8);
    const goal = local.workflows.goal(owner, sessionId)!;
    assert.equal(goal.id, original.id); assert.equal(goal.objective, original.objective);
    assert.notEqual(goal.status, 'completed'); assert.equal(goal.completion, undefined);
    const lineage = readGoalAmendmentLineage(local.store, owner, goalId, sessionId, project.id,
      original.contractHash!, secondHash);
    assert.equal(lineage.receipts.length, 2); assert.equal(lineage.entirelyLocal, true);
    const session = local.store.get<Session>('session', sessionId, owner)!;
    assert.equal(session.activeRunId, undefined);
    for (const receipt of lineage.receipts) {
      const message = session.messages.find(m => m.id === receipt.request.messageId)!;
      assert.equal(message.role, 'user'); assert.equal(message.runId, mainId);
      assert.equal(message.text, receipt.request.text);
    }
    const beforeRecoveryRead = relevant();
    const recoverySources = verifyGoalRecoveryContext({ store: local.store, scope: {
      ownerId: owner, projectId: project.id, sessionId, goalId, runId: mainId,
      contractHash: local.workflows.goal(owner, sessionId)!.contractHash!,
    } });
    assert.equal(recoverySources.status, 'verified', recoverySources.errorClass);
    for (const receipt of lineage.receipts)
      assert(recoverySources.refs.some(ref =>
        ref.kind === 'goal-user-amendment-v1' && ref.id === receipt.id),
      'the recovery witness must retain each genuine live amendment receipt');
    assert.deepEqual(relevant(), beforeRecoveryRead);
    assert.equal(local.store.list('run', owner).length, originalRunCount);
    assert.deepEqual(await executor.file(project.root, false, 'fingerprint_project', {}), originalSource);
    assert.equal(await readFile(join(project.root, 'gameplay/rules.js'), 'utf8'), files['gameplay/rules.js']);
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.runId === mainId);
    const oldIds = ['scoped-main-2-0', 'scoped-main-2-1',
      ...(!staleTerminal ? ['scoped-main-5-0'] : [])];
    for (const id of oldIds) {
      const detail = details.find(d => d.toolCallId === id)!;
      assert(detail && detail.isError);
      assert(local.store.get<any>('tool-payload', detail.id, owner)!.text.includes('MAIN_REQUEST_GOAL_CHANGED'));
    }
    for (const id of ['scoped-main-4-0', 'scoped-main-7-0'])
      assert.equal(details.find(d => d.toolCallId === id)?.isError, false,
        'fresh Main must execute actual current read after its current plan refresh');
    assert.equal(local.store.list<any>('trace-event', owner)
      .filter(e => e.kind === 'goal.request.stale_terminal_refused').length, staleTerminal ? 1 : 0);
    assert.equal(local.store.list('playtest', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    if (process.env.LIGHTMAO_SCOPED_MAIN_CAPTURE === '1') {
      const paths = ['apps/agent/server.ts', 'apps/agent/goal-scoped-amendment.ts',
        'apps/agent/goal-recovery-context.ts',
        'apps/agent/session-runtime.ts', 'apps/agent/goal-contract-lineage.ts',
        'apps/agent/sessions.ts', 'apps/agent/goal-observer.ts',
        'apps/agent/request-context.ts', 'apps/agent/main-request-context.ts',
        'node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js',
        ...(built ? ['dist/agent/server.js', 'dist/api/server.js'] : []),
        'dist/runtime/file-worker.cjs', 'tests/goal-scoped-main-native.test.ts'];
      const identities = await Promise.all(paths.map(async path => {
        const bytes = await readFile(join(import.meta.dirname, '..', path));
        return { path, bytes: bytes.length, sha256: hash(bytes) };
      }));
      await writeFile(join(root, 'capture.private.json'), JSON.stringify({
        protocol: 'free-scoped-main-native-capture-v1', runtime: built ? 'dist' : 'source', staleTerminal,
        owner, project, sessionId, mainId, constraints, originalGoal: original, originalSource,
        final, identities, wires, gatewayWires, oldIds, errors,
        paidRequests: 0, grantsAcceptance: false, wholeGameFidelityProven: false,
      }, null, 2), { mode: 0o600, flag: 'wx' });
      t.diagnostic('Scoped Main native capture: ' + root);
    }
  });
