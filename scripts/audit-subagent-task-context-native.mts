// Independent builtins-only audit. Do not import production verifiers.
import assert from 'node:assert/strict';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
const [indexPath, output, scenarioSelection] = process.argv.slice(2);
assert(indexPath && output);
const workspace = resolve(import.meta.dirname, '..');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' :
  v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, x]) => JSON.stringify(key) + ':' + canonical(x)).join(',') + '}' : JSON.stringify(v);
const indexBytes = await readFile(indexPath), index = JSON.parse(indexBytes.toString());
const allScenarios = ['full', 'framework', 'child-observation', 'repeat', 'foreign', 'corrupt', 'baseline',
  'constraint-drift', 'reference-drift', 'contract-drift', 'original-corrupt', 'history-corrupt'];
const scenarios = scenarioSelection ? scenarioSelection.split(',') : allScenarios;
assert(scenarios.length && new Set(scenarios).size === scenarios.length &&
  scenarios.every(s => allScenarios.includes(s)), 'Explicit selective scope must contain known unique scenarios');
assert.equal(index.final.length, scenarios.length * 2);
const observed = new Set<string>(), captures: any[] = [];
let nativeRequests = 0, pages = 0, originals = 0, checkpoints = 0, traceEvents = 0, preparations = 0;
const conventionVersions = new Set<string>();
const contextCosts: any[] = [];
for (const path of index.final) {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'subagent-task-context-native-v1'); assert.equal(e.passed, true);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.wholeGameAcceptance, false); assert.equal(e.nativeChildSdk, true);
  const key = e.runtime + ':' + e.scenario;
  assert(!observed.has(key)); observed.add(key);
  // Read the closed native database independently. A verifier-produced JSON
  // copy cannot stand in for the actual committed host records.
  const dbPath = join(e.root, 'agent/local.sqlite'), stat = await lstat(dbPath);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  assert.equal((await readFile(dbPath + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const dbBytes = await readFile(dbPath);
  const query = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'db.row_factory=sqlite3.Row',
    'print(json.dumps([dict(r) for r in db.execute("SELECT kind,id,owner,data FROM records ORDER BY kind,id")]))',
    'db.close()',
  ].join('\n'), dbPath], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(query.status, 0, query.stderr);
  const committed = JSON.parse(query.stdout);
  const capturedHostLease = e.rows.filter((r: any) => r.kind === 'runtime-lease' && r.id === 'agent');
  assert.equal(capturedHostLease.length, 1);
  assert(!committed.some((r: any) => r.kind === 'runtime-lease' && r.id === 'agent'));
  // Normal app.close removes only the host's singleton runtime lease. All
  // domain/task/memory/trace/tool records must remain byte-identical.
  assert.deepEqual(committed, e.rows.filter((r: any) => !(r.kind === 'runtime-lease' && r.id === 'agent')),
    `${key}:capture must match closed SQLite records after host lease release`);
  const cloudPath = join(e.root, 'api/server.sqlite'), cloudStat = await lstat(cloudPath);
  assert(cloudStat.isFile() && !cloudStat.isSymbolicLink() && cloudStat.nlink === 1);
  assert.equal((await readFile(cloudPath + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const cloudBytes = await readFile(cloudPath);
  const cloudQuery = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'db.row_factory=sqlite3.Row',
    'print(json.dumps([dict(r) for r in db.execute("SELECT kind,id,owner,data FROM records ORDER BY kind,id")]))',
    'db.close()',
  ].join('\n'), cloudPath], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(cloudQuery.status, 0, cloudQuery.stderr);
  const cloud = JSON.parse(cloudQuery.stdout);
  const owner = e.rows.find((r: any) => r.kind === 'agent-goal' && r.id === e.goal.id)?.owner;
  assert(typeof owner === 'string' && owner);
  for (const kind of ['generation', 'perception-job'])
    assert.equal(cloud.filter((r: any) => r.owner === owner && r.kind === kind).length, 0);
  const rows = (kind: string) => e.rows.filter((r: any) => r.kind === kind).map((r: any) => ({
    owner: r.owner, value: JSON.parse(r.data),
  }));
  const record = (kind: string, id: string) => {
    const rows_ = rows(kind).filter((r: any) => r.value.id === id);
    assert.equal(rows_.length, 1, `${key}:${kind}:${id}`); return rows_[0].value;
  };
  assert.equal(hash(e.baseline.files), e.baseline.sha256);
  for (const original of e.baseline.files) {
    const expectedMainSha = e.scenario === 'contract-drift' && original.path === 'docs/game-contract.json'
      ? sha('{}') : original.sha256;
    assert.equal(sha(await readFile(join(e.project.root, original.path))), expectedMainSha);
    assert.equal(sha(await readFile(join(e.task.baselineRoot, original.path))), original.sha256);
    if (e.task.branchProjectId)
      assert.equal(sha(await readFile(join(e.root, 'agent/collaboration', owner, e.task.id, 'project', original.path))),
        original.sha256);
  }
  const events = rows('trace-event').map(r => r.value);
  const payload = (event: any) => {
    const p = record('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let authenticatedEvents = 0;
  for (const { value: head } of rows('trace-head')) {
    let previous = '';
    const chain = events.filter(ev => ev.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, event] of chain.entries()) {
      const { hash: eventHash, ...body } = event;
      assert.equal(eventHash, hash(body)); assert.equal(event.previousHash, previous);
      assert.equal(event.sequence, i + 1);
      if (event.payloadRef) payload(event);
      previous = eventHash; authenticatedEvents++;
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(authenticatedEvents, events.length); traceEvents += authenticatedEvents;
  // Collaboration emits these into durable RunEvent rows. TraceService does
  // not map every custom event type into its hash chain. Their authentication
  // here is the exact closed-SQLite/capture comparison above plus capture SHA.
  const integrityEvents = rows('event').map(r => r.value)
    .filter(ev => ev.type === 'subagent.task_context.verified');
  assert(integrityEvents.length >= e.wires.length);
  for (const event of integrityEvents) {
    assert.equal(event.runId, e.parent.id);
    assert.equal(event.id, `${event.runId}:${event.seq}`);
    assert.equal(event.data.packageRef, e.task.contextPackage.ref);
  }
  const integrity = integrityEvents.map(ev => ev.data);
  for (const metrics of integrity) {
    assert.equal(metrics.taskId, e.task.id); assert.equal(metrics.grantsAcceptance, false);
    assert(Number.isSafeInteger(metrics.verifiedBytes) && metrics.verifiedBytes > 0);
    assert(Number.isFinite(metrics.elapsedMs) && metrics.elapsedMs >= 0);
  }
  contextCosts.push({ runtime: e.runtime, scenario: e.scenario, integrityCalls: integrity.length,
    verifiedBytes: integrity.reduce((n, metrics) => n + metrics.verifiedBytes, 0),
    recordedIntegrityMs: integrity.reduce((n, metrics) => n + metrics.elapsedMs, 0) });
  for (const { value: detail } of rows('tool-detail')) {
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    const raw = record('tool-payload', detail.id).text;
    // The injected corruption must remain visible in the original capture.
    if (e.scenario === 'original-corrupt' && detail.id === e.originalsBefore.observationArchiveRef)
      assert.notEqual(sha(raw), detail.sha256);
    else assert.equal(sha(raw), detail.sha256);
  }
  for (const original of e.originals) {
    assert.equal(sha(await readFile(join(workspace, original.path))), original.sha256, original.path); originals++;
  }
  const goal = record('agent-goal', e.goal.id);
  assert.equal(goal.completion, undefined);
  if (e.scenario !== 'constraint-drift') assert.deepEqual(goal, e.goal);
  else assert.equal(goal.userConstraints.length, e.goal.userConstraints.length + 1);
  assert.deepEqual(record('subagent-task', e.old.id), e.originalsBefore.old);
  if (e.nativeUpstreamVerifyMerge) {
    assert.equal(e.old.status, 'merged'); assert(e.old.changes.length > 0);
    const delivery = record('subagent-integrated-delivery-v1', e.old.integratedDelivery.ref),
      { id, sha256, ...body } = delivery;
    assert.equal(hash(body), sha256); assert.equal(id, hash([delivery.protocol, owner, sha256]));
    assert.equal(delivery.taskId, e.old.id); assert.equal(delivery.attemptId, e.old.runtimeAttempt.id);
    assert.equal(delivery.contractSha256, e.task.sourceBinding.contractSha256);
    const point = record('shared-checkpoint', delivery.checkpointId);
    assert.equal(point.status, 'applied'); assert.equal(point.taskId, e.old.id);
    for (const [i, file] of delivery.files.entries()) {
      assert.equal(point.files[i].path, file.path); assert.equal(point.files[i].afterSha256, file.sha256);
      assert.equal(sha(await readFile(join(e.project.root, file.path))), file.sha256);
    }
    if (e.task.consumedDependencies) {
      const consumed = record('subagent-consumed-dependencies-v1', e.task.consumedDependencies.ref),
        { id, sha256, ...body } = consumed;
      assert.equal(hash(body), sha256); assert.equal(id, hash([consumed.protocol, owner, sha256]));
      assert.equal(consumed.baselineSha256, e.baseline.sha256);
      assert.deepEqual(consumed.deliveries, [delivery]);
    }
    if (e.runtime === 'dist') {
      const f = e.facadeReceipt, bytes = await readFile(f.copy);
      assert.equal(sha(bytes), f.copiedSha256);
      assert.equal(bytes.length, f.originalBytes + Buffer.byteLength(f.appendedExports));
      assert.equal(sha(bytes.subarray(0, f.originalBytes)), f.originalSha256);
      assert.deepEqual(bytes.subarray(0, f.originalBytes), await readFile(join(workspace, 'dist/agent/server.js')));
      assert.equal(bytes.subarray(f.originalBytes).toString(), f.appendedExports);
    }
  }
  for (const checkpoint of rows('subagent-memory-checkpoint')) {
    if (e.scenario === 'history-corrupt' && checkpoint.value.id === e.old.memory.checkpointId) continue;
    const c = checkpoint.value, { id, sha256, ...body } = c;
    assert.equal(sha(canonical(body)), sha256); assert.equal(id, sha256);
    const manifest = record('subagent-memory-transcript', c.transcript.ref);
    const chunks = manifest.chunks.map((id: string) => record('subagent-memory-chunk', id));
    const raw = Buffer.concat(chunks.map((c: any) => Buffer.from(c.base64, 'base64')));
    assert.equal(sha(raw), c.transcript.sha256); assert.equal(raw.length, c.transcript.bytes);
    checkpoints++;
  }
  const success = ['full', 'framework', 'child-observation', 'repeat', 'foreign'].includes(e.scenario);
  const stored = e.task.contextPackage && record('subagent-task-context-v1', e.task.contextPackage.ref);
  if (e.scenario === 'history-corrupt') {
    assert.equal(e.wires.length, 0); assert.equal(e.task.contextPackage, undefined);
    assert(!rows('subagent-task-context-v1').some(r => r.value.binding.taskId === e.task.id));
  } else {
    assert(stored); assert.equal(stored.binding.taskId, e.task.id);
    assert.equal(stored.binding.agentId, e.task.agentId);
    assert.equal(stored.binding.sourceSha256, e.baseline.sha256);
    const { id, sha256, ...body } = stored;
    if (e.scenario === 'corrupt') assert.notEqual(hash(body), sha256);
    else {
      assert.equal(hash(body), sha256); assert.equal(id, sha256);
      for (const field of stored.fields) assert.equal(sha(field.text), field.sha256);
    }
    assert.equal(stored.fields.find((f: any) => f.id === 'objective').text, e.goal.objective);
    assert.equal(stored.fields.find((f: any) => f.id === 'constraint:1').text, e.goal.userConstraints[1].text);
    assert(!JSON.stringify(stored).includes('UNRELATED_HISTORY_PRIVATE'));
    assert(!JSON.stringify(stored).includes('FOREIGN_HISTORY_PRIVATE'));
  }
  const prepared = events.filter(ev => ev.kind === 'subagent.task_context.prepared')
    .sort((a, b) => a.sequence - b.sequence);
  assert.equal(prepared.length, e.wires.length);
  for (const [i, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const body = JSON.parse(wire.body), policy = body.messages.find((m: any) => m.role === 'system').content;
    assert(policy.includes('GOAL_TERMINAL_NATIVE_CONSTRAINT'));
    assert(policy.includes('USER_TERMINAL_NATIVE_CONSTRAINT'));
    const names = body.tools.map((t: any) => t.function.name);
    assert(names.includes('read_subagent_task_context')); assert(names.includes('read_tool_result'));
    for (const name of ['get_perception_result', 'analyze_reference', 'generate_image', 'generate_video',
      'generate_audio', 'delegate_subagent', 'complete_goal']) assert(!names.includes(name));
    const marker = '<role_task_context data_only="true">', endMarker = '</role_task_context>';
    const start = policy.indexOf(marker), end = policy.indexOf(endMarker, start);
    assert(start >= 0 && end > start);
    const visible = JSON.parse(policy.slice(start + marker.length, end));
    const metrics = payload(prepared[i]);
    assert.equal(metrics.packageRef, stored.id); assert.equal(metrics.grantsAcceptance, false);
    assert.equal(metrics.estimate, 'utf8-byte-allowance; final wire guard remains');
    assert.equal(Buffer.byteLength('\n' + policy.slice(start, end + endMarker.length)), metrics.displayedBytes);
    assert(metrics.displayedBytes <= metrics.allocatedBytes);
    assert(metrics.allocatedBytes <= 18000 && metrics.fixedContextBytes > 0);
    assert.equal(visible.packageRef, stored.id); assert.equal(visible.sourceSha256, e.baseline.sha256);
    assert.equal(visible.grantsAcceptance, false); assert.equal(visible.grantsPermissions, false);
    const originalPackage = e.scenario === 'corrupt'
      ? e.faults.find((fault: any) => fault.scenario === 'corrupt').before : stored;
    for (const field of visible.displayedFields) {
      const original = originalPackage.fields.find((f: any) => f.id === field.field);
      assert(original); assert.equal(field.sha256, original.sha256);
      assert.equal(field.totalChars, original.text.length);
      if (field.complete) assert.equal(field.text, original.text);
      else {
        assert.equal(field.segments.length, 2);
        const [head, tail] = field.segments;
        assert.equal(field.omittedRange.offset, head.end); assert.equal(field.omittedRange.end, tail.offset);
        assert.equal(head.offset, 0); assert.equal(tail.end, original.text.length);
        for (const segment of field.segments)
          assert.equal(segment.text, original.text.slice(segment.offset, segment.end));
      }
    }
    preparations++;
    nativeRequests++;
  }
  for (const wire of e.gatewayWires) assert.equal(sha(wire.body), wire.sha256);
  assert.equal(e.gatewayWires.length, e.wires.length);
  for (const read of e.reads) {
    const raw = record('tool-payload', read.detail.id).text;
    assert.equal(sha(raw), read.detail.sha256); assert.deepEqual(JSON.parse(raw), read.archive);
    // Authenticate delivery against the captured native request itself, not
    // only the fixture's reconstructed received-text convenience field.
    const deliveries = e.wires.flatMap((wire: any) => JSON.parse(wire.body).messages)
      .filter((m: any) => m.role === 'tool' && m.tool_call_id === read.call.id);
    assert(deliveries.length > 0, `${key}:${read.call.id}:native tool delivery missing`);
    const deliveredText = (content: any) => typeof content === 'string' ? content :
      content.filter((part: any) => part.type === 'text').map((part: any) => part.text || '').join('\n');
    assert(deliveries.some((m: any) => deliveredText(m.content) === read.received));
    if (e.scenario === 'foreign') {
      assert.equal(read.archive.result.details.failed, true);
      assert.match(read.value, /不属于当前子任务/);
      assert.notEqual(read.call.args.packageRef, e.task.contextPackage.ref);
      const foreign = record('subagent-task-context-v1', read.call.args.packageRef);
      const { id, sha256, ...body } = foreign;
      assert.equal(hash(body), sha256); assert.equal(id, sha256);
      assert.notEqual(foreign.binding.taskId, e.task.id); continue;
    }
    const p = read.value, field = stored.fields.find((f: any) => f.id === p.field);
    const expected = field?.text ?? JSON.stringify(stored.fields.map(({ text, ...f }: any) =>
      ({ ...f, totalChars: text.length })));
    assert.equal(p.sha256, sha(expected)); assert.equal(p.packageRef, stored.id);
    assert.equal(p.offset, read.call.args.offset);
    assert.equal(p.text, expected.slice(p.offset, p.nextOffset));
    assert.equal(p.nextOffset, p.offset + p.text.length);
    assert.equal(p.complete, p.nextOffset === expected.length);
    assert.equal(p.totalChars, expected.length); assert.equal(read.detail.exactPage, true);
    const marker = '\n<original_task_context untrusted="true" data_only="true">\n';
    const summary = read.detail.summary, start = summary.indexOf(marker) + marker.length;
    assert(start >= marker.length); assert.equal(summary.slice(start, start + p.text.length), p.text);
    assert(read.received.includes(summary)); assert(summary.length <= 4800);
    pages++;
  }
  if (['full', 'framework', 'child-observation'].includes(e.scenario)) {
    assert.equal(e.task.status, 'reported'); assert(e.reads.length > 15);
    assert.equal(e.reconstructed.objective, e.goal.objective);
    assert.equal(e.reconstructed['constraint:1'], e.goal.userConstraints[1].text);
    const history = JSON.parse(e.reconstructed[`history:${e.old.id}`]);
    const { hostProgress: _, ...original } = e.originalsBefore.checkpoint.state;
    assert.deepEqual(history, original);
    const handoff = JSON.parse(e.reconstructed[`handoff:${e.old.id}`]);
    assert.deepEqual(handoff.failedMethods, original.attempts);
    assert.equal(handoff.originalCheckpointId, e.old.memory.checkpointId);
    assert.equal(handoff.grantsAcceptance, false);
    const transcript = JSON.parse(e.reconstructed[`transcript:${e.old.id}`]);
    assert.equal(transcript[0].content, 'ORIGINAL_OLD_TRANSCRIPT: inspect the attackHit clock.');
    const conventions = JSON.parse(e.reconstructed.conventions);
    assert.equal(conventions.definitions.timeUnit, 'seconds');
    assert.equal(conventions.definitions.events.attackHit.triggerCount, 'once-per-hit');
    assert(conventions.unknownDefinitions.includes('timeline'));
    conventionVersions.add(hash(conventions.definitions));
    const observations = JSON.parse(e.reconstructed.observations);
    assert.equal(observations.items.length, 1);
    const observation = JSON.parse(e.reconstructed[observations.items[0].field]);
    assert.equal(observation.result.unknowns.length, 1);
    const originalArchive = JSON.parse(e.originalsBefore.observationArchive.text);
    const job = JSON.parse(originalArchive.result.content[0].text);
    assert.deepEqual(observation.result, job.result);
    assert.equal(observation.frames[0].seconds, 3);
    assert.equal(observations.items[0].originalToolSha256, sha(e.originalsBefore.observationArchive.text));
    assert.equal(observations.items[0].originalSessionId, e.scenario === 'child-observation' ? e.old.id : e.session.id);
    assert.notEqual(e.task.agentId, e.old.agentId);
    assert.equal(e.task.baseSha256, e.task.branchSha256);
  } else if (e.scenario === 'repeat') {
    assert.equal(e.task.status, 'reported'); assert.match(e.task.summary, /连续3个无进展检查点/);
    const cp = record('subagent-memory-checkpoint', e.task.memory.checkpointId);
    assert.equal(cp.state.hostProgress.tracker.progressRevision, 1);
    assert.equal(cp.state.hostProgress.tracker.unchanged, 3);
    assert.equal(cp.state.hostProgress.tracker.readCoverage.length, 1);
    assert.equal(new Set(e.reads.map((r: any) => `${r.value.field}:${r.value.offset}:${r.value.sha256}`)).size, 1);
  } else if (!success) {
    assert(['stale', 'interrupted'].includes(e.task.status)); assert.equal(e.reads.length, 0);
    assert.equal(e.wires.length, e.scenario === 'history-corrupt' ? 0 : 1);
  }
  assert.deepEqual(e.http, []);
  captures.push({ path, sha256: sha(bytes), database: { path: dbPath, sha256: sha(dbBytes) },
    cloudDatabase: { path: cloudPath, sha256: sha(cloudBytes), generationRecords: 0, perceptionJobRecords: 0 },
    runtime: e.runtime, scenario: e.scenario,
    nativeRequests: e.wires.length, completePages: e.reads.filter((r: any) => !r.archive.result.details.failed).length,
    status: e.task.status });
}
for (const runtime of ['source', 'dist']) for (const scenario of scenarios)
  assert(observed.has(`${runtime}:${scenario}`));
assert.equal(conventionVersions.size, 1, 'Both native role contexts must receive the identical project convention');
// Earlier failures and successful captures of older code stay in the
// denominator. Hash their actual bytes; never relabel them as final passes or
// demand that their original source identities equal today's implementation.
const historical: any[] = [];
const allPaths = new Set(index.final);
for (const item of index.historical) {
  assert(typeof item.classification === 'string' && item.classification);
  assert(!allPaths.has(item.path)); allPaths.add(item.path);
  const stat = await lstat(item.path);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  const bytes = await readFile(item.path), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'subagent-task-context-native-v1');
  assert(['source', 'dist'].includes(e.runtime) && allScenarios.includes(e.scenario));
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.wholeGameAcceptance, false);
  assert.equal(e.passed, !e.failure);
  const sourceIdentities = [];
  for (const original of e.originals) {
    assert(/^[a-f0-9]{64}$/u.test(original.sha256));
    const currentSha256 = sha(await readFile(join(workspace, original.path)));
    sourceIdentities.push({ ...original, currentSha256, matchesCurrent: currentSha256 === original.sha256 });
  }
  historical.push({ path: item.path, sha256: sha(bytes), classification: item.classification,
    runtime: e.runtime, scenario: e.scenario, passedAtCapture: e.passed,
    failure: e.failure || null, sourceIdentities, usedForCurrentPass: false });
}
const attemptCounts = {
  final: { attempted: captures.length, passed: captures.length, failed: 0 },
  historical: { attempted: historical.length,
    passed: historical.filter(h => h.passedAtCapture).length,
    failed: historical.filter(h => !h.passedAtCapture).length },
  all: { attempted: captures.length + historical.length,
    passed: captures.length + historical.filter(h => h.passedAtCapture).length,
    failed: historical.filter(h => !h.passedAtCapture).length },
};
const priorAudits = [];
for (const item of index.priorAudits || []) {
  assert.equal(item.usedForFinalCostMetrics, false);
  const bytes = await readFile(item.path), previous = JSON.parse(bytes.toString());
  assert.equal(previous.protocol, 'subagent-task-context-native-audit-v1');
  assert.equal(previous.wholeGameAcceptance, false); assert.equal(previous.realProviderCalls, 0);
  priorAudits.push({ ...item, sha256: sha(bytes), passedAtAudit: previous.passed,
    originalCostObservation: previous.contextCostObservation });
}
const artifact = { protocol: 'subagent-task-context-native-audit-v1', passed: true,
  verificationScope: { requiredScenarios: scenarios, runtimes: ['source', 'dist'],
    completeScenarioMatrix: scenarios.length === allScenarios.length },
  input: { path: indexPath, sha256: sha(indexBytes) }, captures, historical, attemptCounts, priorAudits,
  contextCostObservation: { samples: contextCosts,
    integrityCalls: contextCosts.reduce((n, c) => n + c.integrityCalls, 0),
    verifiedBytes: contextCosts.reduce((n, c) => n + c.verifiedBytes, 0),
    recordedIntegrityMs: contextCosts.reduce((n, c) => n + c.recordedIntegrityMs, 0),
    interpretation: 'durable RunEvent host wall-clock observations authenticated by closed SQLite and capture SHA; no cache or performance improvement claimed' },
  totals: { originals, nativeRequests, completePages: pages, immutableCheckpoints: checkpoints,
    traceEvents, requestPreparations: preparations },
  limitations: ['explicit unbilled model and source fixtures', 'native original observation covers one still frame',
    'common conventions are project declarations, not verified event execution',
    'no paid-provider audiovisual reproduction or full-game acceptance', 'live update queue and dependency migration remain pending'],
  wholeGameAcceptance: false, realProviderCalls: 0 };
const content = JSON.stringify(artifact, null, 2) + '\n';
await writeFile(output, content, { mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(content), ...artifact.totals, passed: true }));
