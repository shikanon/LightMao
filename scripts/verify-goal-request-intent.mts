// Native Fastify/API/SDK boundary, using only an explicit localhost provider.
// Captures are immutable local diagnostics, never game acceptance evidence.
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [runtime = 'source', scenario = 'query'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['query', 'explicit-query', 'mixed-amendment', 'continue', 'amend', 'cancel'].includes(scenario));
const workspace = resolve(import.meta.dirname, '..');
const module = (path: string) => pathToFileURL(join(workspace,
  runtime === 'source' ? path.replace(/\.js$/, '.ts') : 'dist/' + path.replace(/^apps\//, ''))).href;
const { createApi } = await import(module('apps/api/server.js'));
const { createLocalAgent } = await import(module('apps/agent/server.js'));
const root = await realpath(await newVerificationRun('goal-request-intent'));
const digest = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const http: unknown[] = [], provider: unknown[] = [], held = new Set<ServerResponse>();
let childCount = 0, mainCount = 0, reached!: () => void;
const ready = new Promise<void>(done => reached = done);
let local: any, api: any, owner = '', sessionId = '', projectId = '';
let failure: string | undefined, before: any, after: any, responseRun: any;
const providerErrors: string[] = [];
const content = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => p.text ?? '').join('\n') : '';
const upstream = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString());
    provider.push({ url: req.url, body, rawSha256: digest(raw) });
    const system = body.messages.filter((m: any) => m.role === 'system')
      .map((m: any) => content(m.content)).join('\n');
    if (body.response_format?.type === 'json_object') {
      assert.equal(body.tools?.length ?? 0, 0);
      assert(system.includes('目标调度助手'));
      const {currentUser} = JSON.parse(content(body.messages.findLast((m: any)=>m.role==='user').content));
      const action = scenario === 'mixed-amendment' ? 'amend' : scenario;
      const chunk = {id:'fixture-routing',choices:[{index:0,delta:{role:'assistant',
        content:JSON.stringify({action,quote:currentUser})},finish_reason:'stop'}]};
      res.writeHead(200, {'content-type':'text/event-stream'});
      res.end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
      return;
    }
    if (system.includes('你是 LightMao 的独立子 Agent')) {
      if (++childCount === 2) reached();
    } else mainCount++;
    // Hold the real requests so the two original seats stay occupied. Native
    // abort/shutdown is responsible for detaching them; there is no paid call.
    held.add(res);
    res.on('close', () => held.delete(res));
  } catch (e) {
    providerErrors.push(String(e));
    if (!res.headersSent) res.writeHead(500);
    res.end('{}');
  }
});
const invoke = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const r = await local.app.inject({ method, url,
    headers: { authorization: 'Bearer ' + login.token }, payload });
  http.push({ method, url, payload, statusCode: r.statusCode, body: r.body });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
let login: any;
try {
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  api = await createApi({ dataDir: join(root, 'api'), demo: true,
    arkKey: 'explicit-unbilled-goal-request-intent',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: join(root, 'agent'),
    apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  await invoke('GET', '/local/bootstrap');
  const project = await invoke('POST', '/local/projects',
    { name: 'Unbilled ordinary request boundary', engine: 'Web' });
  projectId = project.id;
  sessionId = (await invoke('POST', '/local/sessions', { projectId })).id;
  const goal = local.workflows.create(owner, sessionId, projectId,
    '完成完整游戏；原约束、独立职责与真实视听核验保持有效。', 'ark', {});
  const at = new Date().toISOString(), parent = { id: randomUUID(), projectId, sessionId,
    goalId: goal.id, workMode: 'goal', mode: 'ark', status: 'completed',
    startedAt: at, endedAt: at, prompt: goal.objective, text: 'Fixture parent, no acceptance.' };
  local.store.put('run', owner, parent);
  local.collaboration.setPlan(owner, sessionId, projectId, { objective: goal.objective,
    milestones: ['Original independent obligations'],
    roles: [
      ...['one', 'two'].map(id => ({ id, name: id, kind: 'reviewer', writePaths: [] })),
      { id: 'three', name: 'Queued implementation', kind: 'implementer',
        capabilities: ['project'], writePaths: ['pending.js'] },
    ] });
  for (const roleId of ['one', 'two'])
    await local.collaboration.delegate(owner, login.token, sessionId, projectId, parent.id, 'ark',
      { roleId, objective: 'ACTUAL_HELD_REVIEWER_' + roleId, acceptance: 'No acceptance', writePaths: [] });
  await Promise.race([ready, delay(16000).then(() => { throw Error('Two real SDK workers did not start'); })]);
  await local.collaboration.delegate(owner, login.token, sessionId, projectId, parent.id, 'ark',
    { roleId: 'three', objective: 'ACTUAL_ORIGINAL_QUEUED_IMPLEMENTATION',
      acceptance: 'Actual implementation remains pending', writePaths: ['pending.js'] });
  const snapshot = () => ({
    goal: structuredClone(local.workflows.goal(owner, sessionId)),
    contracts: structuredClone(local.store.list('goal-contract', owner)),
    tasks: structuredClone(local.collaboration.tasks(owner, sessionId)),
    observations: local.collaboration.tasks(owner, sessionId)
      .map((t: any) => ({ taskId: t.id, ...local.collaboration.observation(owner, projectId, t.id) })),
    cancellations: structuredClone(local.store.list('subagent-cancellation', owner)),
    attempts: structuredClone(local.store.list('subagent-execution-attempt', owner)),
    childCount, mainCount,
  });
  before = snapshot();
  assert.deepEqual(before.tasks.map((t: any) => t.status).toSorted(), ['queued', 'running', 'running']);
  assert.equal(before.observations.filter((o: any) => o.activity.workerStarted).length, 2);
  const prompts: Record<string, string> = { query: '现在进度怎么样？',
    'explicit-query': '请告诉我原任务目前的状态', 'mixed-amendment': '现在进度怎么样？另外把攻击键改为 J。',
    continue: '按原计划继续', amend: '把攻击键改为 J，并保持其余规则。', cancel: '取消当前任务' };
  responseRun = await invoke('POST', `/local/sessions/${sessionId}/runs`, {
    prompt: prompts[scenario], mode: 'ark',
    ...(scenario === 'explicit-query' ? { goalIntent: 'query' } : {}),
  });
  after = snapshot();
  const unchanged = ['query', 'explicit-query', 'continue'].includes(scenario);
  if (unchanged) {
    assert.equal(after.goal.contractHash, before.goal.contractHash);
    assert.equal(after.goal.contractVersion, before.goal.contractVersion);
    assert.deepEqual(after.goal.userConstraints, before.goal.userConstraints);
    assert.deepEqual(after.contracts, before.contracts);
    assert.deepEqual(after.tasks, before.tasks);
    assert.deepEqual(after.cancellations, before.cancellations);
    assert.deepEqual(after.attempts, before.attempts);
  } else if (scenario === 'cancel') {
    assert.equal(after.goal.status, 'paused');
    assert.equal(after.goal.contractHash, before.goal.contractHash);
    assert.equal(after.goal.contractVersion, before.goal.contractVersion);
    assert(after.tasks.every((t: any) => t.status === 'cancelled'));
    assert(after.tasks.every((t: any) => t.cancellation?.origin === 'user'));
  } else {
    assert.equal(after.goal.contractVersion, before.goal.contractVersion + 1);
    assert.equal(after.goal.userConstraints.at(-1).text, prompts[scenario]);
    assert(after.tasks.every((t: any) => t.status === 'cancelled'));
  }
  if (['query', 'explicit-query'].includes(scenario)) {
    assert.deepEqual(after.goal, before.goal);
    assert.equal(responseRun.status, 'completed');
    assert.equal(responseRun.toolCount, 0);
    assert.equal(mainCount, 0);
    assert.equal(childCount, 2);
    const events = await invoke('GET', `/local/runs/${responseRun.id}/events`);
    const observation = events.find((e: any) => e.type === 'goal.progress');
    assert(observation, 'The host must publish actual query facts, not ask a model to infer status.');
    assert.equal(observation.data.snapshot.goal.contractHash, before.goal.contractHash);
    assert.deepEqual(observation.data.snapshot.children.map((c: any) => c.status).toSorted(),
      ['queued', 'running', 'running']);
    assert.equal(events.filter((e: any) => e.type === 'text.delta')
      .map((e: any) => e.data.delta).join(''), responseRun.text);
    const stream = await local.app.inject({ method: 'GET',
      url: `/local/runs/${responseRun.id}/stream`,
      headers: { authorization: 'Bearer ' + login.token } });
    http.push({ method: 'GET', url: `/local/runs/${responseRun.id}/stream`,
      statusCode: stream.statusCode, body: stream.body });
    assert.equal(stream.statusCode, 200);
    const streamed = stream.body.split('\n').filter((line: string) => line.startsWith('data: '))
      .map((line: string) => JSON.parse(line.slice(6)));
    assert.deepEqual(streamed, events);
  }
  assert.equal(provider.filter((p:any)=>p.body.response_format?.type === 'json_object').length,
    scenario === 'explicit-query' ? 0 : 1);
  assert.deepEqual(providerErrors, []);
} catch (e) {
  failure = e instanceof Error ? e.stack ?? e.message : String(e);
} finally {
  // Capture before teardown changes any held worker or Goal.
  const rows: any[] = local?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() ?? [];
  const originals: any[] = [];
  for (const path of ['scripts/verify-goal-request-intent.mts', 'apps/agent/server.ts',
    'apps/agent/goal-request-intent.ts', 'apps/agent/intent-model.ts', 'apps/agent/collaboration.ts', 'apps/agent/workflows.ts',
    ...(runtime === 'dist' ? ['dist/agent/server.js'] : [])]) {
    try { const bytes = await readFile(join(workspace, path)); originals.push({ path, sha256: digest(bytes) }); }
    catch (e: any) { if (e.code !== 'ENOENT') throw e; }
  }
  const evidence = { protocol: 'native-goal-request-intent-v1', runtime, scenario, root, owner,
    sessionId, projectId, before, after, responseRun, http, provider, rows, originals, providerErrors,
    fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
    grantsAcceptance: false, fullGoalComplete: false, passed: !failure, failure };
  const path = join(root, 'evidence.private.json'), bytes = JSON.stringify(evidence, null, 2) + '\n';
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  // Closing uses native aborts, so no held remote effect can survive this fixture.
  await local?.app.close();
  await api?.app.close();
  for (const res of held) res.destroy();
  upstream.closeAllConnections();
  if (upstream.listening) await new Promise<void>(done => upstream.close(() => done()));
  console.log(JSON.stringify({ evidence: path, sha256: digest(bytes), runtime, scenario,
    passed: !failure, failure, realProviderCalls: 0, fullGoalComplete: false }));
}
if (failure) process.exitCode = 1;
