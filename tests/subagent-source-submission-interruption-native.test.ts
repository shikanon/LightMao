import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { ChildContext } from '../apps/agent/collaboration.ts';
import type { Run } from '../packages/shared/types.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const boundary = process.env.LIGHTMAO_SOURCE_INTERRUPTION_BOUNDARY ?? 'before_finalize';
assert(['before_finalize', 'before_checkpoint'].includes(boundary));
const control = process.env.LIGHTMAO_SOURCE_INTERRUPTION_EXPECT_LOST === '1';
const stop = process.env.LIGHTMAO_SOURCE_INTERRUPTION_STOP ?? 'host_shutdown';
assert(['host_shutdown', 'user_cancel'].includes(stop));
const textOf = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => textOf(p.text)).join('\n') : JSON.stringify(v);
const path = 'gameplay/game.js';
const source = 'export const createGame = () => ({count:0});\n';
const remaining = ['Original Main integration, real gameplay, generated art, continuous motion and full synchronized audio remain unverified.'];
function sse(res: ServerResponse, id: string, name: string, args: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const delta = { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] };
  for (const [part, finish] of [[delta, null], [{}, 'tool_calls']])
    res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-source-interruption',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
    }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

test('native successful source submission remains readable after host interruption without replay or status promotion',
  { timeout: 60000 }, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-native-source-interruption-'));
  const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_SOURCE_INTERRUPTION_RUNTIME_ROOT,
    process.env.LIGHTMAO_SOURCE_INTERRUPTION_RUNTIME_SHA256);
  if (control) assert.equal(runtime.identity.mode, 'frozen-release');
  const rawRequests: any[] = [], errors: string[] = [];
  let api: any, local: any, executor: any;
  let reached!: () => void;
  const boundaryReached = new Promise<void>(resolve => reached = resolve);
  let returnedResult: unknown, atBoundary: unknown, parentRead: unknown;
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      rawRequests.push({ path: request.url, body: raw, bytes: Buffer.byteLength(raw), sha256: hash(raw) });
      const body = JSON.parse(raw), count = rawRequests.length;
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => textOf(m.content)).join('\n');
      assert(system.includes('你是 LightMao 的独立子 Agent'), 'No Main or paid model request is expected');
      assert(body.tools.some((v: any) => v.function.name === 'submit_subagent_source'));
      if (count === 1) sse(response, 'native-contract', 'read_file', { path: 'docs/game-contract.json' });
      else if (count === 2) sse(response, 'native-source', 'write_file', { path, content: source });
      else {
        assert.equal(count, 3, 'Successful submission must not replay the child');
        sse(response, 'native-submit', 'submit_subagent_source', { summary: 'Actual original scoped source', remaining });
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    await executor?.close();
    await local?.app.close();
    await api?.app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  api = await runtime.createApi({ dataDir: join(dir, 'api'), demo: true,
    arkKey: 'explicit-unbilled-source-interruption',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  const gatewayRawRequests = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const agentDir = join(dir, 'agent');
  const makeAgent = () => runtime.createLocalAgent({ dataDir: agentDir,
    apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  local = await makeAgent();
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const response = await local.app.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, 200, response.body); return response.json();
  };
  await call('GET', '/local/bootstrap');
  const project = await call('POST', '/local/projects', { name: 'Native source interruption', engine: 'Web' });
  const sessionId = (await call('POST', '/local/sessions', { projectId: project.id })).id;
  await mkdir(join(project.root, 'docs'));
  const contract = JSON.stringify({ entry: 'index.html', modules: { gameplay: { owner: 'gameplay', paths: [path] } } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  const goal = local.workflows.create(owner, sessionId, project.id,
    'Retain original source and all gameplay, art, motion and synchronized audio fidelity obligations', 'ark', { evidencePolicy: 'artifact' });
  const parent: Run = { id: randomUUID(), projectId: project.id, sessionId, goalId: goal.id,
    mode: 'ark', workMode: 'goal', status: 'running', startedAt: new Date().toISOString(),
    prompt: goal.objective, text: '' };
  local.store.put('run', owner, { ...parent, ownerId: owner });
  local.traces.start({ owner, project: project.id, session: sessionId, run: parent.id }, { goalId: goal.id });
  const acceptance = sourceImplementationDeliveryContract([path], 'index.html');
  local.collaboration.setPlan(owner, sessionId, project.id, { objective: goal.objective,
    milestones: ['Read the actual submitted source without promoting a stopped task'],
    roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer', capabilities: ['project'],
      writePaths: [path], deliveryContract: acceptance }] });
  const orchestrationId = hash('native-source-interruption ' + project.id);
  const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  const { IsolatedExecutor } = await import('../apps/agent/isolation.ts');
  executor = new IsolatedExecutor(agentDir);
  const baseline = await executor.file(baselineRoot, false, 'fingerprint_project', {}) as EngineSnapshot;
  // Wrap only the real native child. Do not manufacture a successful tool,
  // result, source receipt or final task. Abort releases the observation latch.
  const realChild = local.collaboration.options.runChild;
  const pause = async (ctx: ChildContext) => {
    atBoundary = local.store.get('subagent-task', ctx.task.id, owner);
    reached();
    await new Promise<void>(resolve => {
      if (ctx.signal.aborted) resolve();
      else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  };
  local.collaboration.options.runChild = async (ctx: ChildContext) => {
    if (boundary === 'before_checkpoint') {
      const realCheckpoint = ctx.checkpoint;
      ctx = { ...ctx, checkpoint: async turns => {
        if (local.store.list('subagent-source-submission', owner).some((v: any) => v.taskId === ctx.task.id))
          await pause(ctx);
        return realCheckpoint(turns);
      } };
    }
    const result = await realChild(ctx);
    returnedResult = result;
    if (boundary === 'before_finalize') await pause(ctx);
    return result;
  };
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
    { roleId: 'gameplay', objective: 'Implement only the actual assigned module', acceptance, writePaths: [path] },
    'native-source-interruption-delegation', { orchestrationId, baselineRoot,
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
  await Promise.race([boundaryReached, local.collaboration.wait(owner, project.id, delegated.id, 25)
    .then((task: any) => { throw Error('Native child did not reach submission boundary: ' + task.summary + '\n' + errors.join('\n')); })]);
  assert.deepEqual(errors, []);
  assert.equal(rawRequests.length, 3);
  const submissions = local.store.list('subagent-source-submission', owner);
  assert.equal(submissions.length, 1);
  const record = submissions[0];
  const beforeShutdown = local.collaboration.get(owner, project.id, delegated.id);
  assert.equal(beforeShutdown.status, 'running');
  assert.equal(!!beforeShutdown.sourceSubmission, !control);
  const privateRoot = local.store.get('project', delegated.id, owner).root;
  const sourceBefore = await executor.file(privateRoot, false, 'fingerprint_project', {});
  assert.equal(sourceBefore.sha256, record.sourceSha256);
  assert.equal(await readFile(join(privateRoot, path), 'utf8'), source);
  if (stop === 'user_cancel')
    await local.collaboration.cancel(owner, project.id, delegated.id,
      { origin: 'user', code: 'EXPLICIT_FIXTURE_CANCEL', reason: 'Explicitly stop this fresh local fixture task.' });
  await local.app.close();
  local = await makeAgent();
  const restarted = local.collaboration.get(owner, project.id, delegated.id);
  const stoppedStatus = stop === 'user_cancel' ? 'cancelled' : 'interrupted';
  assert.equal(restarted.status, stoppedStatus);
  assert.equal(restarted.cancellation.origin, stop === 'user_cancel' ? 'user' : 'host');
  assert.equal(restarted.cancellation.code, stop === 'user_cancel' ? 'EXPLICIT_FIXTURE_CANCEL' : 'SERVICE_SHUTDOWN');
  assert.equal(rawRequests.length, 3);
  assert.equal(restarted.acceptance, acceptance);
  assert.deepEqual(restarted.goalBinding, beforeShutdown.goalBinding);
  assert.deepEqual(restarted.runtimeAttempt, beforeShutdown.runtimeAttempt);
  const reading = local.collaboration.sourceSubmission(owner, project.id, delegated.id);
  const obligations = local.collaboration.sourceSubmissionObligations(owner, project.id, sessionId);
  if (control) {
    assert.equal(reading, undefined);
    assert.equal(restarted.branchSha256, undefined);
    assert.deepEqual(restarted.changes, []);
    assert.deepEqual(obligations.tasks, []);
  } else {
    assert.deepEqual(reading.remaining, remaining);
    assert.equal(reading.ref, record.id);
    assert.equal(reading.grantsAcceptance, false);
    assert.deepEqual(obligations.tasks[0].remaining, remaining);
    assert.equal(restarted.branchSha256, sourceBefore.sha256);
    assert.equal(restarted.changes.length, 1);
    await assert.rejects(local.collaboration.verify(owner, project.id, parent.id, delegated.id));
    await assert.rejects(local.collaboration.merge(owner, project.id, parent.id, delegated.id, new AbortController().signal));
    // Read the real parent tool route. This must reauthenticate the private
    // bytes but cannot change a stopped worker's status or acceptance.
    const { createCollaborationTools } = await import('../apps/agent/collaboration-tools.ts');
    const { SubagentChangesService } = await import('../apps/agent/subagent-changes.ts');
    const { ProjectService } = await import('../apps/agent/projects.ts');
    const projects = new ProjectService(local.store, agentDir);
    const changes = new SubagentChangesService({ store: local.store, projects, executor, dataDir: agentDir });
    const tools = createCollaborationTools({ owner, token: login.token, project: project.id,
      session: sessionId, run: parent.id, mode: 'ark', service: local.collaboration, changes, ground: local.groundTruth });
    const manifest = await tools.find((tool: any) => tool.name === 'read_subagent_changes')!
      .execute('native-parent-read', { taskId: delegated.id, view: 'manifest' }, new AbortController().signal);
    parentRead = manifest;
    assert.equal((manifest.details as any)?.failed, undefined);
    assert(textOf(manifest.content).includes(record.id));
    assert(textOf(manifest.content).includes(remaining[0]));
    assert.equal(local.collaboration.get(owner, project.id, delegated.id).status, stoppedStatus);
  }
  await assert.rejects(readFile(join(project.root, path)), { code: 'ENOENT' });
  assert.notEqual(local.workflows.goal(owner, sessionId).status, 'completed');
  const sourceAfter = await executor.file(privateRoot, false, 'fingerprint_project', {});
  assert.deepEqual(sourceAfter, sourceBefore);
  const kinds = ['subagent-task', 'subagent-base', 'subagent-source-submission', 'subagent-execution-attempt',
    'subagent-attempt-stop', 'subagent-cancellation', 'run', 'agent-goal', 'tool-detail', 'tool-payload',
    'trace-head', 'trace-event', 'trace-payload', 'project', 'collaboration-plan'];
  const records = Object.fromEntries(kinds.map(kind => [kind, local.store.list(kind, owner)]));
  const exitAuthentication = runtime.identity.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined;
  await writeFile(join(dir, 'evidence.json'), JSON.stringify({
    kind: 'unbilled-native-source-submission-interruption', boundary, stop, control, loopbackOnly: true,
    evaluatedRuntime: runtime.identity, exitAuthentication, owner, taskId: delegated.id, projectId: project.id,
    sessionId, atBoundary, returnedResult, beforeShutdown, restarted, reading, obligations, parentRead,
    sourceBefore, sourceAfter, rawRequests, gatewayRawRequests, records,
    originalAcceptancePreserved: true, originalGoalPreserved: true, paidCalls: 0, fullGoalComplete: false,
  }, null, 2));
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), boundary, stop, control,
    sourceVisibleAfterRestart: !!reading, status: restarted.status, childRequests: rawRequests.length, paidCalls: 0 }));
});
