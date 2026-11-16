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
import type { AgentGoal, Run, ToolDetail } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const control = process.env.LIGHTMAO_SOURCE_FOCUS_NATIVE_CONTROL === '1';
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
const gameSource = 'export function createGame(){return {count:0};}\nexport function updateGame(state){state.count++;}\n' +
  '// Original native pagination evidence ' + 'actual source '.repeat(700) + '\n';
const remaining = ['Main must integrate the original modules and verify actual browser input; whole-game art/motion/audio fidelity remains unproved.'];
test('unbilled native source focus replaces repeated self-reading with one scoped submission and preserves Main review, application and actual input',
  { timeout: 120000 }, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-native-source-focus-'));
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let driver: BrowserDriver | undefined;
  let owner = '', taskId = '', sessionId = '';
  let goal: AgentGoal;
  const errors: string[] = [], childWires: any[] = [], mainWires: any[] = [];
  let offset = 0, fullReadBeforeFocus = false;
  const focusCalls: string[] = [];
  const upstream = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => textOf(m.content)).join('\n');
      const tools = body.tools?.map((v: any) => v.function.name) ?? [];
      if (system.includes('你是 LightMao 的独立子 Agent')) {
        childWires.push(body);
        const count = childWires.length;
        const choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
        assert.equal(tools.includes('submit_subagent_source'), true);
        if (count === 1) sse(response, calls('child-contract', 'read_file', { path: 'docs/game-contract.json' }));
        else if (count === 2) sse(response, calls('child-game', 'write_file', { path: 'gameplay/game.js', content: gameSource }));
        else if (choice === 'submit_subagent_source') {
          assert.equal(control, false);
          assert.equal(fullReadBeforeFocus, true);
          assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'running');
          assert(system.includes('<source_delivery_focus data_only="true">'));
          assert(system.includes(hash(gameSource)));
          assert.equal(body.parallel_tool_calls, false);
          assert.deepEqual(tools, ['submit_subagent_source']);
          focusCalls.push(choice);
          assert.equal(focusCalls.length, 1);
          sse(response, calls('child-original-submit', 'submit_subagent_source', {
            summary: 'Actual assigned source is ready for Main review', remaining,
          }));
        } else {
          assert(count < 40, 'Native unchanged-source stop must remain bounded by the original checkpoints');
          sse(response, calls('child-self-read-' + count, 'read_file', {
            path: 'gameplay/game.js', offset: offset < gameSource.length ? offset : 0, limit: 4000,
          }));
          offset = Math.min(gameSource.length, offset + 4000);
          if (offset === gameSource.length) fullReadBeforeFocus = true;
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
      mainWires.push(body);
      await writeFile(join(dir, 'main-wires.private.json'), JSON.stringify(mainWires, null, 2));
      const count = mainWires.length;
      if (count === 1) {
        assert.equal(choice, 'record_subagent_disposition',
          JSON.stringify({ choice, tools, system: system.slice(-6000) }));
        assert(system.includes('sourceSubmission') && system.includes(remaining[0]));
        sse(response, calls('native-source-disposition', 'record_subagent_disposition', {
          taskId, decision: 'integrate_requested',
          reason: 'Request integration of the inspected exact private source; preserve all original Main runtime and fidelity obligations.',
        }));
      } else if (count === 2)
        sse(response, calls('native-source-manifest', 'read_subagent_changes', { taskId, view: 'manifest' }));
      else if (count === 3) {
        const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'native-source-manifest');
        const ref = message && /详情引用 ([a-f0-9]{64})；/u.exec(textOf(message.content))?.[1];
        assert(ref, 'Read the actual bounded receipt archive, not a fabricated reference');
        sse(response, calls('native-source-manifest-full', 'read_tool_result', { ref, view: 'result', limit: 4000 }));
      } else if (count >= 4 && count <= 6) {
        if (count === 4) {
        const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'native-source-manifest-full');
        assert(message && textOf(message.content).includes('sourceSubmission') &&
          textOf(message.content).includes(remaining[0]) &&
          textOf(message.content).includes('requiredMainWork'));
        }
        sse(response, calls('native-source-after-game-' + count, 'read_subagent_changes', {
          taskId, path: 'gameplay/game.js', view: 'after', offset: (count - 4) * 4000, limit: 4000,
        }));
      } else if (count === 7)
        sse(response, calls('native-source-verify', 'verify_subagent_result', { taskId }));
      else if (count === 8) {
        assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'verified');
        sse(response, calls('native-source-apply', 'apply_subagent_changes', { taskId }));
      } else {
        assert.equal(count, 9);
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
    if (local) await writeFile(join(dir, 'fixture-closure.private.json'), JSON.stringify({
      childWires, mainWires, errors, focusCalls, fullReadBeforeFocus,
      task: taskId ? local.collaboration.get(owner, goal.projectId, taskId) : null,
      productionBudgetsChanged: false, paidCalls: 0, grantsAcceptance: false,
    }, null, 2));
    await driver?.close();
    await local?.app.close();
    await api?.app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  api = await createApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'explicit-unbilled-source-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  if (control) assert(process.env.LIGHTMAO_SOURCE_FOCUS_NATIVE_CONTROL_ROOT);
  const createAgent: typeof createLocalAgent = control
    ? (await import(process.env.LIGHTMAO_SOURCE_FOCUS_NATIVE_CONTROL_ROOT + '/apps/agent/server.ts')).createLocalAgent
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
  const paths = ['gameplay/game.js'];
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
  const parent: Run = { id: randomUUID(), projectId: project.id, sessionId, goalId: goal.id,
    mode: 'ark', workMode: 'goal', status: 'running', startedAt: new Date().toISOString(),
    prompt: goal.objective, text: '' };
  local.store.put('run', owner, parent);
  local.traces.start({ owner, project: project.id, session: sessionId, run: parent.id }, { goalId: goal.id });
  const acceptance = sourceImplementationDeliveryContract(paths, 'index.html');
  local.collaboration.setPlan(owner, sessionId, project.id, { objective: goal.objective,
    milestones: ['Submit exact source and preserve all original obligations'],
    roles: [{ id: 'gameplay', name: 'Gameplay source', kind: 'implementer', capabilities: ['project'],
      writePaths: paths, deliveryContract: acceptance }] });
  const orchestrationId = hash('native source baseline ' + project.id);
  const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  // Native fingerprint is produced by the real isolated worker through the owned baseline.
  const { IsolatedExecutor } = await import('../apps/agent/isolation.ts');
  const executor = new IsolatedExecutor(agentDir);
  t.after(() => executor.close());
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
    { roleId: 'gameplay', objective: 'Implement only the actual assigned source module', acceptance,
      writePaths: paths }, 'native-owned-delegation', { orchestrationId, baselineRoot,
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
  taskId = delegated.id;
  // Native wait is capped at 25 seconds. The new fixture allows its complete
  // unchanged checkpoint sequence to run, without changing that native cap,
  // restarting a worker or adding any production request/turn budget.
  const waitForSource = async () => {
    const deadline = Date.now() + 65000;
    let current: SubAgentTask = local!.collaboration.get(owner, project.id, taskId);
    while (['queued','running'].includes(current.status) && Date.now() < deadline && !errors.length)
      current = await local!.collaboration.wait(owner, project.id, taskId,
        Math.min(25, (deadline - Date.now()) / 1000));
    return current;
  };
  if (control) {
    const current = await waitForSource();
    assert.deepEqual(errors, []);
    assert.equal(current.status, 'reported');
    assert.equal(current.sourceSubmission, undefined);
    assert.equal(current.progressCheckpoint?.unchangedCheckpoints, 3);
    assert.equal(focusCalls.length, 0);
    assert(fullReadBeforeFocus);
    assert(childWires.length > 10);
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter(v => v.sessionId === taskId);
    assert(details.every(v => v.name !== 'submit_subagent_source'));
    assert.equal(await readFile(join(agentDir, 'collaboration', owner, taskId, 'project/gameplay/game.js'), 'utf8'), gameSource);
    await assert.rejects(readFile(join(project.root, 'gameplay/game.js')), { code: 'ENOENT' });
    await writeFile(join(dir, 'evidence.json'), JSON.stringify({ control: true, childRequests: childWires.length,
      submissionAvailable: true, nativeRepeatedReadStop: current, childWires, details,
      originalStopConditions: current.stopConditions, focusCalls: 0,
      paidCalls: 0, fullGoalComplete: false }, null, 2));
    console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), control: true, childRequests: childWires.length, unchanged: 3 }));
    return;
  }
  const reported = await waitForSource();
  assert.deepEqual(errors, []);
  assert.equal(reported.status, 'reported', reported.summary);
  assert.equal(focusCalls.length, 1);
  assert(childWires.length > 5);
  assert.deepEqual(reported.sourceSubmission?.remaining, remaining);
  assert.equal(reported.sourceSubmission?.status, 'needs_parent');
  assert.equal(reported.acceptance, acceptance);
  assert.equal(reported.changes.length, 1);
  const submission = local.collaboration.sourceSubmission(owner, project.id, taskId)!;
  assert.equal(submission.grantsAcceptance, false);
  await assert.rejects(readFile(join(project.root, 'gameplay/game.js')), { code: 'ENOENT' });
  local.store.put('run', owner, { ...parent, status: 'completed', endedAt: new Date().toISOString() });
  local.traces.append(owner, parent.id, { kind: 'run.finished', name: 'Native child source ready', spanId: parent.id, status: 'completed' });
  const started = await call('POST', '/local/sessions/' + sessionId + '/runs',
    { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
  const deadline = Date.now() + 30000;
  while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
    await delay(20);
  assert.deepEqual(errors, []);
  const finished = local.store.get<Run>('run', started.id, owner)!;
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(await readFile(join(project.root, 'gameplay/game.js'), 'utf8'), gameSource);
  const details = local.store.list<ToolDetail>('tool-detail', owner);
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
    childWires, focusCalls, fullReadBeforeFocus, originalStopConditions: reported.stopConditions,
    mainRequests: mainWires.length, sourceSubmission: reported.sourceSubmission,
    childToolDetails: details.filter(v => v.sessionId === taskId),
    mainToolDetails: details.filter(v => v.runId === started.id), mainRun: finished,
    actualBrowserInput: { observedCount: observation.gameState.count, pageErrors: diagnostics.errors },
    originalAcceptancePreserved: true, originalGoalPreserved: true, paidCalls: 0, fullGoalComplete: false }, null, 2));
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), childRequests: childWires.length,
    mainRequests: mainWires.length, actualBrowserCount: 1, fullGoalComplete: false }));
});
