// Loopback-only native Main/Child SDK, real file-worker, merge and SQLite.
// Initial partial deliveries and all model/vision replies are declared fixtures.
// No benchmark project, paid provider, production permission or budget changes.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, realpath, writeFile, unlink } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { captureNativeGatewayBodies } from '../tests/native-gateway-capture.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { visualCriteria } from '../packages/shared/perception.ts';

const [runtime = 'source', scenario = 'missing'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['missing', 'paraphrase', 'blocked-dependency', 'source-race', 'plan-race',
  'reference-race', 'user-cancel'].includes(scenario));
const workspace = resolve(import.meta.dirname, '..'), root = await realpath(await newVerificationRun('game-implementation'));
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const load = (path: string) => import(pathToFileURL(join(workspace, runtime === 'source'
  ? path.replace(/\.js$/u, '.ts') : 'dist/' + path.replace(/^apps\//u, ''))).href);
const originals = ['scripts/verify-game-implementation-native.mts', 'apps/agent/game-implementation-work.ts',
  'apps/agent/game-collaboration-orchestrator.ts', 'apps/agent/game-stage-state.ts',
  'apps/agent/subagent-task-context.ts', 'apps/agent/server.ts', 'apps/agent/workflows.ts',
  'apps/agent/structured-plan.ts', 'apps/agent/plan-dependency-calibration.ts',
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/main-preflight-focus.ts', 'apps/agent/long-horizon.ts',
  'dist/agent/server.js', 'dist/api/server.js'];
const identities = async () => Promise.all(originals.map(async path => {
  const bytes = await readFile(join(workspace, path)); return { path, bytes: bytes.length, sha256: sha(bytes) };
}));
const sourceAtStart = await identities(), wires: any[] = [], http: any[] = [], calls: any[] = [],
  errors: string[] = [], initialEvents: any[] = [], transitions: any[] = [], childReads: any[] = [];
let api: any, local: any, executor: any, initialService: any, modules: any, facadePath: string | undefined,
  facadeReceipt: any, gatewayWires: any[], owner = '', token = '', session: any, project: any,
  goal: any, parent: any, run: any, reference: any, initialResult: any, beforeTasks: any,
  dependencyPlan: any, highScore: any, initialSnapshot: any, failure: string | undefined;
let ordinary = 0, childCall: any, childField = 'implementation-assignment', childOffset = 0,
  childTurn = 0, assignedTask: any, reviewMutation = false;
const render = 'export const render = state => ({count:state.count});\n';
const core = 'export const createState = () => ({count:0});\n';
const rules = 'export const advance = state => { state.count += 1; };\n';
const html = '<!doctype html><meta charset="utf-8"><title>Unbilled integration fixture</title>';
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.map(p => text(p.text)).join('\n') : '';
const wait = async (p: () => boolean, description: string, timeoutMs = 30000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !errors.length) { if (p()) return; await delay(10); }
  throw Error(description + ': ' + JSON.stringify(errors));
};
const currentPlan = () => local.store.get('agent-plan', session.id, owner);
const tasks = () => local.collaboration.tasks(owner, session.id);
const nextTask = () => tasks().find((t: any) => t.window > 1);
const provider = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw),
      system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n'),
      reviewText = text(body.messages[1]?.content), names = body.tools?.map((t: any) => t.function.name) || [],
      choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
    const wire: any = { path: req.url, body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) };
    wires.push(wire);
    let outgoing: any, content = '隔离协议观察完成；整款游戏仍需真实视觉、动作、输入与音频同步验收。';
    if (body.stream === false && reviewText.includes('"lightmao-game-contract-review-v1"')) {
      wire.kind = 'contract-review';
      const snapshot = JSON.parse(reviewText), sources = snapshot.availableSources;
      assert(currentPlan(), 'This review must follow actual Main phase submission');
      if (!reviewMutation && ['source-race', 'plan-race', 'reference-race'].includes(scenario)) {
        reviewMutation = true;
        transitions.push({ stage: 'review-boundary-before', goal: local.workflows.goal(owner, session.id),
          plan: currentPlan(), tasks: tasks(), dispatches: local.store.list('game-collaboration-remaining-dispatch', owner) });
        if (scenario === 'source-race') await writeFile(join(project.root, 'runtime/render.js'), render + '// changed in review\n');
        if (scenario === 'plan-race') local.store.put('agent-plan', owner, {
          ...currentPlan(), revision: currentPlan().revision + 1, objective: currentPlan().objective + ' New revision.',
        });
        if (scenario === 'reference-race') local.store.put('reference-media', owner, {
          ...reference, sha256: sha('changed source reference during review'),
        });
        transitions.push({ stage: 'review-boundary-after', plan: currentPlan(), reference: local.references.get(owner, reference.id) });
      }
      wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
        content: JSON.stringify({ decision: 'approve', summary: 'Unbilled protocol fixture; no semantic game acceptance.',
          contradictions: [], unknowns: [], sourceRefs: sources,
          understanding: sources.filter((s: any) => ['goal', 'vision'].includes(s.kind))
            .map((s: any) => ({ fact: 'The complete original goal and unobserved rules remain mandatory.',
              classification: s.kind === 'goal' ? 'constraint' : 'observed', critical: true, sourceRefs: [s] })),
        }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      wire.replySha256 = sha(wire.reply); res.writeHead(200, { 'content-type': 'application/json' }).end(wire.reply); return;
    }
    if (system.includes('你是 LightMao 的独立子 Agent')) {
      wire.kind = 'child'; assignedTask = nextTask(); assert(assignedTask?.contextPackage);
      assert.equal(assignedTask.role.id, 'gameplay'); assert(names.includes('submit_subagent_source'));
      if (childCall) {
        const d = local.store.list('tool-detail', owner).find((d: any) => d.toolCallId === childCall.id);
        assert(d && !d.isError, JSON.stringify(d));
        const archive = JSON.parse(local.store.get('tool-payload', d.id, owner).text);
        const received = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === childCall.id);
        assert(received, 'Actual Child wire must receive the original result');
        if (childCall.name === 'read_subagent_task_context') {
          const page = JSON.parse(text(archive.result.content));
          assert(text(received.content).includes(page.text), 'Exact original context page must survive transport');
          childReads.push({ call: childCall, detail: d, archive, received: text(received.content), page });
          childOffset = page.nextOffset;
          if (page.complete) { childField = childField === 'implementation-assignment' ? 'stage-at-assignment' : ''; childOffset = 0; }
        }
      }
      if (childField) outgoing = { name: 'read_subagent_task_context', args: {
        packageRef: assignedTask.contextPackage.ref, field: childField, offset: childOffset } };
      else {
        childTurn++;
        outgoing = childTurn === 1 ? { name: 'read_file', args: { path: 'docs/game-contract.json' } }
          : childTurn === 2 ? { name: 'write_file', args: { path: 'gameplay/rules.js', content: rules } }
          : { name: 'submit_subagent_source', args: { summary: 'Only the missing assigned rule module was created.',
            remaining: ['Main must integrate and test the real input, all original rules, visuals, continuous motion and audio synchronization.'] } };
        assert(childTurn <= 3, 'Successful source submission must yield without repeating');
      }
      childCall = outgoing = { ...outgoing, id: 'native-child-' + wires.length };
    } else if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) wire.kind = 'report';
    else {
      wire.kind = 'main'; ordinary++;
      if (ordinary === 1) {
        const g = local.workflows.goal(owner, session.id);
        initialSnapshot = await executor.file(project.root, false, 'fingerprint_project', {});
        assert.equal(g.runtime.sourceVersion, initialSnapshot.sha256);
        highScore = seedHighScore(g, run?.id || g.currentRunId);
        outgoing = { name: 'read_file', args: { path: 'runtime/render.js' } };
      } else if (ordinary === 2) {
        const g = local.workflows.goal(owner, session.id);
        const steps = [
          { id: 'render-original', action: 'read', text: '回读当前渲染交付',
            acceptance: '当前主工程原文件与交付一致', status: scenario === 'blocked-dependency' ? 'pending' : 'completed',
            target: { path: 'runtime/render.js' }, expectedEvidence: [{ kind: 'file', ref: 'runtime/render.js', sha256: sha(render) }] },
          { id: 'missing-rules', action: 'create', text: scenario === 'paraphrase' ? '补齐规则职责' : '创建尚未交付的玩法规则',
            acceptance: scenario === 'paraphrase' ? '由原文件证据核对当前责任' : '主工程取得实际规则文件，随后核验完整游戏',
            status: 'pending', target: { path: 'gameplay/rules.js' }, dependsOn: ['render-original'],
            expectedEvidence: [{ kind: 'file', ref: 'gameplay/rules.js' }] },
        ];
        outgoing = { name: 'update_plan', args: { objective: g.objective, contractHash: g.contractHash, steps } };
      } else if (scenario === 'missing' || scenario === 'paraphrase') {
        dependencyPlan ||= structuredClone(currentPlan());
        if (!nextTask() || ['queued', 'running'].includes(nextTask().status)) {
          await wait(() => nextTask()?.status === 'reported', 'Native implementation did not produce a private delivery');
          assert(names.includes('read_file')); outgoing = { name: 'read_file', args: { path: 'docs/game-contract.json', limit: 100 } };
        } else if (choice === 'record_subagent_disposition') outgoing = { name: choice, args: {
          taskId: nextTask().id, decision: 'integrate_requested', reason: 'Integrate exact source, retaining all original game acceptance work.' } };
        else if (choice === 'verify_subagent_result' || choice === 'apply_subagent_changes')
          outgoing = { name: choice, args: { taskId: nextTask().id } };
        else if (choice === 'update_plan') outgoing = { name: choice, args: {
          objective: goal.objective, contractHash: goal.contractHash, steps: [{ id: 'whole-game-validation',
            text: '按原目标继续全部规则、实际输入、连续动作和音画同步核验', acceptance: '所有未知项须取得原始证据', status: 'in_progress' }] } };
        else {
          assert.equal(nextTask().status, 'merged', 'Native Main must actually merge the original source before ending fixture');
        }
      } else {
        dependencyPlan ||= structuredClone(currentPlan());
        assert.equal(nextTask(), undefined, 'Changed or blocked authority must not start a new child');
        if (choice === 'update_plan') outgoing = { name: choice, args: {
          objective: goal.objective, contractHash: goal.contractHash, steps: [{ id: 'reconcile-original',
            text: '回读真实阻塞并重建当前来源约定', acceptance: '阻塞尚未解除，完整游戏目标保留', status: 'in_progress' }] } };
      }
      assert(ordinary <= 12, 'Unexpected repeating Main execution');
    }
    if (outgoing) {
      outgoing.id ||= 'native-main-' + wires.length;
      assert(names.includes(outgoing.name), JSON.stringify({ choice, names, outgoing }));
      calls.push({ ...outgoing, wireIndex: wires.length - 1, kind: wire.kind });
    }
    const delta = outgoing ? { role: 'assistant', tool_calls: [{ index: 0, id: outgoing.id, type: 'function',
      function: { name: outgoing.name, arguments: JSON.stringify(outgoing.args) } }] } : { role: 'assistant', content };
    const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) + '\n\n';
    wire.reply = frame(delta, null) + frame({}, outgoing ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
    wire.replySha256 = sha(wire.reply); res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
  } catch (e) { errors.push(e instanceof Error ? e.stack || e.message : String(e)); if (!res.headersSent) res.writeHead(500); res.end('{}'); }
});
function seedHighScore(g: any, runId: string) {
  const source = g.runtime.sourceVersion, at = new Date().toISOString(), pixels = encodePng({
    width: 1, height: 1, data: new Uint8Array([11, 40, 30, 255]) }), playId = randomUUID(),
    id = 'visual:game-visual-v3:' + sha(reference.sha256 + ':' + source + ':' + playId), jobId = randomUUID();
  const playtest = { id: playId, projectId: project.id, sessionId: session.id, runId, sourceSha256: source,
    status: 'passed', startedAt: at, endedAt: at, steps: 0, inputActions: 0, assertions: [],
    screenshotSha256: sha(pixels), finalCaptureSeconds: 0, captures: [] };
  const imageProvenance = [
    { id: 'reference-frame', sha256: reference.frames[0].sha256, bytes: reference.frames[0].bytes },
    { id: 'actual-final', sha256: sha(pixels), bytes: pixels.length },
  ].map(image => ({ id: image.id, seconds: 0, version: 'perception-image-transport-v1',
    original: { sha256: image.sha256, bytes: image.bytes, mime: 'image/png' },
    encoded: { sha256: image.sha256, bytes: image.bytes, mime: 'image/png' }, method: 'original', alpha: 'unchanged' }));
  const record = { id, jobId, projectId: project.id, referenceId: reference.id, playtestId: playId,
    sourceSha256: source, referenceSha256: reference.sha256, imageProvenance,
    coverage: imageProvenance.map(p => ({ id: p.id, seconds: p.seconds })), samplingVersion: 'game-visual-v3', createdAt: at };
  const score = { id: jobId, requestId: id, projectId: project.id, sessionId: session.id, runId,
    sourceVersion: source, referenceVersion: reference.sha256, purpose: 'score', model: 'unbilled-vision-fixture',
    status: 'completed', createdAt: at, updatedAt: at, outputSha256: sha('original high-score output'),
    inputSha256: sha('original high-score input'), visualScore: 95, rubricVersion: 'game-visual-v2',
    inputManifest: imageProvenance.map(p => ({ id: p.id, kind: 'image', sha256: p.encoded.sha256, bytes: p.encoded.bytes, seconds: p.seconds })),
    result: { summary: '95 is an explicit fixture, not actual game fidelity.', observations: [], unknowns: ['All gameplay remains unverified.'],
      scores: visualCriteria.map(c => ({ criterion: c.id, score: 95, evidenceIds: ['actual-final', 'reference-frame'],
        reason: 'Fixture-only sampled appearance; no playable milestone.' })) } };
  local.store.put('playtest', owner, playtest); local.store.put('visual-assessment', owner, record);
  local.store.put('visual-assessment-intent', owner, { ...record, sessionId: session.id });
  api.store.put('perception-job', owner, score);
  return { record, score, playtest, pixelsSha256: sha(pixels) };
}
try {
  // Source initialization helpers or exact shipped bundle with appended exports.
  if (runtime === 'dist') {
    const original = await readFile(join(workspace, 'dist/agent/server.js')),
      exports = '\nexport { IsolatedExecutor, ProjectService, CollaborationService, GameCollaborationOrchestrator, ToolContextArchive, createProjectTools };\n',
      bytes = Buffer.concat([original, Buffer.from(exports)]);
    facadePath = join(workspace, 'dist/agent/native-implementation-' + randomUUID() + '.mjs');
    await writeFile(facadePath, bytes, { flag: 'wx', mode: 0o600 });
    const retained = join(root, 'server-export-adapter.mjs'); await writeFile(retained, bytes, { flag: 'wx', mode: 0o600 });
    facadeReceipt = { originalSha256: sha(original), originalBytes: original.length, appendedExports: exports,
      copiedSha256: sha(bytes), copy: retained };
    modules = await import(pathToFileURL(facadePath).href);
  } else modules = Object.assign({}, await load('apps/agent/isolation.js'), await load('apps/agent/projects.js'),
    await load('apps/agent/collaboration.js'), await load('apps/agent/game-collaboration-orchestrator.js'),
    await load('apps/agent/tool-context.js'), await load('apps/agent/sandbox.js'));
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  api = await (await load('apps/api/server.js')).createApi({ dataDir: join(root, 'api'), demo: true,
    arkKey: 'unbilled-game-implementation-fixture', arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
  gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req: any, reply: any, payload: any) => {
    if (/^\/api\/(?:perception|generations|assets)(?:\/|$)/u.test(req.url))
      http.push({ method: req.method, url: req.url, status: reply.statusCode,
        body: typeof payload === 'string' ? payload : undefined });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await (await load('apps/agent/server.js')).createLocalAgent({
    dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id; token = login.token;
  const headers = { authorization: 'Bearer ' + token };
  // A new disposable fixture's initial plugin setup; no existing user settings.
  assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/collaboration', headers,
    payload: { installed: true, enabled: true } })).statusCode, 200);
  const invoke = async (url: string, payload?: object) => {
    const reply = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
    transitions.push({ stage: 'host-api', url, status: reply.statusCode, body: reply.body });
    assert.equal(reply.statusCode, 200, reply.body); return reply.json();
  };
  await invoke('/local/bootstrap');
  project = await invoke('/local/projects', { name: 'Unbilled missing responsibility boundary', engine: 'Web' });
  session = await invoke('/local/sessions', { projectId: project.id });
  const at = new Date().toISOString(), visionId = randomUUID(), pixels = encodePng({
    width: 1, height: 1, data: new Uint8Array([10, 20, 30, 255]) });
  reference = { id: randomUUID(), projectId: project.id, name: 'Declared isolated reference fixture',
    mime: 'video/mp4', bytes: 128, status: 'ready', sha256: sha('declared fixture source recording'), createdAt: at,
    frames: [{ id: 'frame', seconds: 0, bytes: pixels.length, sha256: sha(pixels) }], audios: [],
    analyses: [{ purpose: 'vision', jobId: visionId, status: 'completed' }] };
  local.store.put('reference-media', owner, reference);
  api.store.put('perception-job', owner, { id: visionId, projectId: project.id, requestId: 'isolated-vision',
    purpose: 'vision', model: 'unbilled-reference-fixture', status: 'completed', createdAt: at, updatedAt: at,
    inputSha256: sha('original vision input'), outputSha256: sha('original vision output'), sourceVersion: reference.sha256,
    inputManifest: [{ id: 'reference-frame', kind: 'image', bytes: pixels.length, sha256: sha(pixels), seconds: 0 }],
    result: { summary: 'Protocol-only partial source fixture.', observations: [
      { evidenceId: 'reference-frame', text: 'Only an isolated pixel fixture is provided.', confidence: 0.8 }],
      unknowns: ['No real game semantic judgement or audiovisual fidelity.'] } });
  goal = local.workflows.create(owner, session.id, project.id,
    '基于录屏完整复刻游戏；现有布局不代表玩法完成。保留规则、真实输入、主体身份、连续动作和音频同步验收。',
    'ark', { evidencePolicy: 'playtest', visualMinScore: 90 });
  parent = { id: randomUUID(), projectId: project.id, sessionId: session.id, goalId: goal.id,
    status: 'running', workMode: 'goal', mode: 'ark', startedAt: at, prompt: goal.objective, text: '',
    referenceIds: [reference.id] };
  local.store.put('run', owner, parent); goal = local.store.put('agent-goal', owner, { ...goal, currentRunId: parent.id });
  executor = new modules.IsolatedExecutor(join(root, 'agent'));
  assert((await executor.ready()).available);
  const projects = new modules.ProjectService(local.store, join(root, 'agent')),
    archive = new modules.ToolContextArchive(local.store);
  const contract = { version: 1, entry: 'index.html', references: [reference.id],
    observedFacts: [{ fact: 'Fixture partial delivery; no gameplay acceptance.', source: reference.id }],
    modules: { gameplay: { owner: 'gameplay', paths: ['gameplay/core.js', 'gameplay/rules.js'], api: ['createState', 'advance'] },
      rendering: { owner: 'framework', path: 'runtime/render.js', api: ['render'] },
      main: { owner: 'main', paths: ['index.html', 'main.js'] } } };
  for (const [path, content] of [['index.html', html], ['docs/game-contract.json', JSON.stringify(contract)]]) {
    const tool = modules.createProjectTools(project.root, ['write_file'], executor)[0],
      args = { path, content }, id = 'fixture-initial-' + path;
    const result = await tool.execute(id, args, new AbortController().signal);
    assert(!result.details.failed);
    archive.save({ ownerId: owner, projectId: project.id, sessionId: session.id, runId: parent.id },
      { id, name: 'write_file', arguments: args }, result, false, at);
  }
  initialService = new modules.CollaborationService({ store: local.store, dataDir: join(root, 'agent'),
    executor, projects, groundTruth: local.groundTruth,
    runChild: async (ctx: any) => {
      // Deliberately partial initial work. Native subsequent Child is unmodified.
      const path = ctx.task.role.id === 'gameplay' ? 'gameplay/core.js'
        : ctx.task.role.id === 'framework' ? 'runtime/render.js' : 'handoffs/assets/partial.json';
      await executor.file(ctx.project.root, true, 'write_file', { path,
        content: ctx.task.role.id === 'gameplay' ? core : ctx.task.role.id === 'framework' ? render : '{}' }, ctx.signal);
      return { turns: 1, summary: 'Declared partial fixture delivery; rules.js and all whole-game acceptance remain incomplete.' };
    } });
  initialResult = await new modules.GameCollaborationOrchestrator({ store: local.store, dataDir: join(root, 'agent'),
    executor, projects, collaboration: initialService,
    report: (name: string, data: any) => initialEvents.push({ name, data }) }).ensure({
    owner, token, project: project.id, session: session.id, parentRun: parent.id, goalId: goal.id,
    objective: goal.objective, referenceIds: [reference.id], mode: 'ark', engine: 'web', authorized: true });
  assert.equal(initialResult.status, 'started', initialResult.reason);
  for (const task of initialService.tasks(owner, session.id)) {
    await wait(() => initialService.get(owner, project.id, task.id).status === 'reported', 'Initial partial file delivery');
    if (scenario === 'user-cancel' && task.role.id === 'gameplay')
      await initialService.cancel(owner, project.id, task.id, { origin: 'user', code: 'USER_STOP',
        reason: 'Explicit user cancellation is never overridden by later phase facts.' });
    else {
      await initialService.verify(owner, project.id, parent.id, task.id);
      await initialService.merge(owner, project.id, parent.id, task.id, new AbortController().signal);
    }
  }
  beforeTasks = structuredClone(tasks()); assert(beforeTasks.every((t: any) => ['merged', 'cancelled'].includes(t.status)));
  await assert.rejects(readFile(join(project.root, 'gameplay/rules.js')), { code: 'ENOENT' });
  await initialService.close(); initialService = undefined;
  const finishedParent = local.store.put('run', owner, {
    ...parent, status: 'completed', endedAt: new Date().toISOString() });
  local.workflows.finishRun(owner, finishedParent);
  run = await invoke('/local/sessions/' + session.id + '/runs', {
    prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id, referenceIds: [reference.id] });
  await wait(() => local.store.get('run', run.id, owner)?.status !== 'running', 'Main native phase completion', 75000);
  run = local.store.get('run', run.id, owner); assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error);
  const dispatches = local.store.list('game-collaboration-remaining-dispatch', owner);
  if (scenario === 'missing' || scenario === 'paraphrase') {
    assert.equal(dispatches.length, 1); assert.equal(dispatches[0].status, 'started');
    const assignment = dispatches[0].evidence; assert.equal(assignment.protocol, 'game-implementation-work-v1');
    assert.deepEqual(assignment.targets.map((t: any) => [t.action, t.target.path, t.workClass]),
      [['create', 'gameplay/rules.js', 'implementation']]);
    assert.equal(nextTask().status, 'merged'); assert.equal(await readFile(join(project.root, 'gameplay/rules.js'), 'utf8'), rules);
    assert.equal(await readFile(join(project.root, 'gameplay/core.js'), 'utf8'), core);
    const reconstructed = (field: string) => childReads.filter(r => r.page.field === field).map(r => r.page.text).join('');
    const delivered = JSON.parse(reconstructed('implementation-assignment')), stage = JSON.parse(reconstructed('stage-at-assignment'));
    assert.equal(delivered.originalReceiptSha256, assignment.sha256);
    assert.deepEqual(delivered.targets, assignment.targets); assert.equal(stage.input.status, 'unknown');
    assert.equal(stage.coreLoop.status, 'unknown'); assert.equal(stage.wholeGameVerified, false);
    assert(http.some(e => e.method === 'GET' && e.url === '/api/perception/' + highScore.score.id && e.status === 200));
  } else {
    assert.equal(dispatches.length, 0, JSON.stringify(dispatches));
    assert.equal(wires.filter(w => w.kind === 'child').length, 0);
  }
  assert(http.every(e => e.method === 'GET'), 'This fixture may only read existing media/perception IDs');
  assert.equal(api.store.list('generation', owner).length, 0);
  assert.equal(local.workflows.goal(owner, session.id).status, 'active');
  assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
} catch (e) { failure = e instanceof Error ? e.stack : String(e); }
finally {
  const rows = local?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    apiRows = api?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  await initialService?.close(); await local?.app.close(); await executor?.close(); await api?.app.close();
  provider.closeAllConnections(); if (provider.listening) await new Promise<void>(done => provider.close(() => done()));
  if (facadePath) await unlink(facadePath);
  const sourceAtEnd = await identities(); if (JSON.stringify(sourceAtStart) !== JSON.stringify(sourceAtEnd))
    failure ||= 'Implementation bytes changed during native capture';
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({ protocol: 'game-implementation-native-v1', runtime, scenario, root, owner,
    project, session, goal, parent, run, reference, initialResult, beforeTasks, initialEvents, initialSnapshot,
    highScore, dependencyPlan, wires, gatewayWires: gatewayWires!, http, calls, childReads, transitions, rows, apiRows,
    sourceAtStart, sourceAtEnd, facadeReceipt, errors, failure, passed: !failure,
    fixtureAuthoredInitialDeliveries: true, fixtureAuthoredModelAndVision: true,
    actualMainAndChildSdk: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
    wholeGameAcceptance: false }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, runtime, scenario, passed: !failure, main: ordinary,
    children: wires.filter(w => w.kind === 'child').length, failure }));
}
if (failure) process.exitCode = 1;
