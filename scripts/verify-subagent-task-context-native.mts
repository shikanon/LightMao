// Native host/SQLite/file-worker/Pi SDK and loopback transport. Source data and
// model replies are explicit unbilled fixtures; never game-fidelity evidence.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, writeFile, realpath, mkdir, cp, unlink } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { SubagentMemoryService, bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { captureNativeGatewayBodies } from '../tests/native-gateway-capture.ts';

const [runtime = 'source', scenario = 'full'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['full', 'framework', 'child-observation', 'repeat', 'foreign', 'corrupt', 'baseline', 'constraint-drift', 'reference-drift',
  'contract-drift', 'original-corrupt', 'history-corrupt'].includes(scenario));
const workspace = resolve(import.meta.dirname, '..'), sha = (v: string | Uint8Array) =>
  createHash('sha256').update(v).digest('hex');
const root = await realpath(await newVerificationRun('subagent-task-context'));
const fullRead = ['full', 'framework', 'child-observation'].includes(scenario);
const load = (path: string) => import(pathToFileURL(join(workspace, runtime === 'source'
  ? path.replace(/\.js$/, '.ts') : 'dist/' + path.replace(/^apps\//, ''))).href);
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text || '').join('\n') : '';
const wires: any[] = [], http: any[] = [], reads: any[] = [], errors: string[] = [], faults: any[] = [];
let api: any, local: any, gatewayWires: any[], owner: string, task: any, goal: any, parent: any,
  project: any, session: any, old: any, references: any[], baseline: any, failure: string | undefined,
  upstreamService: any, executor: any, facadePath: string | undefined, facadeReceipt: any;
let step = 0, nextField = 'directory', offset = 0, packageRef: string | undefined, call: any;
if (scenario === 'repeat') nextField = 'constraint:0';
let history: any, observation: any, constraints: any, originalsBefore: any;
let foreignRef: string | undefined;
const reconstructed: Record<string, string> = {}, originals: any[] = [];
const fields = () => [ 'directory', 'objective', 'constraint:0', 'constraint:1', 'conventions',
  `handoff:${old.id}`, `history:${old.id}`, `transcript:${old.id}`, 'observations', observation ];
const provider = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
    wires.push({ body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) });
    task = local.collaboration.tasks(owner, session.id).find((t: any) => t.id !== old.id && t.window === 1 &&
      t.role.kind === 'reviewer');
    assert(task?.contextPackage, 'Attempt must expose its immutable context before its first native request');
    const names = body.tools.map((t: any) => t.function.name);
    assert(names.includes('read_subagent_task_context')); assert(names.includes('read_tool_result'));
    for (const name of ['generate_image', 'generate_video', 'generate_audio', 'analyze_reference',
      'get_perception_result', 'delegate_subagent', 'complete_goal']) assert(!names.includes(name), name);
    const policy = text(body.messages.find((m: any) => m.role === 'system').content);
    assert(policy.includes('GOAL_TERMINAL_NATIVE_CONSTRAINT'));
    assert(policy.includes('USER_TERMINAL_NATIVE_CONSTRAINT'));
    const marker = '<role_task_context data_only="true">';
    const visible = JSON.parse(policy.split(marker)[1].split('</role_task_context>')[0]);
    assert.equal(visible.packageRef, task.contextPackage.ref);
    assert.equal(visible.grantsPermissions, false); assert.equal(visible.grantsAcceptance, false);
    const stored = local.store.get('subagent-task-context-v1', task.contextPackage.ref, owner);
    assert(stored); packageRef = stored.id;
    if (scenario === 'foreign' && step === 0 && !call) {
      const { id: _, sha256: __, ...body } = structuredClone(stored);
      body.binding.taskId = old.id; body.binding.agentId = old.agentId;
      foreignRef = sha(JSON.stringify(body));
      const foreign = { ...body, id: foreignRef, sha256: foreignRef };
      local.store.put('subagent-task-context-v1', owner, foreign);
      faults.push({ scenario, foreign });
    }
    assert.equal(stored.fields.find((f: any) => f.id === 'objective').text, goal.objective);
    assert(!JSON.stringify(stored).includes('UNRELATED_HISTORY_PRIVATE'));
    assert(!JSON.stringify(stored).includes('FOREIGN_HISTORY_PRIVATE'));
    if (step === 0 && !fullRead && !['repeat', 'history-corrupt'].includes(scenario)) {
      const before = structuredClone(stored);
      if (scenario === 'corrupt') {
        local.store.db.exec('DROP TRIGGER immutable_subagent_task_context_update');
        local.store.db.prepare("UPDATE records SET data=json_set(data,'$.fields[0].text','corrupted') WHERE kind=? AND id=?")
          .run('subagent-task-context-v1', stored.id);
      } else if (scenario === 'baseline') {
        const row = local.store.get('subagent-base', task.id, owner);
        local.store.put('subagent-base', owner, { ...row, snapshot: { ...row.snapshot, sha256: sha('drift') } });
      } else if (scenario === 'constraint-drift') {
        local.store.put('agent-goal', owner, { ...goal,
          userConstraints: [...goal.userConstraints, { text: 'Unexpected unversioned constraint', at: goal.createdAt }] });
      } else if (scenario === 'reference-drift') {
        local.store.put('reference-media', owner, { ...references[0], sha256: sha('reference drift') });
      } else if (scenario === 'contract-drift') {
        await writeFile(join(project.root, 'docs/game-contract.json'), '{}');
      } else if (scenario === 'original-corrupt') {
        const row = local.store.get('tool-payload', originalsBefore.observationArchiveRef, owner);
        local.store.put('tool-payload', owner, { ...row, text: row.text + ' ' });
      }
      faults.push({ scenario, before });
    }
    if (call) {
      const d = local.store.list('tool-detail', owner).find((r: any) => r.toolCallId === call.id);
      assert(d, 'actual host tool archive missing');
      const archive = JSON.parse(local.store.get('tool-payload', d.id, owner).text);
      const actual = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === call.id);
      assert(actual, 'native tool result not delivered');
      const resultText = text(archive.result.content);
      let value: any;
      try { value = JSON.parse(resultText); } catch { value = resultText; }
      reads.push({ call, detail: d, archive, received: text(actual.content), value });
      if (scenario === 'foreign') {
        assert.equal(archive.result.details.failed, true); assert.match(value, /不属于当前子任务/);
        assert.equal(reads.length, 1);
      } else if (fullRead || scenario === 'repeat') {
        assert.equal(archive.result.details.failed, undefined);
        assert.equal(value.field, nextField); assert.equal(value.offset, offset);
        const start = d.summary.indexOf('\n<original_task_context untrusted="true" data_only="true">\n');
        assert(start >= 0, 'complete page must survive real tool compaction');
        const bodyStart = start + '\n<original_task_context untrusted="true" data_only="true">\n'.length;
        assert.equal(d.summary.slice(bodyStart, bodyStart + value.text.length), value.text);
        const header = JSON.parse(d.summary.split('\n')[0]);
        assert.equal(header.nextOffset, value.nextOffset); assert.equal(header.complete, value.complete);
        assert.equal(d.exactPage, true); assert(text(actual.content).includes(d.summary));
        assert(value.text.length <= 3600); assert.equal(value.nextOffset, offset + value.text.length);
        if (fullRead) reconstructed[nextField] = (reconstructed[nextField] || '') + value.text;
        offset = value.nextOffset;
        if (scenario === 'repeat') offset = 0;
        else if (value.complete) {
          assert.equal(sha(reconstructed[nextField]), value.sha256);
          if (nextField === 'directory') {
            const directory = JSON.parse(reconstructed.directory);
            observation = directory.find((f: any) => f.id.startsWith('observation:')).id;
            history = directory.find((f: any) => f.id === `history:${old.id}`);
            assert(history); assert.equal(history.provenance.checkpointId, old.memory.checkpointId);
          }
          step++; nextField = fields()[step]; offset = 0;
        }
      } else assert.fail('A guarded fault unexpectedly dispatched a tool');
    }
    let outgoing: any;
    if ((fullRead || scenario === 'repeat') && nextField || scenario === 'foreign' && step === 0 && !call) {
      const args = { packageRef: scenario === 'foreign' ? foreignRef : packageRef,
        field: nextField, offset };
      outgoing = { id: 'context-native-' + wires.length, name: 'read_subagent_task_context', args };
    } else if (['corrupt', 'baseline', 'constraint-drift', 'reference-drift', 'contract-drift', 'original-corrupt'].includes(scenario)) {
      outgoing = { id: 'fault-native', name: 'read_subagent_task_context',
        args: { packageRef, field: 'objective', offset: 0 } };
    }
    call = outgoing;
    const delta = outgoing ? { role: 'assistant', tool_calls: [{ index: 0, id: outgoing.id, type: 'function',
      function: { name: outgoing.name, arguments: JSON.stringify(outgoing.args) } }] }
      : { role: 'assistant', content: 'Unbilled native context verification ended; no game acceptance.' };
    const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
      id: 'unbilled-context', choices: [{ index: 0, delta, finish_reason: finish }],
    }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame(delta, null) + frame({}, outgoing ? 'tool_calls' : 'stop') +
      'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100}}\n\ndata: [DONE]\n\n');
  } catch (e) { errors.push(e instanceof Error ? e.stack || e.message : String(e)); res.writeHead(500).end('Local fixture failed'); }
});
try {
  let modules: any;
  if (runtime === 'dist') {
    const original = await readFile(join(workspace, 'dist/agent/server.js')),
      appendedExports = '\nexport { IsolatedExecutor, ProjectService, CollaborationService };\n',
      bytes = Buffer.concat([original, Buffer.from(appendedExports)]);
    facadePath = join(workspace, 'dist/agent/native-task-context-' + randomUUID() + '.mjs');
    await writeFile(facadePath, bytes, { flag: 'wx', mode: 0o600 });
    const retained = join(root, 'server-export-adapter.mjs');
    await writeFile(retained, bytes, { flag: 'wx', mode: 0o600 });
    facadeReceipt = { originalSha256: sha(original), originalBytes: original.length, appendedExports,
      copiedSha256: sha(bytes), copy: retained };
    modules = await import(pathToFileURL(facadePath).href);
  } else modules = Object.assign({}, await load('apps/agent/isolation.js'),
    await load('apps/agent/projects.js'), await load('apps/agent/collaboration.js'));
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  api = await (await load('apps/api/server.js')).createApi({ dataDir: join(root, 'api'), demo: true,
    arkKey: 'explicit-unbilled-task-context',
    arkBase: 'http://127.0.0.1:' + (provider.address() as { port: number }).port });
  gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req: any, reply: any, payload: any) => {
    if (/^\/api\/(?:assets|perception|generations)(?:\/|$)/u.test(req.url))
      http.push({ method: req.method, url: req.url, status: reply.statusCode });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await (await load('apps/agent/server.js')).createLocalAgent({
    dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  await api.app.inject({ method: 'PATCH', url: '/api/plugins/collaboration', headers,
    payload: { installed: true, enabled: true } }); // New isolated fixture only.
  const invoke = async (url: string, payload?: any) => {
    const reply = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
    assert.equal(reply.statusCode, 200, reply.body); return reply.json();
  };
  await invoke('/local/bootstrap');
  project = await invoke('/local/projects', { name: 'Unbilled complete specification', engine: 'Web' });
  session = await invoke('/local/sessions', { projectId: project.id });
  const at = new Date().toISOString(), refId = randomUUID(), jobId = randomUUID();
  references = [{ id: refId, projectId: project.id, name: 'Fixture original frame', mime: 'video/mp4',
    bytes: 128, sha256: sha('original reference fixture'), status: 'ready', createdAt: at,
    width: 960, height: 540, hasVideo: true, hasAudio: true,
    frames: [{ id: 'original-frame', seconds: 3, sha256: sha('fixture pixel'), bytes: 4 }], audios: [],
    analyses: [{ purpose: 'vision', jobId, status: 'completed' }] }];
  references.forEach(ref => local.store.put('reference-media', owner, ref));
  goal = { id: randomUUID(), sessionId: session.id, projectId: project.id, provider: 'ark',
    objective: '完整目标与布局要求。' + '\\\"\n🙂<goal-data>'.repeat(2000) +
      '\nGOAL_TERMINAL_NATIVE_CONSTRAINT: do not replace continuous motion with screenshots.',
    userConstraints: [
      { text: '所有模块使用同一攻击事件和秒时间单位。', at, sourceMessageId: randomUUID() },
      { text: '完整增量约束。' + '\\\"\n🙂<constraint-data>'.repeat(600) +
          '\nUSER_TERMINAL_NATIVE_CONSTRAINT: preserve original entity identity and audio synchronization.',
        at, sourceMessageId: randomUUID() },
    ], contractHash: sha('actual fixture user goal'), contractVersion: 1, evidencePolicy: 'playtest',
    status: 'active', rounds: 0, maxRounds: 12, noProgressRounds: 0, revision: 1,
    evidence: [], createdAt: at, updatedAt: at, currentRunId: randomUUID() };
  parent = { id: goal.currentRunId, sessionId: session.id, projectId: project.id, goalId: goal.id,
    status: 'running', workMode: 'goal', mode: 'ark', prompt: goal.objective,
    referenceIds: [refId], text: '', startedAt: at };
  local.store.put('agent-goal', owner, goal); local.store.put('run', owner, parent);
  const contract = { version: 1, entry: 'index.html',
    observedFacts: [{ text: 'Fixture observation only', source: refId }],
    modules: { main: { owner: 'main', path: 'index.html' },
      logic: { owner: 'logic', path: 'logic.js', api: ['attackHit'] } },
    events: { attackHit: { producer: 'logic', consumers: ['renderer', 'audio'],
      payload: { entityId: 'string', timeSeconds: 'number' }, triggerCount: 'once-per-hit' } },
    timeUnit: 'seconds', coordinates: { basis: 'source frame', origin: 'top-left' },
    entities: { hero: 'stable-hero' }, assets: { slots: [] } };
  await mkdir(join(project.root, 'docs'), { recursive: true });
  const contractText = JSON.stringify(contract);
  await writeFile(join(project.root, 'docs/game-contract.json'), contractText);
  await writeFile(join(project.root, 'index.html'), '<!doctype html><title>Unbilled native fixture</title>');
  baseline = await snapshotEngineProject(project.root, false, false);
  const sourceBinding = { contractPath: 'docs/game-contract.json',
    contractSha256: sha(contractText), sourceSha256: baseline.sha256 };
  local.collaboration.setPlan(owner, session.id, project.id, {
    objective: 'Read only scoped immutable originals', milestones: ['Native data read; no game acceptance'],
    roles: [
      { id: 'logic', name: 'Actual fixture event producer', kind: 'implementer', writePaths: ['logic.js'] },
      { id: scenario === 'framework' ? 'framework' : 'gameplay',
        name: 'Scoped original evidence reader', kind: 'reviewer', writePaths: [] },
    ],
  });
  const memories = new SubagentMemoryService({ store: local.store, dataDir: join(root, 'agent') });
  const semantic = { facts: [{ id: 'decision', text: 'REPORTED_OLD_DECISION: use one attack event identity.' }],
    unknowns: [{ id: 'unknown', text: 'UNKNOWN_OLD_CANCEL_WINDOW: cancel timing was not observed.' }],
    attempts: [{ id: 'failed', hypothesis: 'FAILED_OLD_METHOD: trigger audio separately from attackHit.',
      outcome: 'reported_failure', refs: [{ kind: 'trace', id: 'original-failed-check' }] }],
    next: [{ action: 'Recheck the same event producer and consumer at the current source version.' }],
    externalTasks: [], assetHandoffs: [], notes: 'Conditions may have changed; independently revalidate.' };
  // The predecessor is actually executed, verified and CAS-merged. Its native
  // memory carries fixture decisions; a synthetic merged status is not proof.
  executor = new modules.IsolatedExecutor(join(root, 'agent'));
  assert((await executor.ready()).available);
  upstreamService = new modules.CollaborationService({
    store: local.store, dataDir: join(root, 'agent'), executor,
    projects: new modules.ProjectService(local.store, join(root, 'agent')),
    groundTruth: local.groundTruth,
    runChild: async (ctx: any) => {
      await executor.file(ctx.project.root, true, 'write_file',
        { path: 'logic.js', content: 'export const attackHit = () => ({entityId:"stable-hero",timeSeconds:3});\n' }, ctx.signal);
      await ctx.updateMemory(ctx.memoryContext().revision, semantic, ctx.signal);
      await ctx.saveTranscript([{ role: 'user',
        content: 'ORIGINAL_OLD_TRANSCRIPT: inspect the attackHit clock.', timestamp: Date.now() }], 1, 'turn_end');
      return { turns: 1, summary: 'Actual upstream fixture only; no game acceptance.' };
    },
  });
  const oldOrchestrationId = sha(randomUUID()), oldBaselineRoot =
    join(root, 'agent/collaboration-baselines', encodeURIComponent(owner), oldOrchestrationId, 'project');
  await mkdir(oldBaselineRoot, { recursive: true });
  await cp(project.root, oldBaselineRoot, { recursive: true });
  const oldInput = await upstreamService.delegate(owner, login.token, session.id, project.id, parent.id, 'ark',
    { roleId: 'logic', objective: 'Old fixture event method', acceptance: 'Original fixture only',
      writePaths: ['logic.js'] }, undefined,
    { orchestrationId: oldOrchestrationId, baselineRoot: oldBaselineRoot, sourceBinding });
  await upstreamService.wait(owner, project.id, oldInput.id, 25);
  await upstreamService.verify(owner, project.id, parent.id, oldInput.id);
  await upstreamService.merge(owner, project.id, parent.id, oldInput.id, new AbortController().signal);
  old = upstreamService.get(owner, project.id, oldInput.id);
  assert.equal(old.status, 'merged'); assert(old.integratedDelivery);
  const previous = { checkpoint: local.store.get('subagent-memory-checkpoint', old.memory.checkpointId, owner) };
  await upstreamService.close(); upstreamService = undefined;
  // Both assignments bind the same full contract. Capture the actual newly
  // integrated bytes for the downstream environment.
  baseline = await snapshotEngineProject(project.root, false, false);
  sourceBinding.sourceSha256 = baseline.sha256;
  local.store.put('subagent-task', owner, { ...old, id: randomUUID(), agentId: randomUUID(),
    role: { id: 'gameplay', name: 'Unrelated role name', kind: 'implementer', writePaths: ['unrelated.js'] },
    writePaths: ['unrelated.js'], summary: 'UNRELATED_HISTORY_PRIVATE', memory: undefined,
    runtimeAttempt: undefined, integratedDelivery: undefined, contextPackage: undefined });
  local.store.put('subagent-task', owner, { ...old, id: randomUUID(), agentId: randomUUID(),
    goalBinding: { goalId: randomUUID(), contractHash: sha('different-goal') }, summary: 'FOREIGN_HISTORY_PRIVATE',
    memory: undefined, runtimeAttempt: undefined, integratedDelivery: undefined, contextPackage: undefined });
  const originalSessionId = scenario === 'child-observation' ? old.id : session.id,
    originalProjectId = scenario === 'child-observation' ? old.id : project.id,
    originalRunId = scenario === 'child-observation' ? old.runtimeAttempt.id : parent.id;
  const job = { id: jobId, projectId: project.id, sessionId: originalSessionId, runId: originalRunId,
    requestId: randomUUID(), purpose: 'vision', model: 'unbilled-fixture', status: 'completed',
    createdAt: at, updatedAt: at, inputSha256: sha('fixture input'), sourceVersion: references[0].sha256,
    outputSha256: sha('original model fixture'), inputManifest: [{ id: 'reference-original-frame',
      kind: 'image', seconds: 3, sha256: references[0].frames[0].sha256, bytes: 4 }],
    result: { summary: 'Original observation fixture', observations: [
      { evidenceId: 'reference-original-frame', text: 'OBSERVED_ATTACK_FRAME: attack silhouette at 3 seconds.',
        confidence: 0.8 }],
      unknowns: ['UNKNOWN_ATTACK_CANCEL: still-frame evidence cannot determine continuous cancel timing.'] } };
  const archive = new ToolContextArchive(local.store), observationDetail = archive.save({
    ownerId: owner, projectId: originalProjectId, sessionId: originalSessionId, runId: originalRunId,
  }, { id: 'original-native-observation', name: 'get_perception_result', arguments: { jobId } },
  { content: [{ type: 'text', text: JSON.stringify(job) }], details: {} }, false, at);
  originalsBefore = { old: structuredClone(old), checkpoint: previous.checkpoint,
    observationArchiveRef: observationDetail.id,
    observationArchive: local.store.get('tool-payload', observationDetail.id, owner) };
  if (scenario === 'history-corrupt') {
    local.store.db.exec('DROP TRIGGER immutable_subagent_memory_update');
    local.store.db.prepare("UPDATE records SET data=json_set(data,'$.state.notes','corrupt original') WHERE kind=? AND id=?")
      .run('subagent-memory-checkpoint', old.memory.checkpointId);
    faults.push({ scenario });
  }
  const orchestrationId = sha('isolated frozen baseline'), baselineRoot =
    join(root, 'agent/collaboration-baselines', encodeURIComponent(owner), orchestrationId, 'project');
  await mkdir(baselineRoot, { recursive: true }); await cp(project.root, baselineRoot, { recursive: true });
  const delegated = await local.collaboration.delegate(owner, login.token, session.id, project.id, parent.id, 'ark',
    { roleId: scenario === 'framework' ? 'framework' : 'gameplay',
      objective: 'Read original task context.', acceptance: 'Scope and data integrity only.',
      writePaths: [], dependsOn: [old.id] }, undefined, { orchestrationId, baselineRoot, sourceBinding });
  // Observation only: long goals legitimately require many original pages.
  // This does not change worker turns, quotas, routing or any production cap.
  const observationDeadlineMs = 600000, deadline = Date.now() + observationDeadlineMs;
  while (Date.now() < deadline) {
    task = local.collaboration.get(owner, project.id, delegated.id);
    if (!['running', 'queued'].includes(task.status) || errors.length) break;
    await delay(10);
  }
  assert.deepEqual(errors, []);
  if (fullRead || ['repeat', 'foreign'].includes(scenario)) {
    assert.equal(task.status, 'reported', task.summary);
    if (fullRead) {
      assert.equal(nextField, undefined); assert.equal(reconstructed.objective, goal.objective);
      assert.equal(reconstructed['constraint:1'], goal.userConstraints[1].text);
      const handoff = JSON.parse(reconstructed[`handoff:${old.id}`]);
      assert.equal(handoff.failedMethods[0].outcome, 'reported_failure');
      assert.equal(handoff.unknowns[0].id, 'unknown');
      assert.equal(handoff.originalCheckpointId, old.memory.checkpointId);
      assert.equal(handoff.grantsAcceptance, false);
      const originals = JSON.parse(reconstructed[observation]);
      assert.equal(originals.result.unknowns[0], job.result.unknowns[0]);
      assert.equal(originals.frames[0].seconds, 3);
      assert.equal(JSON.parse(reconstructed.conventions).definitions.timeUnit, 'seconds');
      assert(reconstructed[`transcript:${old.id}`].includes('ORIGINAL_OLD_TRANSCRIPT'));
      assert(reads.length > 15);
    } else if (scenario === 'repeat') {
      assert.match(task.summary, /连续3个无进展检查点/);
      assert(reads.length >= 12 && reads.length <= 16);
      assert.equal(new Set(reads.map(r => r.value.sha256)).size, 1);
      const cp = local.store.get('subagent-memory-checkpoint', task.memory.checkpointId, owner);
      const tracker = cp.state.hostProgress.tracker;
      assert.equal(tracker.progressRevision, 1);
      assert.equal(tracker.unchanged, 3);
      assert.equal(tracker.readCoverage.length, 1);
    }
  } else {
    assert(['interrupted', 'stale'].includes(task.status), task.summary);
    assert.match(task.summary, /规格|约束|原片|归档|基线|合同|检查点|哈希|绑定/);
    assert.equal(wires.length, scenario === 'history-corrupt' ? 0 : 1);
  }
  if (!['constraint-drift'].includes(scenario)) assert.deepEqual(local.store.get('agent-goal', goal.id, owner), goal);
  assert.equal(local.store.get('agent-goal', goal.id, owner).completion, undefined);
  assert.deepEqual(local.store.get('subagent-task', old.id, owner), originalsBefore.old);
  if (scenario !== 'original-corrupt') assert.deepEqual(local.store.get('tool-payload', observationDetail.id, owner),
    originalsBefore.observationArchive);
  for (const kind of ['generation', 'perception-job']) assert.equal(api.store.list(kind, owner).length, 0);
  assert.deepEqual(http, []);
} catch (error) { failure = error instanceof Error ? error.stack : String(error); }
finally {
  await upstreamService?.close();
  const paths = ['scripts/verify-subagent-task-context-native.mts', 'apps/agent/subagent-task-context.ts',
    'apps/agent/subagent-task-context-tools.ts', 'apps/agent/collaboration.ts', 'apps/agent/server.ts',
    'apps/agent/tool-context.ts', 'apps/agent/collaboration-policy.ts', 'apps/agent/read-coverage.ts',
    'apps/agent/subagent-source-contract.ts', 'apps/agent/subagent-external-scope.ts',
    'apps/agent/subagent-delivery-scope.ts', 'apps/agent/subagent-dependency-delivery.ts',
    'packages/shared/collaboration.ts',
    ...(runtime === 'dist' ? ['dist/agent/server.js', 'dist/api/server.js'] : [])];
  for (const path of paths) originals.push({ path, sha256: sha(await readFile(join(workspace, path))) });
  const rows = local?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  const evidence = { protocol: 'subagent-task-context-native-v1', runtime, scenario, root,
    task, old, goal, parent, project, session, baseline, references, wires, gatewayWires: gatewayWires!,
    reads, reconstructed, faults, errors, http, rows, originals, originalsBefore, failure, passed: !failure,
    facadeReceipt, nativeUpstreamVerifyMerge: true, fixtureObservationDeadlineMs: 600000,
    realProviderCalls: 0, evaluatedCaseWrites: 0, wholeGameAcceptance: false,
    sourceDataFixtures: true, nativeChildSdk: true, unchangedProductionRoutingAndPermissions: true };
  const path = join(root, 'evidence.private.json'), content = JSON.stringify(evidence, null, 2) + '\n';
  await writeFile(path, content, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ path, sha256: sha(content), runtime, scenario, passed: !failure,
    failure: failure?.split('\n').slice(0, 6).join('\n') }));
  await local?.app.close(); await executor?.close(); await api?.app.close();
  if (facadePath) await unlink(facadePath);
  provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()));
}
if (failure) process.exitCode = 1;
