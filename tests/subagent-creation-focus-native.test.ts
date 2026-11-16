import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { loadReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies, type NativeGatewayBody } from './native-gateway-capture.ts';
import { createFrontendEngineTools } from '../apps/agent/frontend-engine-tools.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { AgentGoal, Run, ToolDetail } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const control = process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_CONTROL === '1';
const packagedLibrary = process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_PACKAGED_LIBRARY === '1';
const textOf = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => textOf(p.text)).join('\n') : JSON.stringify(v);
const paths = ['runtime/scene.js', 'runtime/hud.js'];
const sources = [
  (packagedLibrary ? 'import {Scene} from "../vendor/three/three.mjs";\n' : '') +
  'export function createScene(){return {count:0};}\n' +
    '// Actual paginated source ' + 'native source '.repeat(700) + '\n',
  'export function createHud(scene){return String(scene.count);}\n',
];
const remaining = ['Main must integrate these modules and verify gameplay, original artwork, continuous motion and complete synchronized audio.'];
function sse(res: ServerResponse, delta: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [[delta, null], [{}, 'tool_calls' in delta ? 'tool_calls' : 'stop']])
    res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-missing-module-fixture',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
    }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
const call = (id: string, name: string, args: unknown) => ({
  role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }],
});

async function fixture(t: TestContext, boundary: 'normal' | 'appeared-target' | 'changed-goal' = 'normal') {
  const dir = await realpath(await mkdtemp('/tmp/lm-native-creation-focus-'));
  const runtime = process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_RUNTIME_ROOT
    ? await loadReferenceRuntime(process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_RUNTIME_ROOT,
        process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_RUNTIME_SHA256)
    : undefined;
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let owner = '', taskId = '', sessionId = '', projectId = '';
  let goal: AgentGoal;
  let offset = 0, fullReadBeforeFocus = false, normalRecovery = false;
  const errors: string[] = [], wires: any[] = [], rawHttp: any[] = [], focuses: string[] = [];
  let gatewayWires: NativeGatewayBody[] = [];
  const upstream = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks), body = JSON.parse(bytes.toString());
      rawHttp.push({ bytes: bytes.length, sha256: hash(bytes), body: bytes.toString() });
      const system = body.messages.filter((m: any) => m.role === 'system')
        .map((m: any) => textOf(m.content)).join('\n');
      assert(system.includes('你是 LightMao 的独立子 Agent'));
      wires.push(body);
      const count = wires.length;
      const tools = body.tools?.map((v: any) => v.function.name) ?? [];
      const choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
      if (count === 1) sse(response, call('original-contract', 'read_file', { path: 'docs/game-contract.json' }));
      else if (count === 2) sse(response, call('original-scene', 'write_file', { path: paths[0], content: sources[0] }));
      else if (choice === 'write_file') {
        assert.equal(control, false);
        assert.equal(fullReadBeforeFocus, true);
        assert.equal(local!.collaboration.get(owner, projectId, taskId).status, 'running');
        assert(system.includes('<source_creation_focus data_only="true">') && system.includes(paths[1]));
        assert.equal(body.parallel_tool_calls, false);
        assert.deepEqual(tools, ['write_file']);
        const parameters = body.tools[0].function.parameters;
        assert.deepEqual(Object.keys(parameters.properties), ['content']);
        assert.deepEqual(parameters.required, ['content']);
        assert.equal(parameters.additionalProperties, false);
        assert.equal(parameters.properties.content.maxLength, 128000);
        focuses.push(choice);
        assert.equal(focuses.length, 1);
        if (boundary === 'appeared-target')
          await writeFile(join(dir, 'agent/collaboration', owner, taskId, 'project', paths[1]),
            'export const concurrentHud = true;\n');
        if (boundary === 'changed-goal')
          local!.store.put('agent-goal', owner, { ...local!.workflows.goal(owner, sessionId)!,
            contractHash: hash('changed original Goal contract') });
        sse(response, call('original-hud', 'write_file', { content: sources[1] }));
      } else if (focuses.length && !normalRecovery) {
        assert.equal(choice, undefined);
        assert(tools.includes('read_file') && tools.includes('write_file'));
        assert(!system.includes('<source_creation_focus data_only="true">'));
        normalRecovery = true;
        if (boundary === 'normal')
          sse(response, call('original-hud-read', 'read_file', { path: paths[1] }));
        else sse(response, { role: 'assistant', content: '当前绑定变化，创建被拒绝，保留实际文件并交接。' });
      } else if (choice === 'inspect_module_links') {
        assert(normalRecovery);
        sse(response, call('original-static-' + count, 'inspect_module_links', {
          path: system.includes('"path":"runtime/hud.js"') ? paths[1] : paths[0],
        }));
      } else if (choice === 'submit_subagent_source') {
        assert(normalRecovery);
        sse(response, call('original-submission', 'submit_subagent_source', {
          summary: 'Implemented both original assigned modules', remaining,
        }));
      } else {
        assert(count < 40, 'Keep original native no-progress checkpoints');
        sse(response, call('original-scene-read-' + count, 'read_file', {
          path: paths[0], offset: offset < sources[0].length ? offset : 0, limit: 4000,
        }));
        offset = Math.min(sources[0].length, offset + 4000);
        if (offset === sources[0].length) fullReadBeforeFocus = true;
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    if (local && taskId) {
      const task = local.collaboration.get(owner, projectId, taskId);
      const details = local.store.list<ToolDetail>('tool-detail', owner).filter(v => v.sessionId === taskId);
      const actual = await Promise.all(paths.map(async path => ({
        path, text: await readFile(join(dir, 'agent/collaboration', owner, taskId, 'project', path), 'utf8')
          .catch(e => { if (e.code === 'ENOENT') return null; throw e; }),
      })));
      await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
        protocol: 'lightmao-native-missing-module-fixture-v1', control, boundary, packagedLibrary, rawHttp, wires, gatewayWires, errors,
        focuses, fullReadBeforeFocus, normalRecovery, task, details, actual,
        paidCalls: 0, productionBudgetsChanged: false, fullGoalComplete: false,
        evaluatedRuntime: runtime?.identity,
        traces: local.store.list<any>('trace-event', owner),
        traceHeads: local.store.list<any>('trace-head', owner),
        tracePayloads: local.store.list<any>('trace-payload', owner),
        toolPayloads: local.store.list<any>('tool-payload', owner).filter(v => details.some(d => d.id === v.id)),
      }, null, 2));
      console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'), control, boundary,
        childRequests: wires.length, focuses: focuses.length,
        unchanged: task.progressCheckpoint?.unchangedCheckpoints, files: actual.map(f => [f.path, f.text !== null]) }));
    }
    await local?.app.close();
    await api?.app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  api = await (runtime?.createApi ?? createApi)({ dataDir: join(dir, 'api'), demo: true,
    arkKey: 'explicit-unbilled-missing-module-fixture',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const createAgent: typeof createLocalAgent = process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_CONTROL_ROOT
    ? (await import(process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_CONTROL_ROOT + '/apps/agent/server.ts')).createLocalAgent
    : runtime?.createLocalAgent ?? createLocalAgent;
  const agentDir = join(dir, 'agent');
  local = await createAgent({ dataDir: agentDir, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  const localCall = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await local!.app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 200, r.body); return r.json();
  };
  await localCall('GET', '/local/bootstrap');
  const project = await localCall('POST', '/local/projects', { name: 'Native missing module', engine: 'Web' });
  projectId = project.id;
  sessionId = (await localCall('POST', '/local/sessions', { projectId })).id;
  await mkdir(join(project.root, 'docs'));
  const contract = JSON.stringify({ entry: 'index.html', modules: {
    framework: { owner: 'framework', paths, exports: ['createScene()', 'createHud(scene)'] },
  } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  await writeFile(join(project.root, 'index.html'), '<!doctype html><title>Main-owned entry</title>');
  goal = local.workflows.create(owner, sessionId, projectId,
    '实现原始分派模块，完整玩法、原片视觉、连续动作和音频同步仍须主工程验证', 'ark', { evidencePolicy: 'artifact' });
  const parent: Run = { id: randomUUID(), projectId, sessionId, goalId: goal.id,
    mode: 'ark', workMode: 'goal', status: 'running', startedAt: new Date().toISOString(),
    prompt: goal.objective, text: '' };
  local.store.put('run', owner, parent);
  local.traces.start({ owner, project: projectId, session: sessionId, run: parent.id }, { goalId: goal.id });
  const acceptance = sourceImplementationDeliveryContract(paths, 'index.html');
  local.collaboration.setPlan(owner, sessionId, projectId, { objective: goal.objective,
    milestones: ['Implement the whole original assigned source scope'],
    roles: [{ id: 'framework', name: 'Framework', kind: 'implementer', capabilities: ['project'],
      writePaths: paths, deliveryContract: acceptance }] });
  const orchestrationId = hash('native missing-module original ' + projectId);
  const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  const executor = new IsolatedExecutor(agentDir);
  t.after(() => executor.close());
  if (packagedLibrary) {
    // A library is infrastructure, not host-authored game source. Install it
    // through the original tool and freeze it into the original child baseline.
    const tool = createFrontendEngineTools({ root: project.root, executor,
      allowed: ['prepare_frontend_engine'], beforeCommit: async () => {} })[0];
    const result = await tool.execute('native-original-shared-library',
      { engine: 'threejs', outputDir: 'vendor/three' });
    const receipt = JSON.parse(result.content.filter(p => p.type === 'text').map(p => p.text).join('\n'));
    assert.equal(receipt.grantsAcceptance, false);
    assert.equal(receipt.moduleSurface.protocol, 'packaged-esm-surface-v1');
    // Refresh this fixture's not-yet-delegated baseline with the actual SDK.
    await cp(project.root, baselineRoot, { recursive: true });
  }
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, projectId, parent.id, 'ark',
    { roleId: 'framework', objective: 'Implement the two original exact assigned source modules', acceptance,
      writePaths: paths }, 'native-original-delegation', { orchestrationId, baselineRoot,
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
  taskId = delegated.id;
  // Host fixture deadline only. Concurrent native worker startup can exceed
  // 65 seconds before the original third unchanged checkpoint; keep every
  // production turn, no-progress limit and stop condition unchanged.
  const deadline = Date.now() + 100000;
  let reported: SubAgentTask = local.collaboration.get(owner, projectId, taskId);
  while (['queued', 'running'].includes(reported.status) && Date.now() < deadline && !errors.length)
    reported = await local.collaboration.wait(owner, projectId, taskId,
      Math.min(25, (deadline - Date.now()) / 1000));
  assert.deepEqual(errors, []);
  assert.equal(reported.status, boundary === 'changed-goal' ? 'stale' : 'reported', reported.summary);
  assert(fullReadBeforeFocus);
  const privateRoot = join(agentDir, 'collaboration', owner, taskId, 'project');
  assert.equal(await readFile(join(privateRoot, paths[0]), 'utf8'), sources[0]);
  for (const path of paths) await assert.rejects(readFile(join(project.root, path)), { code: 'ENOENT' });
  assert.equal(local.workflows.goal(owner, sessionId)!.objective, goal.objective);
  assert.notEqual(local.workflows.goal(owner, sessionId)!.status, 'completed');
  assert.equal(reported.acceptance, acceptance);
  if (boundary !== 'normal') {
    assert.equal(focuses.length, 1);
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter(v => v.sessionId === taskId);
    const blocked = details.find(v => v.toolCallId === 'original-hud');
    assert(blocked?.isError, 'Actual native tool boundary must refuse the stale creation');
    assert.equal(reported.sourceSubmission, undefined);
    if (boundary === 'appeared-target')
      assert.equal(await readFile(join(privateRoot, paths[1]), 'utf8'), 'export const concurrentHud = true;\n');
    else await assert.rejects(readFile(join(privateRoot, paths[1])), { code: 'ENOENT' });
    return;
  }
  if (control) {
    assert.equal(focuses.length, 0);
    assert.equal(reported.sourceSubmission, undefined);
    assert.equal(reported.progressCheckpoint?.unchangedCheckpoints, 3);
    await assert.rejects(readFile(join(privateRoot, paths[1])), { code: 'ENOENT' });
    return;
  }
  assert.equal(focuses.length, 1);
  assert(normalRecovery);
  assert.equal(await readFile(join(privateRoot, paths[1]), 'utf8'), sources[1]);
  assert.equal(reported.changes.length, 2);
  assert.deepEqual(reported.sourceSubmission?.remaining, remaining);
  assert.equal(local.collaboration.sourceSubmission(owner, projectId, taskId)?.grantsAcceptance, false);
  const details = local.store.list<ToolDetail>('tool-detail', owner).filter(v => v.sessionId === taskId);
  const creation = details.find(v => v.toolCallId === 'original-hud');
  assert(creation && !creation.isError);
  const payload = local.store.get<{ text: string }>('tool-payload', creation.id, owner)!;
  const archived = JSON.parse(payload.text);
  assert.deepEqual(archived.arguments, { path: paths[1], content: sources[1], createOnly: true });
  assert.deepEqual(archived.receivedArguments, { content: sources[1] });
}
test('native missing-module creation breaks the original self-read stop without host source, extra turns or implicit Main merge',
  { timeout: 120000 }, t => fixture(t));
if (!control && !process.env.LIGHTMAO_CREATION_FOCUS_NATIVE_CONTROL_ROOT) {
  test('native creation refuses a target that appears between the real HTTP request and original tool execution',
    { timeout: 120000 }, t => fixture(t, 'appeared-target'));
  test('native creation refuses an original Goal contract changed during the actual HTTP request',
    { timeout: 120000 }, t => fixture(t, 'changed-goal'));
}
