import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { readSubagentSourceSubmission } from '../apps/agent/subagent-source-submission.ts';
import { createSubagentSourceSubmissionTool } from '../apps/agent/subagent-source-submission.ts';
import { SubagentGodotSourceChecks, readSubagentGodotSourceCheck } from '../apps/agent/subagent-godot-source-check.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { createEngineTools } from '../apps/agent/engine-tools.ts';
import { Store } from '../packages/shared/store.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { SubagentProgressTracker } from '../apps/agent/collaboration-policy.ts';
import { SourceDeliveryLinks, sourceDeliveryFocus } from '../apps/agent/subagent-source-delivery-focus.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { AgentGoal, EngineJob, Run, ToolDetail } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const path = 'gameplay/counter.gd';
const uncheckedDebt = '尚未进行该文件类型的静态源码检查：' + path;
const source = `extends RefCounted
var count: int = 0
func _init() -> void:
	DirAccess.make_dir_recursive_absolute("res://lightmao_artifacts")
	var f = FileAccess.open("res://lightmao_artifacts/instantiated.txt", FileAccess.WRITE)
	f.store_string("Only actual runtime may instantiate the submitted library")
func advance() -> void:
	count += 1
` + '# Original paginated native source ' + 'counter module '.repeat(620) + '\n';
const remaining = ['Godot接口语义、真实输入和完整画面、连续动作及全部同步音频仍待主Agent核验。'];
const main = `extends Node2D
const Counter = preload("res://gameplay/counter.gd")
var counter = Counter.new()
func _input(event):
	if event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:
		counter.advance()
func lightmao_observe():
	return {"count": counter.count}
func lightmao_actions():
	return [{"id":"advance","label":"Advance counter","key":"SPACE","frames":2}]
`;
const config = '[application]\nconfig/name="Compiler handoff fixture"\nrun/main_scene="res://main.tscn"\n' +
  '[rendering]\nrenderer/rendering_method="gl_compatibility"\n';
const scene = '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
  '[node name="Main" type="Node2D"]\nscript=ExtResource("1")\n';
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function respond(res: ServerResponse, id?: string, name?: string, args?: object, content?: string) {
  const delta = name ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: content ?? '仅交付源码和原生诊断，完整还原未验收。' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const finish of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'explicit-unbilled-compiler-handoff', choices: [{ index: 0, delta: finish ? {} : delta,
      finish_reason: finish ? name ? 'tool_calls' : 'stop' : null }],
    ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

test('actual child compiler success survives focused source submission, Main review, merge, entry authoring and real native input',
  { timeout: 120000 }, async t => {
  assert.equal(process.platform, 'darwin');
  const runtimeRoot = process.env.LIGHTMAO_GODOT_COMPILER_HANDOFF_RUNTIME_ROOT;
  const runtimeSha = process.env.LIGHTMAO_GODOT_COMPILER_HANDOFF_RUNTIME_SHA256;
  assert.equal(!!runtimeRoot, !!runtimeSha, 'Frozen handoff requires its explicit root and SHA');
  const runtime = await loadReferenceRuntime(runtimeRoot, runtimeSha);
  const runtimeManifestSha256 = runtime.identity.mode === 'frozen-release'
    ? hash(await readFile(join(runtime.identity.root, 'runtime-manifest.json'))) : undefined;
  const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
  await access(godot);
  const root = await realpath(await mkdtemp('/tmp/lm-godot-compiler-handoff-'));
  let api: Awaited<ReturnType<typeof createApi>> | undefined, local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let owner = '', taskId = '', sessionId = '', project: any, goal: AgentGoal;
  let reported: SubAgentTask | undefined, final: Run | undefined, nativeInput: any, passed = false;
  let submission: any, focusData: any, nativeChecks: any[] = [], gatewayWires: any[] = [];
  const wires: any[] = [], errors: string[] = [], childWires: any[] = [], mainWires: any[] = [];
  let focused = 0, offset = 0;
  const detail = (id: string) => local!.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === id)!;
  const job = (id: string): EngineJob => {
    const d = detail(id), p = local!.store.get<{ text: string }>('tool-payload', d.id, owner)!;
    const output = JSON.parse(text(JSON.parse(p.text).result.content));
    return local!.engines.get(owner, output.id);
  };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const bytes = Buffer.concat(chunks), body = JSON.parse(bytes.toString());
      wires.push({ path: req.url, body: bytes.toString(), bytes: bytes.length, sha256: hash(bytes) });
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
      const choice = body.tool_choice?.function?.name;
      if (system.includes('你是 LightMao 的独立子 Agent')) {
        childWires.push(body);
        const count = childWires.length;
        if (count === 1) respond(res, 'child-contract', 'read_file', { path: 'docs/game-contract.json' });
        else if (count === 2) respond(res, 'child-source', 'write_file', { path, content: source });
        else if (count === 3) respond(res, 'child-native-check', 'run_godot', { action: 'check_script', script: path, timeoutSeconds: 30 });
        else if (count === 4) {
          const checked = job('child-native-check');
          assert.equal(checked.status, 'completed'); assert.equal(checked.verification, 'process_only');
          assert.deepEqual(checked.phases.map(p => p.name), ['check_script']);
          assert.deepEqual(checked.artifacts, [], 'Compilation must not instantiate the library');
          respond(res, 'child-native-log', 'read_engine_log', { jobId: checked.id });
        } else if (choice === 'submit_subagent_source') {
          focused++;
          assert.equal(focused, 1); assert.equal(offset, source.length);
          const tag = /<source_delivery_focus data_only="true">(.+)<\/source_delivery_focus>/u.exec(system)!;
          assert(tag);
          focusData = JSON.parse(tag[1]);
          assert(!system.includes(uncheckedDebt), 'Actual successful current compiler receipt must not become false unchecked debt');
          assert.equal(focusData.nativeChecks[0].status, 'passed');
          assert.equal(focusData.nativeChecks[0].jobId, job('child-native-check').id);
          assert.equal(focusData.nativeChecks[0].grantsAcceptance, false);
          assert(system.includes('接口') && system.includes('运行'));
          respond(res, 'child-submission', 'submit_subagent_source', {
            summary: '已实现当前counter模块，并完成原生编译；仅编译诊断，尚未进行主工程API语义、玩法或还原度验收。',
            remaining,
          });
        } else {
          assert(count < 32);
          respond(res, 'child-read-' + count, 'read_file', { path, offset: offset < source.length ? offset : 0, limit: 4000 });
          offset = Math.min(source.length, offset + 4000);
        }
        return;
      }
      if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        respond(res, undefined, undefined, undefined, JSON.stringify({ summary: '实际源码已审阅、合并并接入原生入口；完整保真尚未核验。' }));
        return;
      }
      if (choice === 'update_plan') {
        respond(res, 'main-plan', 'update_plan', { objective: goal.objective, contractHash: goal.contractHash,
          steps: [{ id: 'review', text: '审阅完整源码和原生回执，再合并、接入口及核对运行',
            acceptance: goal.objective, status: 'in_progress' }] });
        return;
      }
      mainWires.push(body);
      const count = mainWires.length, pages = Math.ceil(source.length / 4000);
      assert.equal(local!.workflows.goal(owner, sessionId)!.contractHash, goal.contractHash,
        'Main continuation must preserve the original child contract');
      if (count > 1) assert(local!.store.list<ToolDetail>('tool-detail', owner)
        .filter(d => d.sessionId === sessionId && d.toolCallId !== 'child-native-check')
        .every(d => !d.isError), 'A failed Main boundary must stop this fixture');
      if (count === 1) respond(res, 'main-disposition', 'record_subagent_disposition',
        { taskId, decision: 'integrate_requested', reason: 'Review exact source and native compiler evidence; preserve semantic/runtime/fidelity obligations.' });
      else if (count === 2) respond(res, 'main-manifest', 'read_subagent_changes', { taskId, view: 'manifest' });
      else if (count === 3) {
        const d = detail('main-manifest');
        respond(res, 'main-manifest-original', 'read_tool_result', { ref: d.id, view: 'result', limit: 4000 });
      } else if (count >= 4 && count < 4 + pages) {
        if (count === 4) {
          const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'main-manifest-original');
          assert(text(message.content).includes('nativeChecks') && text(message.content).includes(job('child-native-check').id));
        }
        respond(res, 'main-source-' + count, 'read_subagent_changes',
          { taskId, view: 'after', path, offset: (count - 4) * 4000, limit: 4000 });
      } else {
        const actions: [string, string, object][] = [
          ['main-verify', 'verify_subagent_result', { taskId }],
          ['main-apply', 'apply_subagent_changes', { taskId }],
          ['main-config', 'write_file', { path: 'project.godot', content: config }],
          ['main-entry', 'write_file', { path: 'main.gd', content: main }],
          ['main-scene', 'write_file', { path: 'main.tscn', content: scene }],
          ['main-native-run', 'run_godot', { action: 'run', frames: 3, timeoutSeconds: 30 }],
        ];
        const action = actions[count - 4 - pages];
        if (action) respond(res, ...action);
        else {
          assert.equal(count, 10 + pages);
          assert.equal(job('main-native-run').status, 'completed');
          assert(system.includes('sourceSubmissionObligations'));
          assert(!system.includes(uncheckedDebt));
          respond(res);
        }
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!res.headersSent) res.writeHead(500);
      res.end('{}');
    }
  });
  t.after(async () => {
    const kinds = ['engine-job', 'engine-input', 'engine-log', 'engine-request',
      'engine-connection', 'tool-detail', 'tool-payload', 'trace-head', 'trace-event', 'trace-payload',
      'subagent-task', 'subagent-base', 'subagent-source-submission', 'subagent-source-delivery-focus-v1',
      'subagent-progress', 'subagent-progress-checkpoint', 'godot-playtest-input', 'godot-playtest-observation',
      'run', 'agent-goal'];
    const records: Record<string, any[]> = {};
    await local?.app.close(); await api?.app.close(); upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(r => upstream.close(() => r()));
    const databases = [];
    for (const path of [join(root, 'agent/local.sqlite'), join(root, 'api/server.sqlite')]) {
      try { databases.push({ path, sha256: hash(await readFile(path)) }); } catch { /* Setup failure. */ }
    }
    if (databases.some(d => d.path.endsWith('/agent/local.sqlite'))) {
      const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
      try {
        for (const kind of kinds) records[kind] = (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
          .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
      } finally { db.close(); }
    }
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'unbilled-native-godot-compiler-handoff-v1', cleanupComplete: true, passed, owner, project,
      evaluatedRuntime: runtime.identity, runtimeManifestSha256,
      exitAuthentication: runtime.identity.mode === 'frozen-release'
        ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined,
      hostAssertionHelpers: 'working-tree source readers and snapshot assertions; API/Agent service execution uses evaluatedRuntime',
      sessionId, taskId, reported, final, nativeInput, submission, focusData, nativeChecks,
      source: { path, text: source, sha256: hash(source), main, config, scene }, databases, records,
      wires, gatewayWires, errors, childRequests: childWires.length, mainRequests: mainWires.length,
      paidCalls: 0, originalCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
      fullGoalComplete: false,
    }, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), passed, focused }));
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  api = await runtime.createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-compiler-handoff',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await runtime.createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000, godotPath: godot });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await local!.app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 200, r.body); return r.json();
  };
  await call('GET', '/local/bootstrap');
  project = await call('POST', '/local/projects', { name: 'Godot compiler source handoff', engine: 'Godot' });
  sessionId = (await call('POST', '/local/sessions', { projectId: project.id })).id;
  await mkdir(join(project.root, 'docs'), { recursive: true });
  const contract = JSON.stringify({ entry: 'main.gd', engine: 'Godot', modules: { gameplay: { owner: 'gameplay', paths: [path], exports: ['advance()'], state: ['count'] } } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  await local.engines.useConfiguredEngine(owner, project.id);
  goal = local.workflows.create(owner, sessionId, project.id, '基于Godot完整核验源码、真实玩法输入、完整画面、连续动作及全部同步音频；编译不能代替还原度验收',
    'ark', { evidencePolicy: 'artifact' });
  const parent: Run = { id: randomUUID(), projectId: project.id, sessionId, goalId: goal.id, mode: 'ark',
    workMode: 'goal', status: 'running', startedAt: new Date().toISOString(), prompt: goal.objective, text: '' };
  local.store.put('run', owner, parent);
  local.traces.start({ owner, project: project.id, session: sessionId, run: parent.id }, { goalId: goal.id });
  const acceptance = sourceImplementationDeliveryContract([path], 'main.gd');
  local.collaboration.setPlan(owner, sessionId, project.id, { objective: goal.objective, milestones: ['Review actual compiler and source'],
    roles: [{ id: 'gameplay', name: 'Godot gameplay', kind: 'implementer', capabilities: ['project', 'game'], writePaths: [path], deliveryContract: acceptance }] });
  const orchestrationId = hash('compiler handoff baseline ' + project.id);
  const baselineRoot = join(root, 'agent/collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true }); await cp(project.root, baselineRoot, { recursive: true });
  const executor = new IsolatedExecutor(join(root, 'agent'));
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  await executor.close();
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
    { roleId: 'gameplay', objective: 'Implement only assigned counter.gd and check its native compilation', acceptance, writePaths: [path] },
    'owned-compiler-handoff', { orchestrationId, baselineRoot, sourceBinding: {
      contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
  taskId = delegated.id;
  const deadline = Date.now() + 65000;
  reported = local.collaboration.get(owner, project.id, taskId);
  while (['queued', 'running'].includes(reported.status) && Date.now() < deadline && !errors.length)
    reported = await local.collaboration.wait(owner, project.id, taskId, Math.min(25, (deadline - Date.now()) / 1000));
  assert.deepEqual(errors, []); assert.equal(reported.status, 'reported', reported.summary);
  submission = readSubagentSourceSubmission(local.store, owner, reported);
  nativeChecks = submission.nativeChecks;
  assert.equal(nativeChecks[0].status, 'passed'); assert(!submission.remaining.includes(uncheckedDebt));
  assert.equal(submission.grantsAcceptance, false); assert.equal(focused, 1);
  await assert.rejects(readFile(join(project.root, path)), { code: 'ENOENT' });
  local.store.put('run', owner, { ...parent, status: 'completed', endedAt: new Date().toISOString() });
  local.traces.append(owner, parent.id, { kind: 'run.finished', name: 'Actual child source handed off', spanId: parent.id, status: 'completed' });
  const started = await call('POST', '/local/sessions/' + sessionId + '/runs', { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
  const mainDeadline = Date.now() + 35000;
  while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && Date.now() < mainDeadline && !errors.length) await delay(20);
  assert.deepEqual(errors, []); final = local.store.get<Run>('run', started.id, owner)!;
  assert.equal(final.status, 'completed', final.error);
  assert.equal(await readFile(join(project.root, path), 'utf8'), source);
  assert.equal(await readFile(join(project.root, 'main.gd'), 'utf8'), main);
  assert.equal(local.collaboration.get(owner, project.id, taskId).status, 'merged');
  // A host-issued real native input verifies the integrated entry. It is not a
  // model policy/fidelity test; the original engine authorization still applies.
  const native = await local.engines.start(owner, project.id, { action: 'playtest',
    requestId: 'post-main-real-native-input', frames: 180, timeoutSeconds: 20 }, async () => {}, final.id);
  const initial = await local.engines.godotObservation(owner, native.id);
  assert.equal(initial.state.count, 0);
  await local.engines.godotInput(owner, native.id, initial.id, 'advance');
  const after = await local.engines.godotObservation(owner, native.id, initial.id);
  assert.equal(after.state.count, 1); assert.equal(after.state.driver_inputs, 1);
  await local.engines.godotInput(owner, native.id, after.id, undefined, true);
  nativeInput = { initial, after, job: await local.engines.wait(owner, native.id) };
  assert.equal(nativeInput.job.status, 'completed');
  assert.notEqual(local.workflows.goal(owner, sessionId)!.status, 'completed');
  passed = true;
});

test('native compiler handoff rejects damaged, stale and foreign receipts and keeps failed compiler source reviewable',
  { timeout: 60000 }, async t => {
  assert.equal(process.platform, 'darwin');
  const root = await realpath(await mkdtemp('/tmp/lm-godot-compiler-boundaries-'));
  const store = new Store(join(root, 'local.sqlite')), executor = new IsolatedExecutor(root);
  const projects = new ProjectService(store, root);
  const engine = new EngineService(store, root, executor, projects, resolve('.lightmao/tools/godot/4.7.2/Godot.app'));
  const owner = randomUUID(), project = await projects.create(owner, { name: 'Native compiler boundaries', engine: 'Godot', description: '' });
  const contract = '{"entry":"main.gd","modules":{"gameplay":{"paths":["gameplay/counter.gd"]}}}';
  await mkdir(join(project.root, 'docs'), { recursive: true });
  await mkdir(join(project.root, 'gameplay'));
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  await writeFile(join(project.root, 'gameplay/dependency.gd'), 'extends RefCounted\n');
  const snapshot = () => executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
  const baseline = await snapshot(), acceptance = sourceImplementationDeliveryContract([path], 'main.gd');
  const task: SubAgentTask = {
    id: project.id, projectId: randomUUID(), sessionId: randomUUID(), parentRunId: randomUUID(),
    role: { id: 'gameplay', name: 'Native compiler', kind: 'implementer', capabilities: ['project', 'game'],
      writePaths: [path], deliveryContract: acceptance },
    objective: 'Compile assigned source without granting behavior acceptance', acceptance, writePaths: [path],
    sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 },
    baseSha256: baseline.sha256, status: 'running',
    runtimeAttempt: { id: randomUUID(), number: 1, parentRunId: randomUUID(), startedAt: new Date().toISOString() },
    window: 1, dependsOn: [], maxTurns: 4, checkpointEveryTurns: 4, stopConditions: { maxNoProgressCheckpoints: 3 },
    turns: 1, changes: [], leases: [], summary: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const names = ['read_file', 'write_file', 'inspect_module_links', 'run_godot', 'read_engine_log'];
  const archive = new ToolContextArchive(store), checks = new SubagentGodotSourceChecks(store, owner, task);
  const scope = { ownerId: owner, projectId: task.id, sessionId: task.id, runId: task.runtimeAttempt!.id };
  const tools = createEngineTools(engine, owner, project.id, scope.runId, new Set([scope.runId]), names, async () => {});
  const compile = async (id: string) => {
    const args = { action: 'check_script', script: path, timeoutSeconds: 30 };
    const result = await tools.find(t => t.name === 'run_godot')!.execute(id, args, new AbortController().signal);
    const d = archive.save(scope, { id, name: 'run_godot', arguments: args }, result, (result.details as any).failed === true, new Date().toISOString());
    checks.record(d);
    return d;
  };
  const submit = (remaining: string[]) => createSubagentSourceSubmissionTool({
    owner, task, root: project.root, tools: names, store, executor, baseline,
    godotChecks: checks, assertLive: async () => {},
  }).execute(randomUUID(), { summary: 'Exact assigned source; native compilation is only a diagnostic', remaining }, new AbortController().signal);
  const good = 'extends RefCounted\nvar count: int = 0\nfunc advance() -> void:\n\tcount += 1\n';
  const bad = good.replace('var count: int = 0', 'var count: int = "bad-native-type"');
  const rejections: string[] = [];
  let faultFocusPrevented = false;
  let goodDetail: ToolDetail, badDetail: ToolDetail, current: EngineSnapshot, faulty: EngineSnapshot;
  t.after(async () => {
    await engine.close(); await executor.close();
    const kinds = ['engine-job', 'engine-input', 'engine-request', 'engine-log', 'tool-detail', 'tool-payload', 'subagent-source-submission'];
    const records = Object.fromEntries(kinds.map(k => [k, store.list(k, owner)]));
    store.close();
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'unbilled-native-godot-compiler-boundaries-v1', owner, task, project, good, bad,
      goodDetail, badDetail, current, faulty, records, rejections, faultFocusPrevented,
      database: { path: join(root, 'local.sqlite'), sha256: hash(await readFile(join(root, 'local.sqlite'))) },
      paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2));
    console.log(JSON.stringify({ boundaries: join(root, 'evidence.json'), rejected: rejections.length }));
  });
  await engine.useConfiguredEngine(owner, project.id);
  await writeFile(join(project.root, path), good);
  current = await snapshot(); goodDetail = await compile('native-good');
  const passed = checks.current(path, current)!;
  assert.equal(passed.status, 'passed'); assert.equal(passed.interfaceSemantics, 'unverified');
  assert.equal(passed.grantsAcceptance, false);
  const empty = await submit([]);
  assert.equal((empty.details as any).failed, undefined, 'An actual passed compiler may hand source to Main with no fabricated compiler defect');
  const emptyValue = JSON.parse(text(empty.content));
  assert(emptyValue.requiredMainWork.some((v: string) => v.includes('API')));
  assert(emptyValue.requiredMainWork.some((v: string) => v.includes('完整音频')));
  assert.equal(emptyValue.nativeChecks[0].scope, 'native-compiler-only');
  // Restoration consumes original same-attempt archives and no engine phase.
  const countBefore = store.list('engine-job', owner).length;
  const restored = new SubagentGodotSourceChecks(store, owner, task, [goodDetail]);
  assert.deepEqual(restored.current(path, current), passed);
  assert.equal(store.list('engine-job', owner).length, countBefore);
  const foreignCases: [string, string, SubAgentTask][] = [
    ['foreign owner', randomUUID(), task],
    ['foreign task', owner, { ...task, id: randomUUID() }],
    ['foreign attempt', owner, { ...task, runtimeAttempt: { ...task.runtimeAttempt!, id: randomUUID() } }],
    ['foreign assigned path', owner, { ...task, writePaths: ['gameplay/other.gd'] }],
    ['foreign contract', owner, { ...task, sourceBinding: { ...task.sourceBinding!, contractSha256: hash('other') } }],
  ];
  for (const [label, foreignOwner, foreignTask] of foreignCases) {
    assert.equal(readSubagentGodotSourceCheck(store, foreignOwner, foreignTask, goodDetail.id, current.sha256), undefined);
    rejections.push(label);
  }
  const nativeJob = store.list<any>('engine-job', owner)[0];
  const request = store.list<any>('engine-request', owner)[0];
  const damage: [string, string, string, (v: any) => any][] = [
    ['tool detail', 'tool-detail', goodDetail.id, v => ({ ...v, isError: true })],
    ['tool payload', 'tool-payload', goodDetail.id, v => ({ ...v, text: v.text + ' ' })],
    ['native job', 'engine-job', nativeJob.id, v => ({ ...v, phases: [] })],
    ['private input hash', 'engine-job', nativeJob.id, v => ({ ...v, inputHash: hash('foreign request') })],
    ['native request', 'engine-request', request.id, v => ({ ...v, jobId: randomUUID() })],
    ['native input', 'engine-input', nativeJob.id, v => ({ ...v, files: [] })],
    ['native log', 'engine-log', nativeJob.id, v => ({ ...v, text: v.text + 'SCRIPT ERROR: injected diagnostic\n' })],
  ];
  for (const [label, kind, id, mutate] of damage) {
    const original = store.get<any>(kind, id, owner)!;
    try {
      store.put(kind, owner, mutate(original));
      assert.equal(checks.current(path, current), undefined, label);
      rejections.push(label);
    } finally { store.put(kind, owner, original); }
    assert.deepEqual(checks.current(path, current), passed);
  }
  const originalLog = store.get<any>('engine-log', nativeJob.id, owner)!;
  store.remove('engine-log', nativeJob.id, owner);
  assert.equal(checks.current(path, current), undefined); rejections.push('missing log');
  store.put('engine-log', owner, originalLog);
  await writeFile(join(project.root, 'gameplay/dependency.gd'), 'extends RefCounted\nvar changed: int = 2\n');
  assert.equal(checks.current(path, await snapshot()), undefined); rejections.push('dependency source drift');
  const unverified = await submit([]);
  assert.equal((unverified.details as any).failed, true);
  assert(text(unverified.content).includes('变更超出本角色范围'));
  await writeFile(join(project.root, 'gameplay/dependency.gd'), 'extends RefCounted\n');
  assert.deepEqual(await snapshot(), current);
  await writeFile(join(project.root, path), good + '# Actual assigned-source drift\n');
  assert.equal(checks.current(path, await snapshot()), undefined); rejections.push('assigned source drift');
  const stale = await submit([]);
  assert.equal((stale.details as any).failed, true);
  assert(text(stale.content).includes(uncheckedDebt));
  const sourceTools = createProjectTools(project.root, names, executor);
  const tracker = new SubagentProgressTracker(task, baseline), links = new SourceDeliveryLinks();
  for (const [name, args] of [
    ['write_file', { path, content: bad }], ['read_file', { path }],
  ] as [string, object][]) {
    const result = await sourceTools.find(tool => tool.name === name)!.execute('fault-source-' + name, args, new AbortController().signal);
    assert.equal((result.details as any)?.failed, undefined);
    tracker.recordToolResult(name, args, result, false);
    archive.save(scope, { id: 'fault-source-' + name, name, arguments: args }, result, false, new Date().toISOString());
  }
  faulty = await snapshot(); badDetail = await compile('native-code0-fault');
  const failed = checks.current(path, faulty)!;
  assert.equal(failed.status, 'faults');
  const failedJob = store.get<any>('engine-job', failed.jobId, owner)!;
  assert.equal(failedJob.phases[0].code, 0); assert(failedJob.phases[0].errorCount > 0);
  tracker.checkpoint(4, faulty); tracker.checkpoint(8, faulty);
  const state = { task, source: faulty, progress: tracker.snapshot() };
  const deliveryTools = [...names, 'submit_subagent_source'];
  assert.equal(state.progress.unchanged, 1);
  assert.equal(sourceDeliveryFocus(store, owner, state, deliveryTools, links, checks), undefined);
  assert.equal(sourceDeliveryFocus(store, owner, state, deliveryTools, links)?.tool, 'submit_subagent_source',
    'The actual compiler fault is what prevents this complete submission focus');
  faultFocusPrevented = true;
  assert.equal((await submit([])).details?.failed, true);
  const preserve = await submit(['主Agent须审阅并修复当前原生编译错误，仍待完整运行和保真验收。']);
  assert.equal((preserve.details as any).failed, undefined);
  const value = JSON.parse(text(preserve.content));
  assert(value.remaining.includes('Godot原生编译仍有错误：' + path));
  assert.equal(value.nativeChecks[0].status, 'faults'); assert.equal(value.grantsAcceptance, false);
  await writeFile(join(project.root, path), good);
  assert.equal(checks.current(path, await snapshot()), undefined,
    'Latest compiler observation belongs to the broken source; do not borrow an older success');
  rejections.push('latest source drift');
});
