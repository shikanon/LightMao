// Independent read-only audit: builtins and closed SQLite, no production imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [indexPath, output, selected] = process.argv.slice(2); assert(indexPath && output);
const workspace = resolve(import.meta.dirname, '..'), sha = (v: string | Uint8Array) =>
  createHash('sha256').update(v).digest('hex'), hash = (v: unknown) => sha(JSON.stringify(v));
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' :
  v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, x]) => JSON.stringify(k) + ':' + canonical(x)).join(',') + '}' : JSON.stringify(v);
const indexBytes = await readFile(indexPath), index = JSON.parse(indexBytes.toString());
const allScenarios = ['missing', 'paraphrase', 'blocked-dependency', 'source-race', 'plan-race', 'reference-race', 'user-cancel'];
const scenarios = selected ? selected.split(',') : allScenarios;
assert(scenarios.length && new Set(scenarios).size === scenarios.length &&
  scenarios.every(s => allScenarios.includes(s)));
assert.equal(index.final.length, scenarios.length * 2);
let requests = 0, traceEvents = 0, checkpoints = 0, pages = 0, originals = 0;
const captures: any[] = [], seen = new Set<string>();
const readDatabase = async (path: string) => {
  const stat = await lstat(path); assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const queried = spawnSync('python3', ['-c',
    'import sqlite3,json,pathlib,sys\n' +
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)\n' +
    'db.row_factory=sqlite3.Row\n' +
    'print(json.dumps([dict(r) for r in db.execute("SELECT kind,id,owner,data FROM records ORDER BY kind,id")]))\n' +
    'db.close()', path], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(queried.status, 0, queried.stderr);
  return { rows: JSON.parse(queried.stdout), sha256: sha(await readFile(path)) };
};
for (const path of index.final) {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString()), key = e.runtime + ':' + e.scenario;
  assert.equal(e.protocol, 'game-implementation-native-v1'); assert.equal(e.passed, true);
  assert.equal(e.failure, undefined); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0);
  assert.equal(e.wholeGameAcceptance, false); assert.equal(e.actualMainAndChildSdk, true);
  assert.equal(e.fixtureAuthoredInitialDeliveries, true); assert.equal(e.fixtureAuthoredModelAndVision, true);
  assert(['source', 'dist'].includes(e.runtime) && scenarios.includes(e.scenario));
  assert(!seen.has(key)); seen.add(key); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const original of e.sourceAtStart) {
    const bytes = await readFile(join(workspace, original.path));
    assert.equal(bytes.length, original.bytes); assert.equal(sha(bytes), original.sha256); originals++;
  }
  if (e.runtime === 'dist') {
    const f = e.facadeReceipt, copy = await readFile(f.copy), original = await readFile(join(workspace, 'dist/agent/server.js'));
    assert.equal(copy.length, f.originalBytes + Buffer.byteLength(f.appendedExports));
    assert.equal(sha(original), f.originalSha256); assert.equal(sha(copy), f.copiedSha256);
    assert.deepEqual(copy.subarray(0, f.originalBytes), original);
    assert.equal(copy.subarray(f.originalBytes).toString(), f.appendedExports);
  } else assert.equal(e.facadeReceipt, undefined);
  const db = await readDatabase(join(e.root, 'agent/local.sqlite')),
    cloud = await readDatabase(join(e.root, 'api/server.sqlite'));
  assert.deepEqual(db.rows, e.rows.filter((r: any) => !(r.kind === 'runtime-lease' && r.id === 'agent')));
  assert.deepEqual(cloud.rows, e.apiRows);
  const rows = (kind: string) => db.rows.filter((r: any) => r.kind === kind).map((r: any) => JSON.parse(r.data));
  const record = (kind: string, id: string) => {
    const found = rows(kind).filter((r: any) => r.id === id); assert.equal(found.length, 1, key + ':' + kind + ':' + id);
    return found[0];
  };
  const payload = (event: any) => {
    const raw = record('trace-payload', event.payloadRef);
    assert.equal(sha(raw.text), raw.sha256); assert.equal(raw.sha256, event.payloadSha256); return JSON.parse(raw.text);
  };
  const events = rows('trace-event');
  let count = 0;
  for (const head of rows('trace-head')) {
    let previous = ''; const chain = events.filter((ev: any) => ev.traceId === head.id).sort((a: any, b: any) => a.sequence - b.sequence);
    for (const [i, event] of chain.entries()) {
      const { hash: eventHash, ...body } = event;
      assert.equal(hash(body), eventHash); assert.equal(event.sequence, i + 1);
      assert.equal(event.previousHash, previous); if (event.payloadRef) payload(event);
      previous = eventHash; count++;
    }
    assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
  }
  assert.equal(count, events.length); traceEvents += count;
  for (const cp of rows('goal-checkpoint')) {
    const { sha256, ...body } = cp; assert.equal(hash(body), sha256); checkpoints++;
  }
  for (const cp of rows('subagent-memory-checkpoint')) {
    const { id, sha256, ...body } = cp; assert.equal(sha(canonical(body)), sha256);
    assert.equal(id, sha256); checkpoints++;
  }
  for (const d of rows('tool-detail')) {
    const raw = record('tool-payload', d.id);
    assert.equal(d.id, sha(d.projectId + '\0' + d.runId + '\0' + d.toolCallId));
    assert.equal(sha(raw.text), d.sha256);
    const archive = JSON.parse(raw.text);
    assert(archive.arguments && archive.result); assert.equal(archive.isError, d.isError);
    const call = e.calls.find((c: any) => c.id === d.toolCallId);
    if (call) {
      assert.equal(call.name, d.name); assert.deepEqual(archive.arguments, call.args);
    } else assert(d.toolCallId.startsWith('fixture-initial-'), 'Only declared initial fixture archives bypass native model calls');
  }
  for (const call of e.calls) {
    const details = rows('tool-detail').filter((d: any) => d.toolCallId === call.id);
    assert.equal(details.length, 1);
    assert(events.filter((ev: any) => ev.kind === 'tool.finished' && ev.toolDetailRef === details[0].id).length === 1);
    const attempts = events.filter((ev: any) => ev.kind === 'model.attempt.finished').map(payload);
    assert(attempts.some((p: any) => p.content?.some((c: any) => c.type === 'toolCall' &&
      c.id === call.id && c.name === call.name && JSON.stringify(c.arguments) === JSON.stringify(call.args))));
  }
  for (const wire of e.wires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    assert.equal(sha(wire.reply), wire.replySha256); requests++;
  }
  for (const wire of e.gatewayWires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    // Real received API bodies are preserved separately from normalized wire.
    const body = JSON.parse(wire.body); assert(Array.isArray(body.messages));
  }
  const nativeFetches = events.filter((ev: any) => ev.kind === 'model.http_request').map(payload);
  const gateways = e.gatewayWires.filter((w: any) => JSON.parse(w.body).stream !== false);
  assert(gateways.length > 0);
  const transport = (body: any) => JSON.stringify([body.messages, body.tools, body.tool_choice,
    body.max_tokens, body.max_completion_tokens, body.parallel_tool_calls]);
  const upstreams = new Set<any>(e.wires.filter((w: any) => w.kind !== 'contract-review')),
    modelRequests = new Set<any>(events.filter((ev: any) => ev.kind === 'model.request').map(payload));
  for (const wire of gateways) {
    assert(nativeFetches.some((p: any) => p.requestBody?.sha256 === wire.sha256 &&
      p.requestBody.bytes === wire.bytes),
      key + ': native SDK transport digest must match an actually received gateway body');
    const actual = transport(JSON.parse(wire.body)), upstream = [...upstreams].find(w => transport(JSON.parse(w.body)) === actual),
      nativeRequest = [...modelRequests].find(p => transport(p) === actual);
    assert(upstream && nativeRequest, 'Every actual Main/Child request must link Trace, gateway and loopback provider');
    upstreams.delete(upstream); modelRequests.delete(nativeRequest);
  }
  assert.equal(upstreams.size, 0); assert.equal(modelRequests.size, 0);
  const goal = record('agent-goal', e.goal.id);
  assert.equal(goal.status, 'active'); assert.equal(goal.contractHash, e.goal.contractHash);
  assert.equal(rows('goal-completion-candidate').length, 0);
  assert.equal(cloud.rows.filter((r: any) => r.kind === 'generation').length, 0);
  assert(e.http.every((r: any) => r.method === 'GET'));
  const highGets = e.http.filter((r: any) => r.url === '/api/perception/' + e.highScore.score.id);
  assert(highGets.length); assert(highGets.every((r: any) => r.status === 200 && JSON.parse(r.body).visualScore === 95));
  const before = new Map(e.beforeTasks.map((t: any) => [t.id, t]));
  for (const task of before.values() as Iterable<any>) {
    const current = record('subagent-task', task.id); assert.deepEqual(current, task, 'Original settled delivery must remain unchanged');
    if (task.status === 'merged') {
      const cp = record('shared-checkpoint', task.checkpointId); assert.equal(cp.status, 'applied');
      for (const change of task.changes) assert(cp.files.some((f: any) => f.path === change.path && f.afterSha256 === change.after));
    }
  }
  const dispatches = rows('game-collaboration-remaining-dispatch'), children = rows('subagent-task').filter((t: any) => !before.has(t.id)),
    automatic = events.filter((ev: any) => ev.kind === 'host.auto_delegation' && ev.traceId === e.run.id).map(payload);
  const positive = ['missing', 'paraphrase'].includes(e.scenario);
  if (positive) {
    assert.equal(dispatches.length, 1); assert.equal(children.length, 1);
    const dispatch = dispatches[0], assignment = dispatch.evidence, child = children[0];
    assert.equal(dispatch.status, 'started'); assert.equal(child.status, 'merged');
    const { sha256, ...body } = assignment; assert.equal(hash(body), sha256);
    assert.equal(assignment.protocol, 'game-implementation-work-v1');
    assert.equal(assignment.goalContractHash, goal.contractHash);
    assert.equal(assignment.sourceSha256, e.initialSnapshot.sha256);
    assert.deepEqual(assignment.referenceSources, [{ id: e.reference.id, sha256: e.reference.sha256 }]);
    const cp = record('goal-checkpoint', assignment.checkpointId);
    assert.equal(cp.sha256, assignment.checkpointSha256); assert.equal(cp.runtime.sourceVersion, assignment.sourceSha256);
    assert.deepEqual(assignment.targets.map((t: any) => [t.action, t.target.path, t.workClass, t.filePresence, t.roleId]),
      [['create', 'gameplay/rules.js', 'implementation', 'missing', 'gameplay']]);
    const calibration = assignment.targets[0].dependencyCalibration, { sha256: csha, ...cbody } = calibration;
    assert.equal(hash(cbody), csha); assert.equal(calibration.allowed, true);
    assert.deepEqual(calibration.originals, [{ kind: 'file', ref: 'runtime/render.js' }]);
    assert.equal(calibration.dependencies[0].id, 'render-original');
    assert(automatic.some((p: any) => p.stage === 'implementation-dependency-calibration' &&
      p.observation.sha256 === calibration.sha256));
    assert(automatic.some((p: any) => p.stage === 'remaining-implementation-readiness' &&
      p.implementationDiagnostics.readyStepIds.includes('missing-rules')));
    // Independently recompute semantic identity. Wording, step IDs/revisions and
    // changing checkpoint clocks cannot create a new responsibility identity.
    const work = { protocol: 'game-implementation-responsibility-v1', goalContractHash: goal.contractHash,
      contractSha256: assignment.contractSha256, references: [...assignment.referenceSources].sort((a, b) => a.id.localeCompare(b.id)),
      targets: assignment.targets.map((t: any) => ({ roleId: t.roleId, action: t.action, path: t.target.path,
        symbol: t.target.symbol, contextPaths: t.target.contextPaths, assetPaths: t.target.assetPaths }))
        .sort((a: any, b: any) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
    assert.equal(hash(work), assignment.workKey);
    assert.equal(hash({ sourceSha256: assignment.sourceSha256, workKey: assignment.workKey }), assignment.deliveryKey);
    assert.equal(hash(e.initialSnapshot.files), assignment.sourceSha256);
    assert(!e.initialSnapshot.files.some((f: any) => f.path === 'gameplay/rules.js'));
    for (const file of e.initialSnapshot.files) {
      assert.equal(sha(await readFile(join(dispatch.baselineRoot, file.path))), file.sha256);
      assert.equal(sha(await readFile(join(e.project.root, file.path))), file.sha256);
    }
    const submission = record('subagent-source-submission', child.sourceSubmission.ref);
    assert.equal(submission.grantsAcceptance, false);
    const merge = record('shared-checkpoint', child.checkpointId); assert.equal(merge.status, 'applied');
    for (const file of merge.files) if (file.afterSha256)
      assert.equal(sha(await readFile(join(e.project.root, file.path))), file.afterSha256);
    const context = record('subagent-task-context-v1', child.contextPackage.ref), { id: _, sha256: ctxsha, ...ctxbody } = context;
    assert.equal(hash(ctxbody), ctxsha); assert.equal(context.id, ctxsha);
    for (const page of e.childReads) {
      const field = context.fields.find((f: any) => f.id === page.page.field);
      assert(field); assert.equal(sha(field.text), field.sha256);
      assert.equal(page.page.text, field.text.slice(page.page.offset, page.page.nextOffset));
      assert(page.received.includes(page.page.text)); pages++;
      const actual = e.wires.filter((w: any) => w.kind === 'child').map((w: any) => JSON.parse(w.body));
      assert(actual.some((b: any) => b.messages.some((m: any) => m.role === 'tool' &&
        m.tool_call_id === page.call.id && text(m.content).includes(page.page.text))));
    }
    const impl = JSON.parse(context.fields.find((f: any) => f.id === 'implementation-assignment').text),
      stage = JSON.parse(context.fields.find((f: any) => f.id === 'stage-at-assignment').text);
    assert.equal(impl.originalReceiptSha256, assignment.sha256); assert.deepEqual(impl.targets, assignment.targets);
    assert.equal(stage.input.status, 'unknown'); assert.equal(stage.coreLoop.status, 'unknown');
    assert.equal(stage.motion.continuousMotion, 'unknown'); assert.equal(stage.audio.synchronization, 'unknown');
    assert.equal(stage.wholeGameVerified, false);
    for (const name of ['record_subagent_disposition', 'verify_subagent_result', 'apply_subagent_changes'])
      assert(e.calls.some((call: any) => call.kind === 'main' && call.name === name));
  } else {
    assert.equal(dispatches.length, 0); assert.equal(children.length, 0);
    assert.equal(e.wires.filter((w: any) => w.kind === 'child').length, 0);
    const deferred = automatic.find((p: any) => p.stage === 'remaining-implementation-deferred');
    assert(deferred, key + ': refusal must be recorded on its actual Main trace');
    if (e.scenario === 'blocked-dependency') assert(deferred.implementationDiagnostics.reasons.some((r: string) =>
      r.includes('dependency-not-completed')));
    if (e.scenario === 'source-race') assert(['remaining_source_changed_before_claim',
      'implementation_dependencies_changed_before_claim'].includes(deferred.reason));
    if (e.scenario === 'plan-race' || e.scenario === 'reference-race')
      assert.equal(deferred.reason, 'implementation_dependencies_changed_before_claim');
    if (e.scenario === 'user-cancel') assert(before.size && [...before.values()].some((t: any) =>
      t.status === 'cancelled' && t.role.id === 'gameplay'));
    assert(!await readFile(join(e.project.root, 'gameplay/rules.js')).then(() => true).catch(() => false));
  }
  captures.push({ key, path, sha256: sha(bytes), databaseSha256: db.sha256, apiDatabaseSha256: cloud.sha256,
    requests: e.wires.length, childRequests: e.wires.filter((w: any) => w.kind === 'child').length,
    traceEvents: count, passed: true });
}
function text(v: any): string { return typeof v === 'string' ? v : Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : ''; }
for (const runtime of ['source', 'dist']) for (const scenario of scenarios) assert(seen.has(runtime + ':' + scenario));
const historical = await Promise.all((index.historical || []).map(async (path: string) => {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  return { path, sha256: sha(bytes), passedAtCapture: e.passed, failure: e.failure };
}));
const result = { protocol: 'game-implementation-native-audit-v1', indexSha256: sha(indexBytes),
  captures, historical, totals: { captures: captures.length, requests, traceEvents, checkpoints, pages, originals },
  fixtureAuthoredModelAndVision: true, fixtureAuthoredInitialDeliveries: true,
  verificationScope: { scenarios, runtimes: ['source', 'dist'],
    completeScenarioMatrix: scenarios.length === allScenarios.length },
  realProviderCalls: 0, evaluatedCaseWrites: 0, wholeGameAcceptance: false, passed: true };
await writeFile(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(await readFile(output)), ...result.totals, passed: true }));
