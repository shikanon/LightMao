// Free isolated host + native Child SDK + loopback API transport + file-worker.
// Upstream code/events and replies are explicit fixtures, never benchmark work.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { realpath, readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { captureNativeGatewayBodies } from '../tests/native-gateway-capture.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';

const [runtime = 'source', scenario = 'valid'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['valid', 'missing-baseline', 'changed-main', 'rollback', 'foreign',
  'overlap', 'unsettled', 'cancelled', 'corrupt-receipt', 'live-change',
  'review', 'review-stale', 'review-corrupt', 'review-bare-status',
  'baseline-rehashed', 'pointer-swap', 'verify-change', 'merge-change',
  'transitive-valid', 'transitive-main-change', 'transitive-rollback', 'transitive-baseline',
  'transitive-review', 'transitive-review-unseen', 'transitive-overlap'].includes(scenario));
const transitive = scenario.startsWith('transitive-');
const reviewScenario = scenario.startsWith('review') || scenario.startsWith('transitive-review');
const executes = ['valid', 'review', 'baseline-rehashed', 'pointer-swap', 'verify-change', 'merge-change'];
const workspace = resolve(import.meta.dirname, '..');
const root = await realpath(await newVerificationRun('subagent-dependencies'));
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const load = (path: string) => import(pathToFileURL(join(workspace, runtime === 'source'
  ? path.replace(/\.js$/u, '.ts') : 'dist/' + path.replace(/^apps\//u, ''))).href);
const monitored = ['apps/agent/collaboration.ts', 'apps/agent/subagent-dependency-delivery.ts',
  'apps/agent/subagent-task-context.ts', 'packages/shared/collaboration.ts',
  'apps/agent/subagent-source-submission.ts', 'apps/agent/server.ts',
  'apps/agent/subagent-recovery.ts', 'apps/agent/isolation.ts',
  'dist/runtime/file-worker.cjs', 'dist/agent/isolation-broker.js',
  'scripts/verify-subagent-dependencies-native.mts', 'dist/agent/server.js', 'dist/api/server.js'];
const identities = async () => Promise.all(monitored.map(async path => {
  const bytes = await readFile(join(workspace, path)); return { path, bytes: bytes.length, sha256: sha(bytes) };
}));
const sourceAtStart = await identities();
const wires: any[] = [], calls: any[] = [], reads: any[] = [], transitions: any[] = [],
  events: any[] = [], faults: any[] = [], errors: string[] = [];
let local: any, api: any, executor: any, upstreamService: any, modules: any, gatewayWires: any[],
  facadePath: string | undefined, facadeReceipt: any, owner = '', project: any, session: any,
  goal: any, parent: any, upstream: any, originalDelivery: any, originalBaseline: any,
  failure: string | undefined, executedSlice: any, boundaryService: any, middle: any, middleDelivery: any;
const steps = new Map<string, { call?: any; field: string; offset: number; stage: number }>();
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text || '').join('\n') : '';
const gameplay = 'export const attack = () => ({type:"attackHit",entityId:"fixture-enemy",timeSeconds:0.125,damage:1});\n';
const consumers: Record<string, { path: string; source: string }> = {
  framework: { path: 'runtime/render.js',
    source: 'import {attack} from "../gameplay/rules.js";\nexport const renderHit = () => ({...attack(),framePhase:"hit"});\n' },
  audio: { path: 'audio/events.js',
    source: transitive
      ? 'import {renderHit} from "../runtime/render.js";\nexport const audioHit = () => ({...renderHit(),soundEvent:"fixture-hit"});\n'
      : 'import {attack} from "../gameplay/rules.js";\nexport const audioHit = () => ({...attack(),soundEvent:"fixture-hit"});\n' },
};
const tasks = () => local.collaboration.tasks(owner, session.id);
const childTasks = () => tasks().filter((t: any) => t.id !== upstream?.id);
const wait = async (predicate: () => boolean, label: string) => {
  const end = Date.now() + 120000;
  while (Date.now() < end && !errors.length) { if (predicate()) return; await delay(10); }
  throw Error(label + ': ' + JSON.stringify(errors));
};
const provider = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
    const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
    assert(system.includes('你是 LightMao 的独立子 Agent'), 'Only actual Child SDK calls are expected');
    const marker = '<role_task_context data_only="true">';
    const view = JSON.parse(system.split(marker)[1].split('</role_task_context>')[0]);
    const task = local.collaboration.get(owner, project.id, view.taskId);
    const state = steps.get(task.id) || { field: 'consumed-dependencies', offset: 0, stage: 0 };
    steps.set(task.id, state);
    const wire: any = { body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw), taskId: task.id,
      roleId: task.role.id, path: req.url };
    wires.push(wire);
    const names = body.tools.map((t: any) => t.function.name);
    for (const name of ['generate_audio', 'generate_image', 'generate_video', 'analyze_reference',
      'delegate_subagent', 'complete_goal']) assert(!names.includes(name), name);
    assert(task.consumedDependencies && task.upstreamDeliveries.length === 1);
    if (state.call) {
      const d = local.store.list('tool-detail', owner).find((d: any) => d.toolCallId === state.call.id);
      assert(d && !d.isError, JSON.stringify(d));
      const archive = JSON.parse(local.store.get('tool-payload', d.id, owner).text);
      const received = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === state.call.id);
      assert(received);
      const resultText = text(archive.result.content);
      assert(text(received.content).includes(d.summary), 'Original tool result must survive real transport');
      const item: any = { taskId: task.id, call: state.call, detail: d, archive, received: text(received.content) };
      if (state.call.name === 'read_subagent_task_context') {
        item.page = JSON.parse(resultText);
        assert(text(received.content).includes(item.page.text));
        state.offset = item.page.nextOffset;
        if (item.page.complete) { state.field = ''; state.offset = 0; }
      } else if (state.call.name === 'read_file') {
        const decoded = JSON.parse(resultText);
        const expected = transitive && task.role.id === 'audio' ? consumers.framework.source : gameplay;
        assert.equal(decoded, expected, 'Consumer must read exact actual upstream private bytes');
        assert.equal(archive.result.details.inspection.fileSha256, sha(expected));
        item.upstreamSource = decoded;
      }
      reads.push(item);
    }
    let outgoing: any;
    if (scenario === 'live-change' && state.stage === 1) {
      const before = await executor.file(project.root, false, 'fingerprint_project', {});
      await writeFile(join(project.root, 'gameplay/rules.js'), gameplay + '// changed live\n');
      faults.push({ kind: 'live-main-change', taskId: task.id, before });
      outgoing = { name: 'write_file', args: { path: consumers[task.role.id].path, content: consumers[task.role.id].source } };
    } else if (state.field) outgoing = { name: 'read_subagent_task_context', args: {
      packageRef: task.contextPackage.ref, field: state.field, offset: state.offset } };
    else {
      state.stage++;
      outgoing = state.stage === 1 ? { name: 'read_file',
        args: { path: transitive && task.role.id === 'audio' ? consumers.framework.path : 'gameplay/rules.js' } }
        : state.stage === 2 ? { name: 'write_file', args: consumers[task.role.id] &&
            { path: consumers[task.role.id].path, content: consumers[task.role.id].source } }
        : { name: 'submit_subagent_source', args: { summary: 'Consumes authenticated fixture attackHit from the private baseline.',
            remaining: ['Main must integrate and verify actual inputs, continuous visuals and complete synchronized audio.'] } };
      assert(state.stage <= 3, 'Native submission should yield without repeating');
    }
    outgoing.id = 'dependency-native-' + wires.length;
    assert(names.includes(outgoing.name), JSON.stringify({ names, outgoing }));
    calls.push({ ...outgoing, taskId: task.id, wireIndex: wires.length - 1 });
    state.call = outgoing;
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: outgoing.id, type: 'function',
      function: { name: outgoing.name, arguments: JSON.stringify(outgoing.args) } }] };
    const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) + '\n\n';
    wire.reply = frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n';
    wire.replySha256 = sha(wire.reply);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
  } catch (error) {
    errors.push(error instanceof Error ? error.stack || error.message : String(error));
    if (!res.headersSent) res.writeHead(500); res.end('{}');
  }
});
try {
  if (runtime === 'dist') {
    const original = await readFile(join(workspace, 'dist/agent/server.js')),
      appendedExports = '\nexport { IsolatedExecutor, ProjectService, CollaborationService, captureEngineSnapshot };\n',
      bytes = Buffer.concat([original, Buffer.from(appendedExports)]);
    facadePath = join(workspace, 'dist/agent/native-dependencies-' + randomUUID() + '.mjs');
    await writeFile(facadePath, bytes, { flag: 'wx', mode: 0o600 });
    const retained = join(root, 'server-export-adapter.mjs');
    await writeFile(retained, bytes, { flag: 'wx', mode: 0o600 });
    facadeReceipt = { originalSha256: sha(original), originalBytes: original.length, appendedExports,
      copiedSha256: sha(bytes), copy: retained };
    modules = await import(pathToFileURL(facadePath).href);
  } else modules = Object.assign({}, await load('apps/agent/isolation.js'),
    await load('apps/agent/projects.js'), await load('apps/agent/collaboration.js'),
    await load('apps/agent/engine-files.js'));
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  api = await (await load('apps/api/server.js')).createApi({
    dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-dependency-fixture',
    arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
  gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await (await load('apps/agent/server.js')).createLocalAgent({
    dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/collaboration', headers,
    payload: { installed: true, enabled: true } })).statusCode, 200);
  const invoke = async (url: string, payload?: object) => {
    const reply = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
    transitions.push({ url, status: reply.statusCode, body: reply.body });
    assert.equal(reply.statusCode, 200, reply.body); return reply.json();
  };
  await invoke('/local/bootstrap');
  project = await invoke('/local/projects', { name: 'Unbilled upstream consumer snapshot', engine: 'Web' });
  session = await invoke('/local/sessions', { projectId: project.id });
  const at = new Date().toISOString();
  goal = local.workflows.create(owner, session.id, project.id,
    '完整游戏仍待验证；隔离测试只核对玩法交付、渲染与音频消费者的实际版本。',
    'ark', { evidencePolicy: 'playtest' });
  parent = { id: randomUUID(), projectId: project.id, sessionId: session.id, goalId: goal.id,
    status: 'running', workMode: 'goal', mode: 'ark', prompt: goal.objective, text: '', startedAt: at,
    referenceIds: [] };
  local.store.put('run', owner, parent);
  goal = local.store.put('agent-goal', owner, { ...goal, currentRunId: parent.id });
  executor = new modules.IsolatedExecutor(join(root, 'agent')); assert((await executor.ready()).available);
  const projects = new modules.ProjectService(local.store, join(root, 'agent'));
  const contract = { version: 1, entry: 'index.html', timeUnit: 'seconds',
    events: { attackHit: { producer: 'gameplay', consumers: ['framework', 'audio'],
      triggerCount: 'once-per-hit', payload: { entityId: 'string', timeSeconds: 'number', damage: 'number' } } },
    modules: { rules: { owner: 'gameplay', path: 'gameplay/rules.js', api: ['attack'] },
      rendering: { owner: 'framework', path: 'runtime/render.js', api: ['renderHit'] },
      audio: { owner: 'audio', path: 'audio/events.js', api: ['audioHit'] },
      main: { owner: 'main', path: 'index.html' } } };
  await mkdir(join(project.root, 'docs'), { recursive: true });
  await writeFile(join(project.root, 'docs/game-contract.json'), JSON.stringify(contract));
  await writeFile(join(project.root, 'index.html'), '<!doctype html><title>Unbilled dependency fixture</title>');
  await writeFile(join(project.root, 'package.json'), '{"type":"module"}');
  if (reviewScenario) {
    await mkdir(join(project.root, 'gameplay'), { recursive: true });
    await writeFile(join(project.root, 'gameplay/rules.js'), gameplay);
  }
  local.collaboration.setPlan(owner, session.id, project.id, {
    objective: goal.objective, milestones: ['Actual dependency provenance; no game acceptance'],
    roles: [
      reviewScenario ? { id: 'gameplay', name: 'Fixture zero-file reviewer', kind: 'reviewer', writePaths: [] } :
        { id: 'gameplay', name: 'Fixture gameplay producer', kind: 'implementer', writePaths: ['gameplay/rules.js'] },
      ...Object.entries(consumers).map(([id, value]) => ({
        id, name: 'Fixture ' + id + ' consumer', kind: 'implementer', writePaths: [value.path],
        capabilities: ['project', 'game'],
        deliveryContract: sourceImplementationDeliveryContract([value.path], 'index.html') })),
    ],
  });
  const freeze = async () => {
    const orchestrationId = sha(randomUUID());
    const baselineRoot = join(root, 'agent/collaboration-baselines', encodeURIComponent(owner), orchestrationId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true });
    const snapshot = await modules.captureEngineSnapshot(executor, project.root, baselineRoot, 20000,
      new AbortController().signal, 'web');
    return { orchestrationId, baselineRoot, sourceBinding: { contractPath: 'docs/game-contract.json',
      contractSha256: sha(JSON.stringify(contract)), sourceSha256: snapshot.sha256 }, snapshot };
  };
  originalBaseline = await freeze();
  upstreamService = new modules.CollaborationService({ store: local.store, dataDir: join(root, 'agent'),
    executor, projects, groundTruth: local.groundTruth,
    report: (_run: string, _owner: string, type: string, data: any) => events.push({ type, data }),
    runChild: async (ctx: any) => {
      // Explicit free fixture producer, using the actual isolated file worker.
      if (!reviewScenario) await executor.file(ctx.project.root, true, 'write_file',
        { path: 'gameplay/rules.js', content: gameplay }, ctx.signal);
      return { turns: 1, summary: 'Fixture upstream module; all game acceptance remains unknown.' };
    } });
  upstream = await upstreamService.delegate(owner, login.token, session.id, project.id, parent.id, 'ark', {
    roleId: 'gameplay', objective: 'Produce fixture attackHit module', acceptance: 'Exact module only',
    writePaths: reviewScenario ? [] : ['gameplay/rules.js'],
  }, undefined, originalBaseline);
  await wait(() => upstreamService.get(owner, project.id, upstream.id).status === 'reported', 'Upstream fixture delivery');
  if (scenario !== 'unsettled') {
    await upstreamService.verify(owner, project.id, parent.id, upstream.id);
    if (!reviewScenario)
      await upstreamService.merge(owner, project.id, parent.id, upstream.id, new AbortController().signal);
  }
  upstream = upstreamService.get(owner, project.id, upstream.id);
  if (scenario !== 'unsettled') {
    assert.equal(upstream.status, reviewScenario ? 'verified' : 'merged');
    const pointer = reviewScenario ? upstream.verifiedPrerequisite : upstream.integratedDelivery;
    assert(pointer);
    originalDelivery = local.store.get(reviewScenario
      ? 'subagent-verified-prerequisite-v1' : 'subagent-integrated-delivery-v1', pointer.ref, owner);
    assert.equal(originalDelivery.interfaces.declarations.shared.timeUnit, 'seconds');
    if (!reviewScenario) assert.equal(originalDelivery.files[0].sha256, sha(gameplay));
    else {
      assert.deepEqual(originalDelivery.files, []);
      assert.equal(originalDelivery.filesApplied, false);
      assert.equal(originalDelivery.reviewedSnapshot.sha256, upstream.baseSha256);
    }
  }
  await upstreamService.close(); upstreamService = undefined;
  let prepared = scenario === 'missing-baseline' ? originalBaseline : await freeze();
  if (transitive) {
    const task = await local.collaboration.delegate(owner, login.token, session.id, project.id, parent.id, 'ark', {
      roleId: 'framework', objective: 'Native middle worker consumes the actual producer before integration',
      acceptance: sourceImplementationDeliveryContract([consumers.framework.path], 'index.html'),
      writePaths: [consumers.framework.path], dependsOn: [upstream.id],
    }, undefined, prepared);
    await wait(() => local.collaboration.get(owner, project.id, task.id).status === 'reported', 'Middle native report');
    await local.collaboration.verify(owner, project.id, parent.id, task.id);
    await local.collaboration.merge(owner, project.id, parent.id, task.id, new AbortController().signal);
    middle = local.collaboration.get(owner, project.id, task.id);
    assert.equal(middle.status, 'merged');
    middleDelivery = local.store.get('subagent-integrated-delivery-v1', middle.integratedDelivery.ref, owner);
    assert(middle.consumedDependencies);
    prepared = await freeze();
    if (scenario === 'transitive-rollback') {
      const original = local.store.get('shared-checkpoint', upstream.checkpointId, owner);
      local.store.put('shared-checkpoint', owner, { ...original, status: 'rolled_back' });
      faults.push({ kind: 'transitive-checkpoint-rollback', original });
    } else if (scenario === 'transitive-baseline') {
      const original = local.store.get('subagent-base', middle.id, owner), changed = structuredClone(original);
      changed.snapshot.files.push({ path: 'unrecorded-extra.js', sha256: sha('fake'), bytes: 4 });
      changed.snapshot.files.sort((a: any, b: any) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      changed.snapshot.totalBytes += 4; changed.snapshot.sha256 = sha(JSON.stringify(changed.snapshot.files));
      local.store.put('subagent-base', owner, changed);
      faults.push({ kind: 'transitive-rehashed-baseline', original, changed });
    } else if (scenario === 'transitive-review-unseen') {
      await writeFile(join(project.root, 'review-unseen.txt'), 'Not reviewed by original upstream.');
      faults.push({ kind: 'transitive-review-addition' });
    }
  }
  if (scenario === 'changed-main') await writeFile(join(project.root, 'gameplay/rules.js'), gameplay + '// Main changed\n');
  if (scenario === 'review-stale') {
    await writeFile(join(project.root, 'review-unseen.txt'), 'Not included in the original Main review.');
    faults.push({ kind: 'review-unseen-addition' });
  }
  if (scenario === 'review-corrupt') {
    local.store.db.exec('DROP TRIGGER immutable_subagent_verified_prerequisite_v1_update');
    local.store.db.prepare("UPDATE records SET data=json_set(data,'$.resultSha256',?) WHERE kind=? AND id=?")
      .run(sha('changed review'), 'subagent-verified-prerequisite-v1', upstream.verifiedPrerequisite.ref);
    faults.push({ kind: 'review-receipt-byte-injection', original: originalDelivery });
  }
  if (scenario === 'review-bare-status') {
    const original = local.store.get('subagent-task', upstream.id, owner);
    local.store.put('subagent-task', owner, { ...original, verifiedPrerequisite: undefined });
    faults.push({ kind: 'review-proof-pointer-removed', original });
  }
  if (scenario === 'rollback') {
    const point = local.store.get('shared-checkpoint', upstream.checkpointId, owner);
    local.store.put('shared-checkpoint', owner, { ...point, status: 'rolled_back' });
    faults.push({ kind: 'checkpoint-state-injection', original: point });
  }
  if (scenario === 'cancelled') await local.collaboration.cancel(owner, project.id, upstream.id, {
    origin: 'user', code: 'USER_STOP', reason: 'Explicit fixture user stop must veto dependency consumption.' });
  if (scenario === 'corrupt-receipt') {
    local.store.db.exec('DROP TRIGGER immutable_subagent_integrated_delivery_v1_update');
    local.store.db.prepare("UPDATE records SET data=json_set(data,'$.files[0].sha256',?) WHERE kind=? AND id=?")
      .run(sha('corrupt upstream'), 'subagent-integrated-delivery-v1', upstream.integratedDelivery.ref);
    faults.push({ kind: 'immutable-receipt-byte-injection', original: originalDelivery });
  }
  if (scenario === 'foreign') {
    const original = local.store.get('subagent-task', upstream.id, owner);
    local.store.put('subagent-task', owner, { ...original, sessionId: randomUUID() });
    faults.push({ kind: 'foreign-session-injection', original });
  }
  for (const roleId of scenario === 'valid' ? ['framework', 'audio'] :
    [transitive ? scenario === 'transitive-overlap' ? 'gameplay' : 'audio' : scenario === 'overlap' ? 'gameplay' : 'framework']) {
    const path = roleId === 'gameplay' ? 'gameplay/rules.js' : consumers[roleId].path;
    try {
      const delegated = await local.collaboration.delegate(owner, login.token, session.id, project.id, parent.id, 'ark', {
        roleId, objective: 'Read verified fixture dependency and consume its attackHit event.',
        acceptance: roleId === 'gameplay' ? 'Overlap must refuse' :
          sourceImplementationDeliveryContract([path], 'index.html'),
        writePaths: [path], dependsOn: [transitive ? middle.id : upstream.id],
      }, undefined, prepared);
      transitions.push({ stage: 'delegated', delegated });
    } catch (error) {
      transitions.push({ stage: 'delegation-refused', error: error instanceof Error ? error.message : String(error) });
      assert(![...executes, 'missing-baseline', 'changed-main', 'live-change', 'review-stale'].includes(scenario));
      if (transitive) assert(['transitive-rollback', 'transitive-baseline', 'transitive-overlap'].includes(scenario));
    }
  }
  if (transitive) {
    const downstream = () => childTasks().filter((t: any) => t.id !== middle.id);
    if (!['transitive-rollback', 'transitive-baseline', 'transitive-overlap'].includes(scenario))
      await wait(() => downstream().every((t: any) => !['queued', 'running'].includes(t.status)), 'Transitive consumer did not settle');
    const consumer = downstream()[0];
    if (['transitive-valid', 'transitive-review', 'transitive-main-change'].includes(scenario)) {
      assert.equal(consumer.status, 'reported', consumer.summary);
      assert(consumer.sourceSubmission && consumer.consumedDependencies);
      const consumed = local.store.get('subagent-consumed-dependencies-v1', consumer.consumedDependencies.ref, owner);
      assert.deepEqual(consumed.deliveries, [middleDelivery]);
      for (const task of [middle, consumer]) {
        const pages = reads.filter(r => r.taskId === task.id && r.page?.field === 'consumed-dependencies');
        assert(pages.at(-1)?.page.complete);
        assert.deepEqual(JSON.parse(pages.map(r => r.page.text).join('')),
          local.store.get('subagent-consumed-dependencies-v1', task.consumedDependencies.ref, owner));
      }
      const branch = join(root, 'agent/collaboration', owner, consumer.id, 'project');
      assert.equal(await readFile(join(branch, 'gameplay/rules.js'), 'utf8'), gameplay);
      const imported = await import(pathToFileURL(join(branch, consumers.audio.path)).href);
      executedSlice = { results: { audio: imported.audioHit() }, actualImportsFromPrivateBranches: true,
        producesRealAudio: false, rendersPixels: false, multilevel: true };
      assert.equal(executedSlice.results.audio.type, 'attackHit');
      assert.equal(executedSlice.results.audio.framePhase, 'hit');
      assert.equal(executedSlice.results.audio.timeSeconds, 0.125);
      if (scenario === 'transitive-main-change') {
        await writeFile(join(project.root, 'gameplay/rules.js'), gameplay + '// changed transitive producer\n');
        faults.push({ kind: 'transitive-main-source-change', taskId: consumer.id });
        const refusal = await local.collaboration.verify(owner, project.id, parent.id, consumer.id)
          .then(() => ({ refused: false }), (e: any) => ({ refused: true, code: e.code, statusCode: e.statusCode, message: e.message }));
        assert.equal(refusal.refused, true); assert.equal(refusal.code, 'SUBAGENT_DEPENDENCY_INVALID');
        assert(refusal.message.includes(upstream.id) && refusal.message.includes(middle.id) &&
          refusal.message.includes(consumer.id) && refusal.message.includes('gameplay/rules.js'));
        transitions.push({ stage: 'transitive-native-refused', taskId: consumer.id, action: 'verify', ...refusal });
        await assert.rejects(readFile(join(project.root, consumers.audio.path)), { code: 'ENOENT' });
      } else {
        await local.collaboration.verify(owner, project.id, parent.id, consumer.id);
        await local.collaboration.merge(owner, project.id, parent.id, consumer.id, new AbortController().signal);
        assert.equal(local.collaboration.get(owner, project.id, consumer.id).status, 'merged');
        const integrated = await import(pathToFileURL(join(project.root, consumers.audio.path)).href);
        assert.deepEqual(integrated.audioHit(), executedSlice.results.audio);
      }
    } else if (scenario === 'transitive-review-unseen') {
      assert.equal(consumer.status, 'interrupted'); assert.equal(consumer.consumedDependencies, undefined);
      assert.equal(wires.filter(w => w.taskId === consumer.id).length, 0);
    } else assert.equal(downstream().length, 0, 'Invalid inherited dependency must refuse before worker creation');
    assert.deepEqual(errors, []);
  }
  if ([...executes, 'missing-baseline', 'changed-main', 'live-change', 'review-stale'].includes(scenario))
    await wait(() => childTasks().every((t: any) => !['queued', 'running'].includes(t.status)), 'Consumers did not settle');
  assert.deepEqual(errors, []);
  if (transitive) {
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(local.workflows.goal(owner, session.id).status, 'active');
  } else if (executes.includes(scenario)) {
    assert.equal(childTasks().length, scenario === 'valid' ? 2 : 1);
    const results: Record<string, any> = {};
    for (const task of childTasks()) {
      assert.equal(task.status, 'reported', task.summary);
      assert(task.consumedDependencies && task.sourceSubmission);
      const pages = reads.filter(r => r.taskId === task.id && r.page?.field === 'consumed-dependencies');
      assert(pages.at(-1)?.page.complete);
      const consumed = JSON.parse(pages.map(r => r.page.text).join(''));
      assert.equal(consumed.deliveries.length, 1);
      assert.deepEqual(consumed.deliveries[0], originalDelivery);
      assert.equal(consumed.baselineSha256, task.baseSha256);
      assert(reads.some(r => r.taskId === task.id && r.upstreamSource === gameplay));
      const branch = projects.get(task.id, owner);
      const source = await readFile(join(branch.root, 'gameplay/rules.js'), 'utf8');
      assert.equal(source, gameplay);
      const imported = await import(pathToFileURL(join(branch.root, consumers[task.role.id].path)).href);
      results[task.role.id] = task.role.id === 'framework' ? imported.renderHit() : imported.audioHit();
      const base = local.store.get('subagent-base', task.id, owner).snapshot;
      assert.equal(base.files.find((f: any) => f.path === 'gameplay/rules.js').sha256, sha(gameplay));
    }
    const { framePhase, ...renderEvent } = results.framework;
    if (scenario === 'valid') {
      const { soundEvent, ...audioEvent } = results.audio;
      assert.deepEqual(renderEvent, audioEvent);
    }
    assert.equal(renderEvent.timeSeconds, 0.125); assert.equal(renderEvent.type, 'attackHit');
    executedSlice = { results, sameEvent: scenario === 'valid',
      actualImportsFromPrivateBranches: true, producesRealAudio: false };
    if (scenario === 'review') {
      const child = childTasks()[0];
      await local.collaboration.verify(owner, project.id, parent.id, child.id);
      await local.collaboration.merge(owner, project.id, parent.id, child.id, new AbortController().signal);
      assert.equal(local.collaboration.get(owner, project.id, child.id).status, 'merged');
    } else if (scenario !== 'valid') {
      const child = childTasks()[0];
      if (scenario === 'baseline-rehashed') {
        const original = local.store.get('subagent-base', child.id, owner), changed = structuredClone(original);
        changed.snapshot.files.push({ path: 'unrecorded-extra.js', sha256: sha('fake'), bytes: 4 });
        changed.snapshot.files.sort((a: any, b: any) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        changed.snapshot.totalBytes += 4;
        changed.snapshot.sha256 = sha(JSON.stringify(changed.snapshot.files));
        local.store.put('subagent-base', owner, changed);
        faults.push({ kind: 'rehashed-complete-baseline', original, changed });
      } else if (scenario === 'pointer-swap') {
        const original = local.store.get('subagent-task', child.id, owner);
        local.store.put('subagent-task', owner, { ...original,
          upstreamDeliveries: [{ ...original.upstreamDeliveries[0], sha256: sha('swapped pointer') }] });
        faults.push({ kind: 'dependency-pointer-swap', original });
      }
      let injected = false;
      const raceExecutor = new Proxy(executor, { get(target, key) {
        if (key !== 'file') return Reflect.get(target, key, target);
        return async (...args: any[]) => {
          const result = await target.file(...args);
          const hit = scenario === 'verify-change' && args[0] === project.root && args[2] === 'fingerprint_project' ||
            scenario === 'merge-change' && args[2] === 'read_file' && args[3]?.path === consumers.framework.path;
          if (hit && !injected) {
            injected = true;
            await writeFile(join(project.root, 'gameplay/rules.js'), gameplay + '// changed during native ' + scenario + '\n');
            faults.push({ kind: 'dependency-during-' + scenario, boundary: args.slice(0, 4) });
          }
          return result;
        };
      } });
      boundaryService = new modules.CollaborationService({ store: local.store,
        dataDir: join(root, 'agent'), executor: raceExecutor, projects, groundTruth: local.groundTruth,
        runChild: async () => { throw Error('No new child in boundary audit'); } });
      if (scenario === 'merge-change')
        await local.collaboration.verify(owner, project.id, parent.id, child.id);
      const action = scenario === 'merge-change'
        ? boundaryService.merge(owner, project.id, parent.id, child.id, new AbortController().signal)
        : boundaryService.verify(owner, project.id, parent.id, child.id);
      const result = await action.then(() => ({ refused: false, message: '' }),
        (e: any) => ({ refused: true, message: e.message }));
      assert(result.refused); assert.match(result.message, /基线|消费回执|依赖|上游/);
      if (['verify-change', 'merge-change'].includes(scenario)) assert(injected);
      transitions.push({ stage: 'native-boundary-refused', action: scenario === 'merge-change' ? 'merge' : 'verify',
        taskId: child.id, ...result });
      assert.notEqual(local.collaboration.get(owner, project.id, child.id).status, 'merged');
      await assert.rejects(readFile(join(project.root, consumers.framework.path)), { code: 'ENOENT' });
    }
  } else {
    assert(childTasks().every((t: any) => !t.sourceSubmission));
    if (scenario === 'live-change') {
      assert(wires.length > 0); assert.equal(faults.filter(f => f.kind === 'live-main-change').length, 1);
      const branch = projects.get(childTasks()[0].id, owner);
      await assert.rejects(readFile(join(branch.root, consumers.framework.path)), { code: 'ENOENT' });
    } else assert.equal(wires.length, 0, 'Unavailable dependency must refuse before a child model call');
    assert(transitions.some(t => t.stage === 'delegation-refused') ||
      childTasks().some((t: any) => ['cancelled', 'interrupted', 'stale'].includes(t.status)));
  }
  assert.equal(api.store.list('generation', owner).length, 0);
  assert.equal(local.workflows.goal(owner, session.id).status, 'active');
} catch (error) { failure = error instanceof Error ? error.stack || error.message : String(error); }
finally {
  await upstreamService?.close();
  await boundaryService?.close();
  const rows = local?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  await local?.app.close(); await executor?.close(); await api?.app.close();
  provider.closeAllConnections(); if (provider.listening) await new Promise<void>(done => provider.close(() => done()));
  if (facadePath) await unlink(facadePath);
  const sourceAtEnd = await identities();
  if (JSON.stringify(sourceAtEnd) !== JSON.stringify(sourceAtStart)) failure ||= 'Implementation changed during capture';
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({ protocol: 'subagent-dependencies-native-v1', runtime, scenario,
    root, owner, project, session, goal, parent, upstream, originalDelivery, originalBaseline, middle, middleDelivery,
    wires, gatewayWires: gatewayWires!, calls, reads, rows, transitions, events, faults, errors,
    sourceAtStart, sourceAtEnd, facadeReceipt, executedSlice, failure, passed: !failure,
    actualChildSdk: true, nativeMainVerifyMergeMethods: true, fixtureAuthoredUpstream: true,
    fixtureAuthoredReplies: true, realProviderCalls: 0, evaluatedCaseWrites: 0, wholeGameAcceptance: false }, null, 2) +
    '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, runtime, scenario, passed: !failure, requests: wires.length, failure }));
}
if (failure) process.exitCode = 1;
