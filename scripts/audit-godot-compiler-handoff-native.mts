import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Original readonly SQLite/HTTP/source bytes only. No Store, production source
// selectors, migration, provider, native worker or evaluated-game writer.
const { values } = parseArgs({ options: {
  control: { type: 'string' }, evidence: { type: 'string' },
  boundaries: { type: 'string' }, output: { type: 'string' },
  'runtime-root': { type: 'string' }, 'runtime-sha256': { type: 'string' },
} });
assert(values.control && values.evidence && values.boundaries && values.output);
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
assert.equal(!!values['runtime-root'], !!values['runtime-sha256']);
const expectedRuntime = values['runtime-root']
  ? await authenticateReferenceRuntime(values['runtime-root'], values['runtime-sha256']) : undefined;
const digest = (v: any) => hash(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
const wireKey = (v: any) => JSON.stringify([v.messages, v.tools ?? [], v.tool_choice,
  v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls, v.stream]);
function diagnosticCounts(log: string) {
  const lines = log.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').replaceAll('\r', '').split('\n');
  let errors = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const offlineCA = line === 'ERROR: Condition "ret != noErr" is true. Returning: ""' &&
      /at: get_system_ca_certificates \(platform\/macos\/os_macos\.mm:\d+\)/u.test(lines[i + 1] ?? '');
    if (!offlineCA && /^(?:SCRIPT ERROR:|ERROR:)|\b(?:Parse Error|Failed to load script):/u.test(line)) errors++;
  }
  return errors;
}
function database(path: string, owner: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const r = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
      .get(kind, owner, id) as { data: string } | undefined;
    assert(r, kind + ':' + id); return JSON.parse(r.data);
  };
  return { rows, get, close: () => { db.exec('ROLLBACK'); db.close(); } };
}
function archive(get: (kind: string, id: string) => any, ref: string, owner: string) {
  const d = get('tool-detail', ref), p = get('tool-payload', ref);
  assert.equal(d.id, hash(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
  assert.equal(d.ownerId, owner); assert.equal(p.id, ref); assert.equal(hash(p.text), d.sha256);
  const original = JSON.parse(p.text);
  assert.equal(original.isError, d.isError);
  return { d, original };
}
async function nativeJob(get: (kind: string, id: string) => any, id: string,
  dataDir: string, owner: string, expectedSource?: string, originalFiles: Record<string, string> = {}) {
  const j = get('engine-job', id), input = get('engine-input', id), log = get('engine-log', id);
  const requestId = hash(`${j.projectId}\0${j.runId}\0${j.requestId}`);
  const request = get('engine-request', requestId);
  const args = { action: j.action, ...(j.script ? { script: j.script } : {}),
    frames: j.frames, timeoutSeconds: j.timeoutSeconds, requestId: j.requestId, visible: j.visible };
  assert.equal(digest(args), j.inputHash);
  assert.equal(request.jobId, id); assert.equal(request.inputHash, j.inputHash);
  assert.equal(digest(input.files), input.sha256); assert.equal(input.sha256, j.snapshot.sha256);
  if (expectedSource) assert.equal(input.sha256, expectedSource);
  assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
  assert.equal(input.files.length, j.snapshot.fileCount);
  assert.equal(input.totalBytes, j.snapshot.totalBytes);
  assert.equal(j.executableSha256, 'c7cccbf8fb143e34e02fd6521e09be2c2b974f0d5db080b19071c9c570718ccf');
  assert.equal(j.connectionRevision, 1);
  for (const [i, f] of input.files.entries()) {
    if (i) assert(input.files[i - 1].path < f.path);
    // EngineService deletes its scratch project after every completed job.
    // Check the unchanged original private/Main tree; a deliberately restored
    // fault fixture retains its exact original source string in the evidence.
    const bytes = originalFiles[f.path] === undefined
      ? await readFile(join(get('project', j.projectId).root, f.path))
      : Buffer.from(originalFiles[f.path]);
    assert.equal(hash(bytes), f.sha256); assert.equal(bytes.length, f.bytes);
  }
  assert.equal(j.phases.reduce((n: number, p: any) => n + p.errorCount, 0), diagnosticCounts(log.text));
  return { job: j, input, log };
}
async function compiler(get: (kind: string, id: string) => any, ref: string,
  owner: string, task: any, dataDir: string, expectedSource: string, originalFiles: Record<string, string> = {}) {
  const a = archive(get, ref, owner);
  assert.equal(a.d.name, 'run_godot'); assert.equal(a.d.projectId, task.id);
  assert.equal(a.d.sessionId, task.id); assert.equal(a.d.runId, task.runtimeAttempt.id);
  assert.equal(a.original.arguments.action, 'check_script');
  const output = JSON.parse(text(a.original.result.content));
  const n = await nativeJob(get, output.id, dataDir, owner, expectedSource, originalFiles);
  const j = n.job;
  assert.equal(j.requestId, a.d.runId + ':' + a.d.toolCallId);
  assert.equal(j.projectId, task.id); assert.equal(j.runId, task.runtimeAttempt.id);
  assert.equal(j.script, a.original.arguments.script);
  assert.deepEqual(j.phases.map((p: any) => p.name), ['check_script']);
  assert.deepEqual(j.artifacts, []); assert.equal(j.phases[0].code, 0);
  assert.equal(n.input.files.find((f: any) => f.path === task.sourceBinding.contractPath).sha256,
    task.sourceBinding.contractSha256);
  assert(!n.input.files.some((f: any) => f.path === 'project.godot'));
  const { inputHash: _, connectionRevision: __, ...publicJob } = j;
  const { source, logRef, ...publicOutput } = output;
  assert.equal(source, 'godot-engine'); assert.equal(logRef, j.id);
  assert.deepEqual(publicOutput, publicJob);
  const passed = j.status === 'completed';
  assert.equal(passed ? j.verification : j.code, passed ? 'process_only' : 'engine_failed');
  assert.equal(a.d.isError, !passed);
  assert.equal(passed ? j.phases[0].errorCount : j.phases[0].errorCount > 0, passed ? 0 : true);
  return { ...n, expected: {
    protocol: 'subagent-godot-source-check-v1', path: j.script, sourceSha256: n.input.sha256,
    status: passed ? 'passed' : 'faults', jobId: j.id, toolDetailRef: a.d.id,
    toolDetailSha256: a.d.sha256, logSha256: hash(n.log.text),
    scope: 'native-compiler-only', interfaceSemantics: 'unverified', grantsAcceptance: false,
  } };
}
const results: any[] = [];
for (const [path, control] of [[values.control, true], [values.evidence, false]] as const) {
  const bytes = await readFile(resolve(path)), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'unbilled-native-godot-compiler-handoff-v1');
  assert.equal(e.cleanupComplete, true); assert.equal(e.paidCalls, 0);
  assert.equal(e.originalCaseWrites, 0); assert.equal(e.productionBudgetsChanged, false);
  assert.equal(e.fullGoalComplete, false); assert.equal(e.passed, !control);
  let runtime: any;
  if (e.evaluatedRuntime?.mode === 'frozen-release') {
    runtime = await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256);
    assert.equal(e.evaluatedRuntime.fileCount, runtime.fileCount);
    assert.equal(e.exitAuthentication.sha256, runtime.sha256);
    assert.equal(e.exitAuthentication.root, runtime.root);
    assert.equal(e.runtimeManifestSha256, hash(await readFile(join(runtime.root, 'runtime-manifest.json'))));
  }
  if (!control && expectedRuntime) {
    assert(runtime, 'Current fixture must execute the selected frozen services');
    assert.equal(runtime.root, expectedRuntime.root);
    assert.equal(runtime.sha256, expectedRuntime.sha256);
  }
  const dbMeta = e.databases.find((v: any) => v.path.endsWith('/agent/local.sqlite'));
  const apiMeta = e.databases.find((v: any) => v.path.endsWith('/api/server.sqlite'));
  assert.equal(hash(await readFile(dbMeta.path)), dbMeta.sha256);
  assert.equal(hash(await readFile(apiMeta.path)), apiMeta.sha256);
  const db = database(dbMeta.path, e.owner);
  try {
    const { rows, get } = db, task = get('subagent-task', e.taskId);
    if (!control) for (const [kind, original] of Object.entries(e.records)) assert.deepEqual(rows(kind), original);
    const events = rows('trace-event'), linked = new Set<string>(), chains: any[] = [];
    const payload = (event: any) => {
      const p = get('trace-payload', event.payloadRef);
      assert.equal(hash(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return JSON.parse(p.text);
    };
    for (const head of rows('trace-head')) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash: h, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), h); previous = h;
        if (event.payloadRef) payload(event);
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          assert(!linked.has(event.toolDetailRef)); linked.add(event.toolDetailRef);
          const { d } = archive(get, event.toolDetailRef, e.owner);
          assert.equal(d.name, event.name);
          assert.equal(d.projectId, d.sessionId === task.id ? task.id : e.project.id);
          assert.equal(d.runId, d.sessionId === task.id ? task.runtimeAttempt.id : e.final.id);
        }
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
      chains.push({ id: head.id, events: chain.length, lastHash: previous });
    }
    assert.equal(events.length, chains.reduce((n, c) => n + c.events, 0));
    assert.deepEqual(linked, new Set(rows('tool-detail').map(d => d.id)));
    const upstream = new Set<any>(e.wires), gateway = new Set<any>(e.gatewayWires), requests: any[] = [];
    for (const event of events.filter(v => v.kind === 'model.request')) {
      const sent = events.filter(v => v.traceId === event.traceId && v.spanId === event.spanId && v.kind === 'model.http_request');
      assert.equal(sent.length, 1);
      const observation = payload(sent[0]);
      assert.equal(new URL(observation.endpoint.origin).hostname, '127.0.0.1');
      const g = [...gateway].find(w => w.sha256 === observation.requestBody.sha256);
      assert(g); gateway.delete(g); assert.equal(hash(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
      const declared = payload(event), actual = JSON.parse(g.body);
      assert.equal(wireKey(actual), wireKey(declared));
      const u = [...upstream].find(w => wireKey(JSON.parse(w.body)) === wireKey(actual));
      assert(u); upstream.delete(u); assert.equal(hash(u.body), u.sha256); assert.equal(Buffer.byteLength(u.body), u.bytes);
      requests.push({ event, actual, gatewaySha256: g.sha256, upstreamSha256: u.sha256 });
    }
    assert.equal(gateway.size, 0); assert.equal(upstream.size, 0);
    const checkedDetail = rows('tool-detail').find(d => d.toolCallId === 'child-native-check');
    assert(checkedDetail);
    const checked = await compiler(get, checkedDetail.id, e.owner, task, dirname(dbMeta.path), e.focusData.sourceSha256);
    assert.equal(checked.expected.status, 'passed'); assert.equal(hash(e.source.text), e.source.sha256);
    assert.equal(checked.input.files.find((f: any) => f.path === e.source.path).sha256, e.source.sha256);
    const focus = requests.filter(r => r.actual.tool_choice?.function?.name === 'submit_subagent_source');
    assert.equal(focus.length, 1);
    const focusedSystem = focus[0].actual.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
    const unchecked = '尚未进行该文件类型的静态源码检查：' + e.source.path;
    let receipt: any;
    if (control) {
      assert(focusedSystem.includes(unchecked));
      assert(e.errors.some((v: string) => v.includes('must not become false unchecked debt')));
      assert.equal(rows('subagent-source-submission').length, 0); assert.equal(rows('engine-job').length, 1);
    } else {
      assert.deepEqual(e.errors, []); assert(!focusedSystem.includes(unchecked));
      assert.deepEqual(e.focusData.nativeChecks, [checked.expected]);
      receipt = get('subagent-source-submission', task.sourceSubmission.ref);
      const { id, sha256, ...body } = receipt;
      assert.equal(digest(body), sha256); assert.equal(id, digest(['subagent-source-submission-v1', e.owner, sha256]));
      assert.equal(receipt.ownerId, e.owner); assert.equal(receipt.projectId, e.project.id);
      assert.equal(receipt.branchProjectId, task.id); assert.equal(receipt.sessionId, e.sessionId);
      assert.equal(receipt.taskId, task.id); assert.equal(receipt.baseSha256, task.baseSha256);
      assert.equal(receipt.contractSha256, task.sourceBinding.contractSha256);
      assert.deepEqual(receipt.goalBinding, task.goalBinding);
      assert.deepEqual(receipt.writePaths, task.writePaths);
      assert.deepEqual(receipt.files, checked.input.files.filter((f: any) => task.writePaths.includes(f.path)));
      assert.equal(receipt.sha256, task.sourceSubmission.sha256);
      assert.equal(receipt.sourceSha256, checked.input.sha256); assert.equal(receipt.sourceSha256, task.branchSha256);
      assert.equal(receipt.acceptanceSha256, hash(task.acceptance)); assert.equal(receipt.attemptId, task.runtimeAttempt.id);
      assert.deepEqual(receipt.nativeChecks, [checked.expected]); assert.equal(receipt.grantsAcceptance, false);
      assert(!receipt.remaining.includes(unchecked)); assert(receipt.requiredMainWork.some((v: string) => v.includes('API')));
      assert(receipt.requiredMainWork.some((v: string) => v.includes('完整音频')));
      assert.equal(task.status, 'merged'); assert.equal(e.final.status, 'completed');
      const originalManifestRead = requests.find(r => r.actual.messages.some((m: any) =>
        m.role === 'tool' && m.tool_call_id === 'main-manifest-original' &&
        text(m.content).includes('"nativeChecks"') && text(m.content).includes(checked.job.id)));
      assert(originalManifestRead, 'Main consumed the actual native compiler archive from its original manifest');
      for (const name of ['record_subagent_disposition', 'read_subagent_changes', 'verify_subagent_result', 'apply_subagent_changes'])
        assert(rows('tool-detail').some(d => d.runId === e.final.id && d.name === name && !d.isError));
      const pages = rows('tool-detail').filter(d => d.runId === e.final.id && d.toolCallId.startsWith('main-source-'))
        .map(d => archive(get, d.id, e.owner).original.arguments);
      assert.equal(pages.length, Math.ceil(e.source.text.length / 4000));
      assert.deepEqual(pages.map(p => p.offset), pages.map((_, i) => i * 4000));
      const sourceBytes = await readFile(join(e.project.root, e.source.path));
      assert.equal(hash(sourceBytes), e.source.sha256);
      for (const [path, original] of [['main.gd', e.source.main], ['main.tscn', e.source.scene], ['project.godot', e.source.config]]) {
        assert.equal(await readFile(join(e.project.root, path), 'utf8'), original);
        assert(rows('tool-detail').some(d => d.runId === e.final.id && d.name === 'write_file' &&
          archive(get, d.id, e.owner).original.arguments.path === path));
      }
      const runDetail = rows('tool-detail').find(d => d.toolCallId === 'main-native-run');
      const runOutput = JSON.parse(text(archive(get, runDetail.id, e.owner).original.result.content));
      const ran = await nativeJob(get, runOutput.id, dirname(dbMeta.path), e.owner);
      assert.equal(ran.job.status, 'completed'); assert.deepEqual(ran.job.phases.map((p: any) => p.name), ['import', 'run']);
      assert(ran.job.artifacts.some((a: any) => a.path === 'instantiated.txt'));
      const actualInput = await nativeJob(get, e.nativeInput.job.id, dirname(dbMeta.path), e.owner);
      assert.equal(actualInput.job.action, 'playtest'); assert.equal(actualInput.job.status, 'completed');
      assert.equal(actualInput.input.sha256, ran.input.sha256);
      const commands = rows('godot-playtest-input').filter(c => c.jobId === actualInput.job.id);
      assert.equal(commands.length, 2); assert.equal(commands[0].actionId, 'advance');
      assert.equal(commands[0].state, 'completed'); assert.equal(commands[1].quit, true);
      const observations = rows('godot-playtest-observation').filter(o => o.jobId === actualInput.job.id);
      assert.equal(observations.length, 2); assert.equal(observations[0].state.count, 0);
      assert.equal(observations[1].state.count, 1); assert.equal(observations[1].state.driver_inputs, 1);
      assert.equal(commands[0].observationId, observations[0].id);
      assert.equal(commands[1].observationId, observations[1].id);
      const artifact = actualInput.job.artifacts.find((a: any) => a.path === 'playtest-observations.json');
      const original = await readFile(join(dirname(dbMeta.path), 'engine-jobs', hash(e.owner), actualInput.job.id, 'artifacts', artifact.sha256));
      assert.equal(hash(original), artifact.sha256);
      const states = JSON.parse(original.toString());
      assert.equal(states[0].state.count, 0); assert.equal(states.at(-1).state.count, 1);
      assert.equal(e.nativeInput.initial.state.count, 0); assert.equal(e.nativeInput.after.state.count, 1);
      const originalGoal = rows('agent-goal').find(g => g.id === task.goalBinding.goalId);
      assert.equal(originalGoal.contractHash, task.goalBinding.contractHash); assert.notEqual(originalGoal.status, 'completed');
      assert.equal(rows('engine-job').length, 3);
    }
    results.push({ evidence: resolve(path), evidenceSha256: hash(bytes), databaseSha256: dbMeta.sha256,
      evaluatedRuntime: runtime ?? { mode: 'working-tree' }, runtimeManifestSha256: e.runtimeManifestSha256,
      hostAssertionHelpers: e.hostAssertionHelpers ?? 'working-tree',
      control, traceEvents: events.length, archives: linked.size, modelRequests: requests.length,
      receivedHttpBodies: requests.length * 2, chains, compiler: checked.expected,
      ...(receipt ? { sourceSubmissionSha256: receipt.sha256, actualNativeInput: true,
        nativeInputInitiator: 'host-test-driver-after-Main-run', fidelityAcceptance: 'unproved' } : {}) });
  } finally { db.close(); }
}
const boundaryBytes = await readFile(resolve(values.boundaries));
const b = JSON.parse(boundaryBytes.toString());
assert.equal(b.protocol, 'unbilled-native-godot-compiler-boundaries-v1');
assert.equal(hash(await readFile(b.database.path)), b.database.sha256);
const boundaryDb = database(b.database.path, b.owner);
try {
  for (const [kind, original] of Object.entries(b.records)) assert.deepEqual(boundaryDb.rows(kind), original);
  for (const d of boundaryDb.rows('tool-detail')) archive(boundaryDb.get, d.id, b.owner);
  const passed = await compiler(boundaryDb.get, b.goodDetail.id, b.owner, b.task, dirname(b.database.path), b.current.sha256);
  const failed = await compiler(boundaryDb.get, b.badDetail.id, b.owner, b.task, dirname(b.database.path), b.faulty.sha256,
    { 'gameplay/counter.gd': b.bad });
  assert.equal(passed.expected.status, 'passed'); assert.equal(failed.expected.status, 'faults');
  assert.equal(b.faultFocusPrevented, true);
  const written = boundaryDb.rows('tool-detail').find(d => d.toolCallId === 'fault-source-write_file');
  assert.equal(archive(boundaryDb.get, written.id, b.owner).original.arguments.content, b.bad);
  const handoffs = boundaryDb.rows('subagent-source-submission');
  assert.equal(handoffs.length, 2);
  assert(handoffs.some(r => !r.remaining.length && digest(r.nativeChecks[0]) === digest(passed.expected)));
  assert(handoffs.some(r => r.remaining.includes('Godot原生编译仍有错误：' + failed.expected.path) &&
    digest(r.nativeChecks[0]) === digest(failed.expected)));
  assert.deepEqual(b.rejections, ['foreign owner', 'foreign task', 'foreign attempt', 'foreign assigned path',
    'foreign contract', 'tool detail', 'tool payload', 'native job', 'private input hash', 'native request',
    'native input', 'native log', 'missing log', 'dependency source drift', 'assigned source drift', 'latest source drift']);
  results.push({ evidence: resolve(values.boundaries), evidenceSha256: hash(boundaryBytes),
    evaluatedRuntime: { mode: 'working-tree', scope: 'direct native helper boundary checks; not frozen API/Agent service execution' },
    databaseSha256: b.database.sha256, passed: passed.expected, code0CompilerFault: failed.expected,
    boundaryArchives: boundaryDb.rows('tool-detail').length,
    fixtureRejectionAssertions: b.rejections.length, rejectionEvidenceScope: 'native-test-assertions; mutated rows restored',
    grantsAcceptance: false });
} finally { boundaryDb.close(); }
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'readonly-native-godot-compiler-handoff-audit-v1', auditedAt: new Date().toISOString(),
  cases: results, paidCalls: 0, originalCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false,
  limitation: 'Protocol fixtures prove receipt and source integration behavior. Native input after Main is issued by the test host; no recording-specific gameplay, real-model autonomy or full audiovisual fidelity is accepted.',
}, null, 2) + '\n');
console.log(JSON.stringify({ audit: resolve(values.output), cases: results.length,
  traceEvents: results.reduce((n, r) => n + (r.traceEvents ?? 0), 0),
  receivedHttpBodies: results.reduce((n, r) => n + (r.receivedHttpBodies ?? 0), 0), fullGoalComplete: false }));
