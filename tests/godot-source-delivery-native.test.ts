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
import { readSubagentSourceSubmission } from '../apps/agent/subagent-source-submission.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { Store } from '../packages/shared/store.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { SubagentProgressTracker } from '../apps/agent/collaboration-policy.ts';
import { SourceDeliveryLinks, sourceDeliveryFocus, claimSourceDeliveryFocus,
  sourceDeliveryFocusPayload } from '../apps/agent/subagent-source-delivery-focus.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { AgentGoal, Run, ToolDetail } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const control = process.env.LIGHTMAO_GODOT_SOURCE_FOCUS_CONTROL === '1';
const path = 'gameplay/battle_core.gd';
const staticDebt = '尚未进行该文件类型的静态源码检查：' + path;
const source = 'extends RefCounted\nvar count: int = 0\nfunc advance() -> void:\n\tcount += 1\n' +
  '# Native source pagination evidence: ' + 'assigned GDScript '.repeat(550) + '\n';
const declaredRemaining = [
  'Main must run the actual Godot parser, integrate battle_core.gd and verify native player input; full art/motion/audio fidelity remains unproved.',
];
const remaining = [...declaredRemaining, staticDebt];
const textOf = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => textOf(p.text)).join('\n') : JSON.stringify(v);
const callDelta = (id: string, name: string, args: object) => ({
  role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }],
});
function sse(res: ServerResponse, delta: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [[delta, null], [{}, 'tool_calls' in delta ? 'tool_calls' : 'stop']])
    res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-godot-source',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
    }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

test('native Godot source focus yields once after complete reads, refuses hidden static debt and preserves Main review and CAS obligations',
  { timeout: 120000 }, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-native-godot-source-'));
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let owner = '', taskId = '', sessionId = '';
  let goal: AgentGoal;
  const errors: string[] = [], childWires: any[] = [], mainWires: any[] = [];
  const focusCalls: string[] = [];
  let offset = 0, fullReadBeforeFocus = false, awaitingHonestRetry = false;
  const upstream = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => textOf(m.content)).join('\n');
      const tools = body.tools?.map((v: any) => v.function.name) ?? [];
      const choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
      if (system.includes('你是 LightMao 的独立子 Agent')) {
        childWires.push(body);
        const count = childWires.length;
        assert(tools.includes('submit_subagent_source'));
        assert.notEqual(choice, 'inspect_module_links', 'GDScript must not acquire a fabricated JS static check');
        if (count === 1)
          sse(response, callDelta('child-contract', 'read_file', { path: 'docs/game-contract.json' }));
        else if (count === 2)
          sse(response, callDelta('child-godot-source', 'write_file', { path, content: source }));
        else if (choice === 'submit_subagent_source') {
          assert.equal(control, false);
          assert.equal(fullReadBeforeFocus, true);
          assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'running');
          assert(system.includes('<source_delivery_focus data_only="true">'));
          assert(system.includes(hash(source)) && system.includes(staticDebt));
          assert.deepEqual(tools, ['submit_subagent_source']);
          assert.equal(body.parallel_tool_calls, false);
          focusCalls.push(choice);
          assert.equal(focusCalls.length, 1, 'One original source/tool claim only');
          awaitingHonestRetry = true;
          sse(response, callDelta('child-empty-debt-submit', 'submit_subagent_source', {
            summary: 'Actual assigned GDScript is ready for review', remaining: [],
          }));
        } else if (awaitingHonestRetry) {
          const failed = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'child-empty-debt-submit');
          assert(failed && textOf(failed.content).includes('完整源码提交未通过') &&
            textOf(failed.content).includes(staticDebt));
          assert.equal(choice, undefined, 'Rejected submission does not mint another focused request');
          assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'running');
          sse(response, callDelta('child-honest-submit', 'submit_subagent_source', {
            summary: 'Only assigned GDScript bytes written; Godot validation and integration remain for Main',
            remaining: declaredRemaining,
          }));
        } else {
          assert(count < 40, 'Keep original checkpoint stop bounded');
          sse(response, callDelta('child-source-read-' + count, 'read_file', {
            path, offset: offset < source.length ? offset : 0, limit: 4000,
          }));
          offset = Math.min(source.length, offset + 4000);
          if (offset === source.length) fullReadBeforeFocus = true;
        }
        return;
      }
      if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        sse(response, { role: 'assistant', content: JSON.stringify({
          summary: '已审阅和合并实际GDScript；Godot原生检查、玩家输入与完整视觉动作音频验收仍待证据。',
        }) });
        return;
      }
      if (choice === 'update_plan') {
        sse(response, callDelta('main-original-plan', 'update_plan', {
          objective: goal.objective, contractHash: goal.contractHash,
          steps: [{ id: 'native-source-review', text: '审阅真实GDScript交付并保留原生验收义务',
            acceptance: '保留原Goal完整视觉、动作、玩法及同步音频范围', status: 'in_progress' }],
        }));
        return;
      }
      mainWires.push(body);
      const count = mainWires.length, pages = Math.ceil(source.length / 4000);
      if (count === 1) {
        assert.equal(choice, 'record_subagent_disposition');
        assert(system.includes('sourceSubmission') && system.includes(staticDebt) &&
          system.includes(declaredRemaining[0]));
        sse(response, callDelta('main-disposition', 'record_subagent_disposition', {
          taskId, decision: 'integrate_requested',
          reason: 'Review the exact private GDScript and integrate only with all native runtime and full fidelity obligations retained.',
        }));
      } else if (count === 2)
        sse(response, callDelta('main-manifest', 'read_subagent_changes', { taskId, view: 'manifest' }));
      else if (count === 3) {
        const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'main-manifest');
        const ref = message && /详情引用 ([a-f0-9]{64})；/u.exec(textOf(message.content))?.[1];
        assert(ref, 'Read the actual receipt archive reference');
        sse(response, callDelta('main-manifest-full', 'read_tool_result', { ref, view: 'result', limit: 4000 }));
      } else if (count >= 4 && count < 4 + pages) {
        if (count === 4) {
          const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'main-manifest-full');
          assert(message && textOf(message.content).includes('sourceSubmission') &&
            textOf(message.content).includes(staticDebt) && textOf(message.content).includes('requiredMainWork'));
        }
        sse(response, callDelta('main-source-after-' + count, 'read_subagent_changes', {
          taskId, path, view: 'after', offset: (count - 4) * 4000, limit: 4000,
        }));
      } else if (count === 4 + pages)
        sse(response, callDelta('main-verify', 'verify_subagent_result', { taskId }));
      else if (count === 5 + pages) {
        assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'verified');
        sse(response, callDelta('main-apply', 'apply_subagent_changes', { taskId }));
      } else {
        assert.equal(count, 6 + pages);
        assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'merged');
        assert(system.includes('sourceSubmissionObligations') && system.includes(staticDebt) &&
          system.includes(declaredRemaining[0]));
        assert.deepEqual(local!.collaboration.sourceSubmissionObligations(owner, goal.projectId, sessionId)
          .tasks.find(row => row.taskId === taskId)?.remaining, remaining);
        sse(response, { role: 'assistant',
          content: '已审阅完整源码并完成版本核验和CAS合并；Godot原生检查、真实输入及完整还原验收待证据。' });
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    if (local) await writeFile(join(dir, 'fixture-closure.private.json'), JSON.stringify({
      control, childWires, mainWires, errors, focusCalls, fullReadBeforeFocus,
      task: taskId ? local.collaboration.get(owner, goal.projectId, taskId) : null,
      productionBudgetsChanged: false, paidCalls: 0, grantsAcceptance: false,
    }, null, 2));
    await local?.app.close();
    await api?.app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  api = await createApi({ dataDir: join(dir, 'api'), demo: true,
    arkKey: 'explicit-unbilled-godot-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const agentDir = join(dir, 'agent');
  local = await createLocalAgent({ dataDir: agentDir, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await local!.app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  await call('GET', '/local/bootstrap');
  const project = await call('POST', '/local/projects', { name: 'Native Godot source delivery', engine: 'Godot' });
  sessionId = (await call('POST', '/local/sessions', { projectId: project.id })).id;
  await mkdir(join(project.root, 'docs'), { recursive: true });
  const paths = [path];
  const contract = JSON.stringify({ entry: 'main.gd', engine: 'Godot', modules: {
    gameplay: { owner: 'gameplay', paths, exports: ['advance()'], state: ['count'] },
  } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  goal = local.workflows.create(owner, sessionId, project.id,
    '处理Godot原始源码交付，完整玩法、视觉、动作及音频同步义务仍待实际原生证据',
    'ark', { evidencePolicy: 'artifact' });
  const parent: Run = { id: randomUUID(), projectId: project.id, sessionId, goalId: goal.id,
    mode: 'ark', workMode: 'goal', status: 'running', startedAt: new Date().toISOString(),
    prompt: goal.objective, text: '' };
  local.store.put('run', owner, parent);
  local.traces.start({ owner, project: project.id, session: sessionId, run: parent.id }, { goalId: goal.id });
  const acceptance = sourceImplementationDeliveryContract(paths, 'main.gd');
  local.collaboration.setPlan(owner, sessionId, project.id, { objective: goal.objective,
    milestones: ['Submit exact GDScript and preserve all original obligations'],
    roles: [{ id: 'gameplay', name: 'Godot gameplay', kind: 'implementer', capabilities: ['project'],
      writePaths: paths, deliveryContract: acceptance }] });
  const orchestrationId = hash('native Godot source baseline ' + project.id);
  const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  const executor = new IsolatedExecutor(agentDir);
  t.after(() => executor.close());
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
    { roleId: 'gameplay', objective: 'Implement only the actual assigned GDScript', acceptance, writePaths: paths },
    'native-owned-godot-delegation', { orchestrationId, baselineRoot,
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract),
        sourceSha256: baseline.sha256 } });
  taskId = delegated.id;
  const deadline = Date.now() + 65000;
  let reported: SubAgentTask = local.collaboration.get(owner, project.id, taskId);
  while (['queued', 'running'].includes(reported.status) && Date.now() < deadline && !errors.length)
    reported = await local.collaboration.wait(owner, project.id, taskId,
      Math.min(25, (deadline - Date.now()) / 1000));
  assert.deepEqual(errors, []);
  assert.equal(reported.status, 'reported', reported.summary);
  assert(fullReadBeforeFocus && source.length > 8000);
  assert.equal(await readFile(join(agentDir, 'collaboration', owner, taskId, 'project', path), 'utf8'), source);
  await assert.rejects(readFile(join(project.root, path)), { code: 'ENOENT' });
  if (control) {
    assert.equal(reported.sourceSubmission, undefined);
    assert.equal(reported.progressCheckpoint?.unchangedCheckpoints, 3);
    assert.equal(focusCalls.length, 0);
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter(v => v.sessionId === taskId);
    assert(details.every(v => v.name !== 'submit_subagent_source' && v.name !== 'inspect_module_links'));
    await writeFile(join(dir, 'evidence.json'), JSON.stringify({ control: true, reported, childWires, details,
      fullReadBeforeFocus, sourceSha256: hash(source), focusCalls: 0,
      originalStopConditions: reported.stopConditions, paidCalls: 0, fullGoalComplete: false }, null, 2));
    console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), control: true,
      childRequests: childWires.length, unchanged: 3 }));
    return;
  }
  assert.equal(focusCalls.length, 1);
  assert.deepEqual(reported.sourceSubmission?.remaining, remaining);
  assert.equal(reported.sourceSubmission?.status, 'needs_parent');
  assert.equal(reported.acceptance, acceptance);
  assert.equal(reported.changes.length, 1);
  const submission = readSubagentSourceSubmission(local.store, owner, reported);
  assert.equal(submission.grantsAcceptance, false);
  assert.deepEqual(submission.checks, []);
  assert.equal(submission.files[0].sha256, hash(source));
  assert.equal(submission.contractSha256, hash(contract));
  local.store.put('run', owner, { ...parent, status: 'completed', endedAt: new Date().toISOString() });
  local.traces.append(owner, parent.id, { kind: 'run.finished', name: 'Native GDScript ready',
    spanId: parent.id, status: 'completed' });
  const started = await call('POST', '/local/sessions/' + sessionId + '/runs',
    { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
  const mainDeadline = Date.now() + 30000;
  while (local.store.get<Run>('run', started.id, owner)?.status === 'running' &&
    Date.now() < mainDeadline && !errors.length) await delay(20);
  assert.deepEqual(errors, []);
  const finished = local.store.get<Run>('run', started.id, owner)!;
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(await readFile(join(project.root, path), 'utf8'), source);
  assert.equal(await readFile(join(project.root, 'docs/game-contract.json'), 'utf8'), contract);
  const details = local.store.list<ToolDetail>('tool-detail', owner);
  const childDetails = details.filter(v => v.sessionId === taskId);
  assert(childDetails.some(v => v.toolCallId === 'child-empty-debt-submit' && v.isError));
  assert(childDetails.some(v => v.toolCallId === 'child-honest-submit' && !v.isError));
  assert(childDetails.every(v => v.name !== 'inspect_module_links'));
  for (const name of ['record_subagent_disposition', 'read_subagent_changes',
    'verify_subagent_result', 'apply_subagent_changes'])
    assert(details.some(v => v.runId === started.id && v.name === name && !v.isError));
  assert.equal(local.workflows.goal(owner, sessionId)!.objective, goal.objective);
  assert.notEqual(local.workflows.goal(owner, sessionId)!.status, 'completed');
  const claims = local.store.list<any>('subagent-source-delivery-focus-v1', owner);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].tool, 'submit_subagent_source');
  await writeFile(join(dir, 'evidence.json'), JSON.stringify({ childRequests: childWires.length,
    childWires, focusCalls, claims, fullReadBeforeFocus, originalStopConditions: reported.stopConditions,
    mainRequests: mainWires.length, sourceSubmission: submission, childToolDetails: childDetails,
    mainToolDetails: details.filter(v => v.runId === started.id), mainRun: finished,
    obligations: local.collaboration.sourceSubmissionObligations(owner, project.id, sessionId),
    originalAcceptancePreserved: true, originalGoalPreserved: true,
    nativeGameAcceptance: 'unproved', paidCalls: 0, fullGoalComplete: false }, null, 2));
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'),
    childRequests: childWires.length, mainRequests: mainWires.length,
    focusedClaims: 1, nativeStaticDebtPreserved: true, fullGoalComplete: false }));
});

test('actual mixed GDScript and JS worker evidence preserves full read, source scope, diagnostics, stop and single claim boundaries',
  { skip: control, timeout: 30000 }, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-native-godot-source-boundaries-'));
  const root = join(dir, 'project'), contractPath = 'docs/game-contract.json';
  const contract = '{"entry":"main.gd","modules":{"gameplay":{"paths":["gameplay/battle_core.gd","gameplay/bridge.js"]}}}';
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'gameplay'));
  await writeFile(join(root, contractPath), contract);
  await writeFile(join(root, 'gameplay/provider.js'), 'export const present = 1;\n');
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir);
  t.after(async () => { await executor.close(); store.close(); });
  const snapshot = () => executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
  const baseline = await snapshot(), paths = [path, 'gameplay/bridge.js'];
  const acceptance = sourceImplementationDeliveryContract(paths, 'main.gd');
  const task: SubAgentTask = {
    id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), parentRunId: randomUUID(),
    role: { id: 'gameplay', name: 'Native mixed source', kind: 'implementer',
      capabilities: ['project'], writePaths: paths, deliveryContract: acceptance },
    objective: 'Implement only the exact assigned native source', acceptance, writePaths: paths,
    goalBinding: { goalId: randomUUID(), contractHash: hash('full original Godot goal') },
    sourceBinding: { contractPath, contractSha256: hash(contract), sourceSha256: baseline.sha256 },
    baseSha256: baseline.sha256, status: 'running',
    runtimeAttempt: { id: randomUUID(), number: 1, parentRunId: randomUUID(), startedAt: new Date().toISOString() },
    window: 1, dependsOn: [], maxTurns: 4, checkpointEveryTurns: 4,
    stopConditions: { maxNoProgressCheckpoints: 3 }, turns: 2, changes: [], leases: [], summary: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const names = ['read_file', 'write_file', 'inspect_module_links', 'submit_subagent_source'];
  const pool = createProjectTools(root, names, executor);
  const tracker = new SubagentProgressTracker(task, baseline), links = new SourceDeliveryLinks();
  const call = async (name: string, args: object) => {
    const result = await pool.find(tool => tool.name === name)!.execute(randomUUID(), args, new AbortController().signal);
    const isError = (result.details as { failed?: boolean } | undefined)?.failed === true;
    tracker.recordToolResult(name, args, result, isError);
    links.record(name, result, isError);
    return result;
  };
  await call('read_file', { path: contractPath });
  await call('write_file', { path, content: source });
  await call('write_file', { path: paths[1], content: 'export const bridge = () => ({nativePending:true});\n' });
  const current = await snapshot();
  tracker.checkpoint(4, current);
  await call('read_file', { path, limit: 4000 });
  await call('read_file', { path: paths[1] });
  tracker.checkpoint(8, current);
  tracker.checkpoint(12, current);
  const state = () => ({ task, source: current, progress: tracker.snapshot() });
  assert.equal(sourceDeliveryFocus(store, 'owner', state(), names, links), undefined,
    'A first page is not complete GDScript delivery coverage');
  for (let page = 4000; page < source.length; page += 4000)
    await call('read_file', { path, offset: page, limit: 4000 });
  const complete = state();
  assert.equal(complete.progress.unchanged, 1);
  const progressBefore = tracker.snapshot();
  const focus = sourceDeliveryFocus(store, 'owner', complete, names, links)!;
  assert.equal(focus.tool, 'submit_subagent_source');
  assert(focus.text.includes(staticDebt));
  const tag = /<source_delivery_focus data_only="true">(.+)<\/source_delivery_focus>/u.exec(focus.text)!;
  const focusData = JSON.parse(tag[1]);
  assert.deepEqual(focusData.nativeStaticDebt, [staticDebt]);
  assert.equal(focusData.sourceChecks[0], null);
  assert.equal(focusData.sourceChecks[1].complete, true);
  assert.deepEqual(tracker.snapshot(), progressBefore);
  const noReports = new SourceDeliveryLinks();
  const inspect = sourceDeliveryFocus(store, 'owner', complete, names, noReports)!;
  assert.equal(inspect.tool, 'inspect_module_links');
  assert.equal(inspect.path, paths[1], 'Only JS is selected for the original module parser');
  const assigned = (writePaths: string[]) => {
    const deliveryContract = sourceImplementationDeliveryContract(writePaths, 'main.gd');
    return { ...task, writePaths, acceptance: deliveryContract,
      role: { ...task.role, writePaths, deliveryContract } };
  };
  for (const changedTask of [
    assigned([...paths, 'gameplay/missing.gd']),
    assigned(['gameplay/']),
    assigned([...paths, 'gameplay/image.png']),
    { ...task, status: 'cancelled' as const },
    { ...task, acceptance: acceptance + ' unapproved' },
    { ...task, sourceBinding: { ...task.sourceBinding!, contractSha256: hash('stale contract') } },
  ]) assert.equal(sourceDeliveryFocus(store, 'owner', { ...complete, task: changedTask }, names, links), undefined);
  for (const progress of [
    { ...complete.progress, waitingExternal: {
      toolName: 'get_perception_result' as const, jobId: randomUUID(), status: 'running',
    } },
    { ...complete.progress, stopped: true },
    { ...complete.progress, unchanged: 0 },
    { ...complete.progress, selfWritten: [] },
  ]) assert.equal(sourceDeliveryFocus(store, 'owner', { ...complete, progress }, names, links), undefined);
  assert.equal(sourceDeliveryFocus(store, 'owner', complete, names.filter(n => n !== 'write_file'), links), undefined);
  // A changed native file invalidates the original paginated coverage even if
  // the contract, assignment and native checkpoint counter are unchanged.
  await call('write_file', { path, content: source + '# actual native source change\n' });
  const changed = await snapshot();
  assert.equal(sourceDeliveryFocus(store, 'owner', { ...complete, source: changed }, names, links), undefined);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, { ...complete, source: changed }), false);
  await call('write_file', { path, content: source });
  // The whole original source snapshot is restored for the single claim.
  assert.deepEqual(await snapshot(), current);
  const declaration = { type: 'function', function: { name: 'submit_subagent_source',
    parameters: { type: 'object', properties: { summary: { type: 'string' },
      remaining: { type: 'array' } }, required: ['summary', 'remaining'] } } };
  const wire = sourceDeliveryFocusPayload({ max_tokens: 12000,
    messages: [{ role: 'system', content: focus.text }],
    tools: [declaration, { type: 'function', function: { name: 'read_file' } }],
  }, focus)!;
  assert.equal(wire.tools[0], declaration);
  assert.equal(wire.max_tokens, 12000);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, complete), true);
  assert.equal(claimSourceDeliveryFocus(store, 'owner', focus, complete), false);
  assert.equal(store.list('subagent-source-submission', 'owner').length, 0);
  // Actual current JS faults or incomplete diagnostics still prevent delivery
  // even though every GDScript byte has been fully read.
  await call('write_file', { path: paths[1],
    content: 'import {missing} from "./provider.js"; export const bridge = missing;\n' });
  await call('read_file', { path: paths[1] });
  let bad = await snapshot();
  assert.equal(links.current(paths[1], bad)?.status, 'faults');
  assert.equal(sourceDeliveryFocus(store, 'owner', {
    task, source: bad, progress: { ...tracker.snapshot(), unchanged: 1 },
  }, names, links), undefined);
  await call('write_file', { path: paths[1], content: 'export {unknown} from "./missing.js";\n' });
  await call('read_file', { path: paths[1] });
  bad = await snapshot();
  assert.equal(links.current(paths[1], bad)?.complete, false);
  assert.equal(sourceDeliveryFocus(store, 'owner', {
    task, source: bad, progress: { ...tracker.snapshot(), unchanged: 1 },
  }, names, links), undefined);
  await writeFile(join(dir, 'evidence.json'), JSON.stringify({
    protocol: 'native-godot-source-boundaries-v1', focusData,
    sourceSnapshotSha256: current.sha256, claimCount: 1, rejectedSourceDrift: true,
    rejectedPartialFiles: true, rejectedAssetsAndDirectories: true,
    rejectedStaticFaultsAndUnknowns: true, originalRequestBudgetPreserved: true,
    sourceSubmissionCount: 0, paidCalls: 0, grantsAcceptance: false,
  }, null, 2));
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), nativeMixedSourceBoundaries: true }));
});
