import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { AgentGoal, Run, Session, ToolDetail } from '../packages/shared/types.ts';
const hash = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const control = false;
const textOf = (v: unknown): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => textOf(p.text)).join('\n') : JSON.stringify(v);
const calls = (key: string, name: string, args: unknown) => ({
  role: 'assistant', tool_calls: [{ index: 0, id: key, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }],
});
function sse(res: ServerResponse, delta: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [[delta, null], [{}, 'tool_calls' in delta ? 'tool_calls' : 'stop']])
    res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-source-submission',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
    }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
const gameSource = 'import {increment} from "./rules.js";\nexport function createGame(){return {count:0};}\nexport function updateGame(state){state.count=increment(state.count);}\n';
const rulesSource = 'export const increment = value => value + 1;\n';
const remaining = ['Main must integrate the original modules and verify actual browser input; whole-game art/motion/audio fidelity remains unproved.'];
for (const scenario of ['running', 'initializing', 'never-started'] as const) {
const queued = scenario !== 'running', neverStarted = scenario === 'never-started';
test(`a Main loop stop preserves an existing ${scenario} source child through native submission, current Main planning/review/application and real browser input`,
  { timeout: 60000 }, async t => {
  const preservationPath = process.env.LIGHTMAO_LOOP_CHILD_PRESERVATION_SEAL;
  if (preservationPath) {
    const seal = JSON.parse(await readFile(preservationPath, 'utf8'));
    assert(seal.verified && seal.previousCasesVerified.length === 16);
    for (const [path, expected] of Object.entries(seal.fingerprints))
      assert.equal(hash(await readFile(join(seal.dir, path))), expected,
        'An original experiment must be terminal and preserved before this local validation');
  }
  const dir = await realpath(await mkdtemp('/tmp/lm-native-source-submit-'));
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let driver: BrowserDriver | undefined;
  let owner = '', taskId = '', sessionId = '';
  let goal: AgentGoal;
  const errors: string[] = [], childWires: any[] = [], mainWires: any[] = [];
  const reviewerWires: any[] = [];
  let releaseReviewers!: () => void, reviewersReached!: () => void;
  const reviewerGate = new Promise<void>(resolve => releaseReviewers = resolve);
  const reviewersReady = new Promise<void>(resolve => reviewersReached = resolve);
  const rebaseWires: any[] = [];
  const dispositionWires: any[] = [];
  let retriedDisposition = false;
  let mainEntryRead = false;
  let reachedInitialization!: () => void, allowInitialization!: () => void;
  const initializationReady = new Promise<void>(resolve => reachedInitialization = resolve);
  const initializationGate = new Promise<void>(resolve => allowInitialization = resolve);
  let stoppedControl!: () => void;
  const controlReached = new Promise<void>(resolve => stoppedControl = resolve);
  const heldResponses: ServerResponse[] = [];
  let reachedChildWrite!: () => void, allowChildWrite!: () => void;
  const childReady = new Promise<void>(resolve => reachedChildWrite = resolve);
  const preterminalGate = new Promise<void>(resolve => allowChildWrite = resolve);
  const upstream = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => textOf(m.content)).join('\n');
      const tools = body.tools?.map((v: any) => v.function.name) ?? [];
      if (system.includes('你是 LightMao 的独立子 Agent')) {
        if (body.messages.some((m: any) => textOf(m.content).includes('QUEUE_SLOT_NATIVE_'))) {
          reviewerWires.push(body);
          if (reviewerWires.length === 2) reviewersReached();
          heldResponses.push(response);
          await reviewerGate;
          sse(response, { role: 'assistant', content: '原始独立审阅已结束，没有写入或验收。' });
          return;
        }
        childWires.push(body);
        const count = childWires.length;
        assert.equal(tools.includes('submit_subagent_source'), !control);
        if (count === 1) sse(response, calls('child-contract', 'read_file', { path: 'docs/game-contract.json' }));
        else if (count === 2) {
          reachedChildWrite();
          heldResponses.push(response);
          await preterminalGate;
          sse(response, calls('child-game', 'write_file', { path: 'gameplay/game.js', content: gameSource }));
        }
        else if (control) {
          if (count >= 9) {
            heldResponses.push(response);
            stoppedControl();
          } else sse(response, calls('control-self-read-' + count, 'read_file', { path: 'gameplay/game.js' }));
        } else if (count === 3)
          sse(response, calls('child-failed-submit', 'submit_subagent_source', { summary: 'Both original modules ready', remaining: [] }));
        else if (count === 4) {
          const failed = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'child-failed-submit');
          assert(failed && textOf(failed.content).includes('完整源码提交未通过'));
          assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'running');
          sse(response, calls('child-rules', 'write_file', { path: 'gameplay/rules.js', content: rulesSource }));
        } else {
          assert.equal(count, 5, 'Successful source submission must yield before a sixth child SDK request');
          sse(response, calls('child-original-submit', 'submit_subagent_source', { summary: 'Both actual assigned modules written', remaining }));
        }
        return;
      }
      if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        sse(response, { role: 'assistant', content: JSON.stringify({ summary: '已审阅、核验和合并私有模块；实际还原验收仍待证据。' }) });
        return;
      }
      const choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
      if (choice === 'update_plan') {
        sse(response, calls('native-source-plan', 'update_plan', {
          objective: goal.objective, contractHash: goal.contractHash,
          steps: [{ id: 'original-source-review', text: '审阅真实源交付并核验主工程运行',
            acceptance: '保留原Goal完整范围与未完视觉/动作/音频义务', status: 'in_progress' }],
        }));
        return;
      }
      // The prior fixture's synthetic environment differs from the actual
      // server start fingerprint. Honor the native rebase gate instead of
      // issuing verification before it is declared. No production gate changes.
      if (local!.workflows.goal(owner, sessionId)?.runtime?.action === 'rebase' &&
          choice !== 'record_subagent_disposition') {
        rebaseWires.push(body);
        if (!mainEntryRead) {
          mainEntryRead = true;
          sse(response, calls('native-current-main-entry', 'read_file', { path: 'index.html' }));
        } else {
          sse(response, calls('native-current-main-plan', 'update_plan', {
            objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'original-source-review', text: '按当前入口和原始私有交付实施整合与真实输入核验',
              acceptance: '保留原Goal完整范围与未完视觉/动作/音频义务', status: 'in_progress' }],
          }));
        }
        return;
      }
      if (!neverStarted && mainWires.length === 1 && !retriedDisposition &&
          !local!.collaboration.sourceDisposition(owner, goal.projectId, taskId)?.receipt) {
        retriedDisposition = true;
        dispositionWires.push(body);
        sse(response, calls('native-source-disposition-after-rebase', 'record_subagent_disposition', {
          taskId, decision: 'integrate_requested',
          reason: 'The actual current Main entry and plan have been rechecked; request integration of the exact inspected private source and preserve original fidelity obligations.',
        }));
        return;
      }
      mainWires.push(body);
      await writeFile(join(dir, 'main-wires.private.json'), JSON.stringify(mainWires, null, 2));
      const count = mainWires.length;
      if (neverStarted && count <= 5) {
        if (count === 1) {
          assert(tools.includes('read_subagent_changes'));
          sse(response, calls('native-source-manifest', 'read_subagent_changes', { taskId, view: 'manifest' }));
        } else if (count === 2) {
          const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'native-source-manifest');
          const ref = message && /详情引用 ([a-f0-9]{64})；/u.exec(textOf(message.content))?.[1];
          assert(ref, 'Main must read the actual source manifest archive.');
          sse(response, calls('native-source-manifest-full', 'read_tool_result', { ref, view: 'result', limit: 4000 }));
        } else if (count === 3) {
          const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'native-source-manifest-full');
          assert(message && textOf(message.content).includes(remaining[0]) &&
            textOf(message.content).includes('requiredMainWork'));
          sse(response, calls('native-source-after-game', 'read_subagent_changes', { taskId, path: 'gameplay/game.js', view: 'after' }));
        } else if (count === 4)
          sse(response, calls('native-source-after-rules', 'read_subagent_changes', { taskId, path: 'gameplay/rules.js', view: 'after' }));
        else sse(response, calls('native-source-disposition', 'record_subagent_disposition', {
          taskId, decision: 'integrate_requested',
          reason: 'Main has read both exact original after pages and full source obligations; request integration before verification and actual browser input.',
        }));
        return;
      }
      if (count === 1) {
        if (neverStarted) assert(tools.includes('record_subagent_disposition'),
          'The current Main must actually declare the disposition tool before choosing it.');
        else assert.equal(choice, 'record_subagent_disposition',
          JSON.stringify({ choice, tools, system: system.slice(-6000) }));
        assert(system.includes('sourceSubmission') && system.includes(remaining[0]));
        sse(response, calls('native-source-disposition', 'record_subagent_disposition', {
          taskId, decision: 'integrate_requested',
          reason: 'Request integration of the inspected exact private source; preserve all original Main runtime and fidelity obligations.',
        }));
      } else if (count === 2) {
        assert.equal(local!.collaboration.sourceDisposition(owner, goal.projectId, taskId)?.receipt?.input.decision,
          'integrate_requested', 'A requested tool or a failed disposition is not an actual Main decision');
        sse(response, calls('native-source-manifest', 'read_subagent_changes', { taskId, view: 'manifest' }));
      } else if (count === 3) {
        const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'native-source-manifest');
        const ref = message && /详情引用 ([a-f0-9]{64})；/u.exec(textOf(message.content))?.[1];
        assert(ref, 'Read the actual bounded receipt archive, not a fabricated reference');
        sse(response, calls('native-source-manifest-full', 'read_tool_result', { ref, view: 'result', limit: 4000 }));
      } else if (count === 4) {
        const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'native-source-manifest-full');
        assert(message && textOf(message.content).includes('sourceSubmission') &&
          textOf(message.content).includes(remaining[0]) &&
          textOf(message.content).includes('requiredMainWork'));
        sse(response, calls('native-source-after-game', 'read_subagent_changes', { taskId, path: 'gameplay/game.js', view: 'after' }));
      } else if (count === 5)
        sse(response, calls('native-source-after-rules', 'read_subagent_changes', { taskId, path: 'gameplay/rules.js', view: 'after' }));
      else if (count === 6) {
        assert.equal(local!.collaboration.sourceDisposition(owner, goal.projectId, taskId)?.receipt?.input.decision,
          'integrate_requested', 'Main must have an actual successful disposition before verification.');
        sse(response, calls('native-source-verify', 'verify_subagent_result', { taskId }));
      }
      else if (count === 7) {
        assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'verified');
        sse(response, calls('native-source-apply', 'apply_subagent_changes', { taskId }));
      } else {
        assert.equal(count, 8);
        assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'merged');
        assert(system.includes('sourceSubmissionObligations') && system.includes(remaining[0]));
        const obligations = local!.collaboration.sourceSubmissionObligations(owner, goal.projectId, sessionId);
        assert.deepEqual(obligations.tasks.find(row => row.taskId === taskId)?.remaining, remaining);
        sse(response, { role: 'assistant', content: '已审阅真实模块并完成版本核验及CAS合并；完整游戏验收仍待证据。' });
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    releaseReviewers();
    allowInitialization();
    allowChildWrite();
    await driver?.close();
    await local?.app.close();
    await api?.app.close();
    for (const response of heldResponses) response.destroy();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  api = await createApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'explicit-unbilled-source-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  if (control) assert(process.env.LIGHTMAO_SOURCE_SUBMISSION_NATIVE_CONTROL_ROOT);
  const createAgent: typeof createLocalAgent = control
    ? (await import(process.env.LIGHTMAO_SOURCE_SUBMISSION_NATIVE_CONTROL_ROOT + '/apps/agent/server.ts')).createLocalAgent
    : createLocalAgent;
  const agentDir = join(dir, 'agent');
  local = await createAgent({ dataDir: agentDir, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await local!.app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 200, r.body); return r.json();
  };
  await call('GET', '/local/bootstrap');
  const project = await call('POST', '/local/projects', { name: 'Native source submission', engine: 'Web' });
  sessionId = (await call('POST', '/local/sessions', { projectId: project.id })).id;
  await mkdir(join(project.root, 'docs'));
  const paths = ['gameplay/game.js', 'gameplay/rules.js'];
  const contract = JSON.stringify({ entry: 'index.html', modules: {
    gameplay: { owner: 'gameplay', paths, exports: ['createGame()', 'updateGame(state)'] },
  } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  await writeFile(join(project.root, 'index.html'), `<!doctype html><meta charset="utf-8">
<button>Advance original module</button><script type="application/json" data-lightmao-playtest></script>
<script type="module">import{createGame,updateGame}from'./gameplay/game.js';
const state=createGame();const publish=()=>document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,actions:[]});
document.querySelector('button').onclick=()=>{updateGame(state);publish()};publish();</script>`);
  goal = local.workflows.create(owner, sessionId, project.id,
    '处理原始模块交付并核验真实输入，完整视觉、动作及音频同步义务仍待证据', 'ark', { evidencePolicy: 'artifact' });
  // Establish the same immutable interval used by the existing native Main-loop
  // fixture before any Main starts; the original paid case is never changed.
  goal = local.workflows.enableSupervision(owner, sessionId, { intervalRounds: 12 });
  const parent: Run = { id: randomUUID(), projectId: project.id, sessionId, goalId: goal.id,
    mode: 'ark', workMode: 'goal', status: 'running', startedAt: new Date().toISOString(),
    prompt: goal.objective, text: '' };
  local.store.put('run', owner, parent);
  local.traces.start({ owner, project: project.id, session: sessionId, run: parent.id }, { goalId: goal.id });
  const acceptance = sourceImplementationDeliveryContract(paths, 'index.html');
  local.collaboration.setPlan(owner, sessionId, project.id, { objective: goal.objective,
    milestones: ['Submit exact source and preserve all original obligations'],
    roles: [{ id: 'gameplay', name: 'Gameplay source', kind: 'implementer', capabilities: ['project'],
      writePaths: paths, deliveryContract: acceptance },
      ...(neverStarted ? ['one', 'two'].map(id => ({ id, name: id, kind: 'reviewer' as const,
        writePaths: [] })) : [])] });
  const orchestrationId = hash('native source baseline ' + project.id);
  const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  // Native fingerprint is produced by the real isolated worker through the owned baseline.
  const { IsolatedExecutor } = await import('../apps/agent/isolation.ts');
  const executor = new IsolatedExecutor(agentDir);
  t.after(() => executor.close());
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  const originalExclusive = IsolatedExecutor.prototype.exclusive;
  if (queued && !neverStarted) {
    let held = false;
    IsolatedExecutor.prototype.exclusive = function<T>(root: string, work: () => Promise<T>): Promise<T> {
      return originalExclusive.call(this, root, async () => {
        if (!held && root === baselineRoot) {
          held = true;
          reachedInitialization();
          await initializationGate;
        }
        return work();
      }) as Promise<T>;
    };
    t.after(() => { IsolatedExecutor.prototype.exclusive = originalExclusive; });
  }
  const reviewerTasks: string[] = [];
  if (neverStarted) {
    for (const roleId of ['one', 'two']) {
      const reviewer = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
        { roleId, objective: 'QUEUE_SLOT_NATIVE_' + roleId, acceptance: 'No write or acceptance', writePaths: [] });
      reviewerTasks.push(reviewer.id);
    }
    await Promise.race([reviewersReady, delay(16000).then(() => { throw Error('Original reviewers did not occupy both native slots'); })]);
  }
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
    { roleId: 'gameplay', objective: 'Implement only both actual assigned source modules', acceptance,
      writePaths: paths }, 'native-owned-delegation', { orchestrationId, baselineRoot,
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
  taskId = delegated.id;
  if (!neverStarted)
    await Promise.race([queued ? initializationReady : childReady,
      delay(16000).then(() => { throw Error('Original child did not reach its native initialization/write boundary'); })]);
  assert.deepEqual(errors, []);
  const originalTask = local.collaboration.get(owner, project.id, taskId);
  assert.equal(originalTask.status, queued ? 'queued' : 'running');
  if (queued) {
    assert.equal(childWires.length, 0);
    assert.equal(originalTask.runtimeAttempt, undefined);
    assert.equal(local.collaboration.observation(owner, project.id, taskId).activity.workerStarted, !neverStarted);
  }
  let originalAttempt = originalTask.runtimeAttempt?.id;
  const endedAncestor: Run = { ...parent, status: 'completed', endedAt: new Date().toISOString() };
  local.store.put('run', owner, endedAncestor);
  local.traces.append(owner, parent.id, { kind: 'run.finished', name: 'Earlier fixture delegation ended', spanId: parent.id, status: 'completed' });
  const stoppingMain: Run = { ...parent, id: randomUUID(), startedAt: new Date().toISOString(),
    text: 'A later Main investigates unchanged source; original child remains healthy.' };
  assert(Date.parse(endedAncestor.endedAt!) <= Date.parse(stoppingMain.startedAt));
  local.store.put('run', owner, stoppingMain);
  local.store.put('session', owner, { ...local.store.get<Session>('session', sessionId, owner)!,
    activeRunId: stoppingMain.id, status: 'running' });
  local.workflows.begin(owner, goal.id, stoppingMain.id);
  local.workflows.checkpoint(owner, goal.id, stoppingMain.id, {
    phase: 'start', sourceVersion: baseline.sha256, environmentVersion: hash('actual unbilled native host'),
    unresolvedChildren: 1, conflictedLeases: 0,
  });
  for (let index = 0; index < 16; index++) {
    const args = index === 15 ? { path: 'runtime/unpublished-audio.js', offset: 0, limit: 1 }
      : { path: 'docs/game-contract.json', offset: index, limit: 1 };
    let observed: unknown, succeeded = true;
    try { observed = await executor.file(project.root, false, 'read_file', args); }
    catch (error) { succeeded = false; observed = error instanceof Error ? error.message : String(error); }
    local.workflows.checkpoint(owner, goal.id, stoppingMain.id, {
      phase: 'tool', sourceVersion: baseline.sha256, environmentVersion: hash('actual unbilled native host'),
      operation: { name: 'read_file', argsSha256: hash(JSON.stringify(args)),
        resultSha256: hash(JSON.stringify(observed)), succeeded,
        ...(!succeeded ? { error: 'actual missing unpublished Main module' } : {}) },
      unresolvedChildren: 1, conflictedLeases: 0, activeErrors: [],
    });
  }
  const blocked = local.workflows.goal(owner, sessionId)!;
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.runtime?.staleInvestigationCheckpoints, 16);
  assert.equal(blocked.runtime?.action, 'blocked');
  assert.equal(local.workflows.guard(owner, goal.id).allowed, false);
  assert.equal(local.store.get<Run>('run', stoppingMain.id, owner)?.status, 'running');
  assert.equal(local.store.list('goal-loop-review-boundary', owner).length, 0,
    'The existing terminal receipt must not be manufactured before Main ends.');
  const transition = local.workflows.existingChildContinuation(owner, {
    goalId: goal.id, projectId: project.id, sessionId, contractHash: goal.contractHash!,
    parentRunId: endedAncestor.id,
  });
  assert(transition && 'transition' in transition);
  assert.equal(transition.transition.checkpointId, blocked.runtime!.checkpointId);
  assert.equal(transition.transition.grantsDelegation, false);
  let pending: AgentGoal | undefined;
  const commitTerminal = () => {
    const stopped: Run = { ...stoppingMain, status: 'cancelled', endedAt: new Date().toISOString(),
      error: 'Native checkpoint loop guard stopped the later Main.' };
    local!.store.db.exec('BEGIN');
    const pending = local!.workflows.finishRun(owner, stopped)!;
    assert.equal(local!.collaboration.notifyGoalLoopReview(owner, sessionId), false,
      'A host receipt must match committed terminal Run and Session bytes before wake.');
    local!.store.put('run', owner, stopped);
    local!.store.put('session', owner, { ...local!.store.get<Session>('session', sessionId, owner)!,
      activeRunId: undefined, status: stopped.status, updatedAt: stopped.endedAt! });
    assert.equal(local!.collaboration.notifyGoalLoopReview(owner, sessionId), false,
      'Even matching terminal records inside an open transaction cannot dispatch queued work.');
    local!.store.db.exec('COMMIT');
    assert(local!.workflows.coordinationLoopReviewKey(owner, local!.workflows.goal(owner, sessionId)!));
    assert.equal(local!.collaboration.notifyGoalLoopReview(owner, sessionId), true);
    return pending;
  };
  if (neverStarted) {
    assert.equal(local.collaboration.notifyGoalLoopReview(owner, sessionId), false);
    releaseReviewers();
    for (const id of reviewerTasks) {
      const reviewer = await local.collaboration.wait(owner, project.id, id, 25);
      assert.equal(reviewer.status, 'reported', reviewer.summary);
    }
    const heldTask = local.collaboration.get(owner, project.id, taskId);
    assert.equal(heldTask.status, 'queued');
    assert.equal(heldTask.runtimeAttempt, undefined);
    assert.equal(local.collaboration.observation(owner, project.id, taskId).activity.workerStarted, false);
    assert.equal(childWires.length, 0, 'Slot release inside the actual blocked interval must dispatch zero source SDK requests.');
    assert.deepEqual(heldTask.leases, originalTask.leases);
    assert.equal(local.collaboration.notifyGoalLoopReview('foreign-owner', sessionId), false);
    assert.equal(local.collaboration.notifyGoalLoopReview(owner, 'foreign-session'), false);
    pending = commitTerminal();
    await writeFile(join(dir, 'queue-boundary-evidence.json'), JSON.stringify({
      scenario, originalTask, heldTask, reviewerRequests: reviewerWires.length,
      sourceRequestsBeforeTerminal: 0, blocked, stoppingMain, pending,
      boundaryKey: local.workflows.coordinationLoopReviewKey(owner, local.workflows.goal(owner, sessionId)!),
      paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2), { flag: 'wx', mode: 0o600 });
  }
  if (queued) {
    allowInitialization();
    await Promise.race([childReady, delay(16000).then(() => { throw Error('Queued original child did not initialize under the sealed Main boundary'); })]);
    const initialized = local.collaboration.get(owner, project.id, taskId);
    assert.equal(initialized.status, 'running');
    originalAttempt = initialized.runtimeAttempt!.id;
    assert.equal(initialized.runtimeAttempt!.number, 1, 'No replacement attempt is launched');
  }
  allowChildWrite();
  if (control) {
    await Promise.race([controlReached, delay(30000).then(() => { throw Error('Native control did not reach repeated self-reading'); })]);
    assert.deepEqual(errors, []);
    const current = local.collaboration.get(owner, project.id, taskId);
    assert.equal(current.status, 'running');
    assert.equal(current.sourceSubmission, undefined);
    assert.equal(childWires.length, 9);
    await local.collaboration.cancel(owner, project.id, taskId);
    await writeFile(join(dir, 'evidence.json'), JSON.stringify({ control: true, childRequests: childWires.length,
      submissionAvailable: false, beforeStop: current.status, reportedBeforeStop: false,
      paidCalls: 0, fullGoalComplete: false }, null, 2));
    console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), control: true, childRequests: 9 }));
    return;
  }
  const reported = await local.collaboration.wait(owner, project.id, taskId, 25);
  await writeFile(join(dir, 'preterminal-delivery-evidence.json'), JSON.stringify({
    protocol: 'unbilled-existing-source-child-loop-fixture-v3',
    queued, scenario, originalTask, transition,
    dir, originalTaskId: taskId, originalAttemptId: originalAttempt,
    completedDelegationAncestor: endedAncestor,
    stoppingMain: local.store.get<Run>('run', stoppingMain.id, owner),
    blockedGoal: blocked, currentGoal: local.workflows.goal(owner, sessionId),
    finalTask: reported, nativeChildRequests: childWires.length,
    errors, originalCaseWrites: 0, paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ preterminalEvidence: join(dir, 'preterminal-delivery-evidence.json'),
    childStatus: reported.status, childRequests: childWires.length,
    stoppingMainStatus: local.store.get<Run>('run', stoppingMain.id, owner)?.status,
    goalStatus: local.workflows.goal(owner, sessionId)?.status, fullGoalComplete: false }));
  assert.deepEqual(errors, []);
  assert.equal(reported.status, 'reported', reported.summary);
  assert.equal(childWires.length, 5);
  assert.deepEqual(reported.sourceSubmission?.remaining, remaining);
  assert.equal(reported.sourceSubmission?.status, 'needs_parent');
  assert.equal(reported.acceptance, acceptance);
  assert.equal(reported.changes.length, 2);
  assert.equal(reported.runtimeAttempt?.id, originalAttempt);
  assert.equal(reported.parentRunId, endedAncestor.id);
  assert.equal(reported.activeParentRunId, endedAncestor.id);
  assert.equal(local.collaboration.verifiedCancellation(owner, project.id, taskId), undefined);
  assert.equal(local.workflows.goal(owner, sessionId)?.status, neverStarted ? 'reviewing' : 'blocked',
    'Source delivery cannot clear the actual Main loop guard.');
  assert.equal(local.store.get<Run>('run', stoppingMain.id, owner)?.status, neverStarted ? 'cancelled' : 'running',
    'The original child delivers inside the actual preterminal interval.');
  const submission = local.collaboration.sourceSubmission(owner, project.id, taskId)!;
  assert.equal(submission.grantsAcceptance, false);
  await assert.rejects(readFile(join(project.root, 'gameplay/game.js')), { code: 'ENOENT' });
  pending ||= commitTerminal();
  assert.equal(pending.status, 'reviewing');
  assert.equal(local.workflows.guard(owner, goal.id).allowed, false);
  const { intent } = local.workflows.startReview(owner, sessionId, pending.revision);
  local.workflows.recordReview(owner, sessionId, intent.id, {
    action: 'change_strategy', summary: 'Read the existing submitted source and perform the original Main integration boundary.',
    alternatives: ['Inspect the original source receipt, then verify and apply its exact current bytes before real browser input.'],
  });
  const started = await call('POST', '/local/sessions/' + sessionId + '/runs',
    { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
  const deadline = Date.now() + 30000;
  while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
    await delay(20);
  assert.deepEqual(errors, []);
  const finished = local.store.get<Run>('run', started.id, owner)!;
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(await readFile(join(project.root, 'gameplay/game.js'), 'utf8'), gameSource);
  assert.equal(await readFile(join(project.root, 'gameplay/rules.js'), 'utf8'), rulesSource);
  const details = local.store.list<ToolDetail>('tool-detail', owner);
  for (const name of ['record_subagent_disposition', 'verify_subagent_result', 'apply_subagent_changes'])
    assert(details.some(v => v.runId === started.id && v.name === name && !v.isError),
      `${name} must have an actual successful native Main tool result`);
  assert(details.some(v => v.sessionId === taskId && v.toolCallId === 'child-failed-submit' && v.isError));
  assert(details.some(v => v.sessionId === taskId && v.toolCallId === 'child-original-submit' && !v.isError));
  assert.equal(local.workflows.goal(owner, sessionId)!.objective, goal.objective);
  assert.notEqual(local.workflows.goal(owner, sessionId)!.status, 'completed');
  const preview = await local.playtests.createPreview(owner, project.id, 'index.html', async () => {});
  driver = new BrowserDriver(join(dir, 'browser-profile'));
  await driver.init(preview.url);
  let observation = await driver.observe();
  for (let i = 0; i < 60 && observation.gameState?.count !== 0; i++) {
    observation = await driver.observe();
  }
  assert.equal(observation.gameState?.count, 0);
  const button = observation.actions.find(a => a.label === 'Advance original module');
  assert(button);
  observation = (await driver.act(observation.id, button.id)).observation;
  assert.equal(observation.gameState?.count, 1);
  const diagnostics = await driver.diagnostics();
  assert.equal(diagnostics.errors.length, 0);
  await writeFile(join(dir, 'evidence.json'), JSON.stringify({ childRequests: childWires.length,
    mainRequests: mainWires.length, rebaseRequests: rebaseWires.length,
    dispositionRetries: dispositionWires.length, queued, scenario, originalTask, transition,
    sourceSubmission: reported.sourceSubmission,
    childToolDetails: details.filter(v => v.sessionId === taskId),
    mainToolDetails: details.filter(v => v.runId === started.id), mainRun: finished,
    actualBrowserInput: { observedCount: observation.gameState.count, pageErrors: diagnostics.errors },
    originalAcceptancePreserved: true, originalGoalPreserved: true, paidCalls: 0, fullGoalComplete: false }, null, 2));
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), childRequests: 5,
    mainRequests: mainWires.length, actualBrowserCount: 1, fullGoalComplete: false }));
});
}
