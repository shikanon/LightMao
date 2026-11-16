// Independent builtins-only audit of closed SQLite, native wire and real files.
// No production verifiers are imported or called.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const [indexPath, output, selected] = process.argv.slice(2);
assert(indexPath && output);
const workspace = resolve(import.meta.dirname, '..');
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, v]) => JSON.stringify(key) + ':' + canonical(v)).join(',') + '}' : JSON.stringify(value);
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text || '').join('\n') : '';
const allScenarios = ['valid', 'missing-baseline', 'changed-main', 'rollback', 'foreign',
  'overlap', 'unsettled', 'cancelled', 'corrupt-receipt', 'live-change',
  'review', 'review-stale', 'review-corrupt', 'review-bare-status',
  'baseline-rehashed', 'pointer-swap', 'verify-change', 'merge-change',
  'transitive-valid', 'transitive-main-change', 'transitive-rollback', 'transitive-baseline',
  'transitive-review', 'transitive-review-unseen', 'transitive-overlap'];
const scenarios = selected ? selected.split(',') : allScenarios;
assert(new Set(scenarios).size === scenarios.length && scenarios.every(s => allScenarios.includes(s)));
const indexBytes = await readFile(indexPath), index = JSON.parse(indexBytes.toString());
assert.equal(index.final.length, scenarios.length * 2);
const readDatabase = async (path: string) => {
  const info = await lstat(path); assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const query = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'db.row_factory=sqlite3.Row',
    'print(json.dumps([dict(r) for r in db.execute("SELECT kind,id,owner,data FROM records ORDER BY kind,id")]))',
    'db.close()',
  ].join('\n'), path], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(query.status, 0, query.stderr);
  return { rows: JSON.parse(query.stdout), sha256: sha(await readFile(path)) };
};
const captures: any[] = [], seen = new Set<string>();
let requests = 0, pages = 0, traceEvents = 0, checkpoints = 0, receipts = 0, sourceIdentities = 0;
const binding = (owner: string, task: any) => hash({
  owner, id: task.id, projectId: task.projectId, sessionId: task.sessionId,
  role: task.role, objective: task.objective, acceptance: task.acceptance, writePaths: task.writePaths,
  dependsOn: task.dependsOn, goalBinding: task.goalBinding, sourceBinding: task.sourceBinding,
  baseSha256: task.baseSha256, upstreamDeliveries: task.upstreamDeliveries,
});
for (const path of index.final) {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString()), key = e.runtime + ':' + e.scenario;
  const transitive = e.scenario.startsWith('transitive-'),
    review = e.scenario.startsWith('review') || e.scenario.startsWith('transitive-review'),
    executed = ['valid', 'review', 'baseline-rehashed', 'pointer-swap', 'verify-change', 'merge-change'].includes(e.scenario),
    raced = ['verify-change', 'merge-change'].includes(e.scenario);
  assert.equal(e.protocol, 'subagent-dependencies-native-v1'); assert.equal(e.passed, true);
  assert.equal(e.failure, undefined); assert.deepEqual(e.errors, []);
  assert.equal(e.actualChildSdk, true); assert.equal(e.nativeMainVerifyMergeMethods, true);
  assert.equal(e.fixtureAuthoredUpstream, true); assert.equal(e.fixtureAuthoredReplies, true);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.wholeGameAcceptance, false);
  assert(scenarios.includes(e.scenario) && ['source', 'dist'].includes(e.runtime));
  assert(!seen.has(key)); seen.add(key);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const original of e.sourceAtStart) {
    const bytes = await readFile(join(workspace, original.path));
    assert.equal(bytes.length, original.bytes); assert.equal(sha(bytes), original.sha256); sourceIdentities++;
  }
  if (e.runtime === 'dist') {
    const f = e.facadeReceipt, bytes = await readFile(f.copy);
    assert.equal(bytes.length, f.originalBytes + Buffer.byteLength(f.appendedExports));
    assert.equal(sha(bytes), f.copiedSha256);
    assert.equal(sha(bytes.subarray(0, f.originalBytes)), f.originalSha256);
    assert.deepEqual(bytes.subarray(0, f.originalBytes), await readFile(join(workspace, 'dist/agent/server.js')));
    assert.equal(bytes.subarray(f.originalBytes).toString(), f.appendedExports);
  }
  const db = await readDatabase(join(e.root, 'agent/local.sqlite')),
    cloud = await readDatabase(join(e.root, 'api/server.sqlite'));
  assert.deepEqual(db.rows, e.rows.filter((r: any) => !(r.kind === 'runtime-lease' && r.id === 'agent')));
  assert.equal(cloud.rows.filter((r: any) => ['generation', 'perception-job'].includes(r.kind)).length, 0);
  const rows = (kind: string) => db.rows.filter((r: any) => r.kind === kind).map((r: any) => {
    assert.equal(r.owner, e.owner, key + ':' + kind + ':owner');
    return JSON.parse(r.data);
  });
  const record = (kind: string, id: string) => {
    const matched = rows(kind).filter((r: any) => r.id === id);
    assert.equal(matched.length, 1, key + ':' + kind + ':' + id);
    return matched[0];
  };
  const payload = (event: any) => {
    const p = record('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  const events = rows('trace-event');
  let observed = 0;
  for (const head of rows('trace-head')) {
    let previous = '';
    const chain = events.filter((ev: any) => ev.traceId === head.id).sort((a: any, b: any) => a.sequence - b.sequence);
    for (const [i, event] of chain.entries()) {
      const { hash: eventHash, ...body } = event;
      assert.equal(hash(body), eventHash); assert.equal(event.sequence, i + 1);
      assert.equal(event.previousHash, previous); if (event.payloadRef) payload(event);
      previous = eventHash; observed++;
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(observed, events.length); traceEvents += observed;
  const preparations = events.filter((ev: any) => ev.kind === 'subagent.task_context.prepared');
  assert.equal(preparations.length, e.wires.length);
  for (const event of preparations) {
    const metrics = payload(event);
    assert(metrics.displayedBytes > 0 && metrics.displayedBytes <= metrics.allocatedBytes);
    assert(metrics.allocatedBytes <= 18000 && metrics.fixedContextBytes > 0);
    assert.equal(metrics.estimate, 'utf8-byte-allowance; final wire guard remains');
    assert.equal(metrics.grantsAcceptance, false);
    assert(childrenPackageRef(event.traceId));
  }
  function childrenPackageRef(taskId: string) {
    const task = record('subagent-task', taskId);
    return task.contextPackage?.ref;
  }
  for (const cp of rows('subagent-memory-checkpoint')) {
    const { id, sha256, ...body } = cp;
    assert.equal(sha(canonical(body)), sha256); assert.equal(id, sha256); checkpoints++;
  }
  const authenticateReceipt = (receipt: any) => {
    const { id, sha256, ...body } = receipt;
    assert.equal(hash(body), sha256); assert.equal(id, hash([receipt.protocol, e.owner, sha256]));
    assert.equal(receipt.ownerId, e.owner); assert.equal(receipt.projectId, e.project.id);
    assert.equal(receipt.grantsAcceptance, false); receipts++;
  };
  const originalUpstream = e.scenario === 'foreign' ? e.faults.find((f: any) => f.kind === 'foreign-session-injection').original
    : e.upstream;
  if (e.scenario !== 'unsettled') {
    const delivery = e.originalDelivery;
    authenticateReceipt(delivery);
    assert.equal(delivery.taskId, originalUpstream.id); assert.equal(delivery.sessionId, e.session.id);
    assert.equal(delivery.taskBindingSha256, binding(e.owner, originalUpstream));
    assert.equal(delivery.verifier.runId, e.parent.id);
    assert.equal(delivery.interfaces.versionSha256, hash(delivery.interfaces.declarations));
    assert.equal(delivery.interfaces.status, 'contract-declarations-only');
    assert.equal(delivery.interfaces.declarations.shared.timeUnit, 'seconds');
    assert.equal(delivery.interfaces.declarations.shared.events.attackHit.triggerCount, 'once-per-hit');
    const stored = record(review ? 'subagent-verified-prerequisite-v1' : 'subagent-integrated-delivery-v1', delivery.id);
    if (['corrupt-receipt', 'review-corrupt'].includes(e.scenario)) assert.notEqual(hash(stored), hash(delivery));
    else assert.deepEqual(stored, delivery);
    if (review) {
      assert.equal(delivery.protocol, 'subagent-verified-prerequisite-v1');
      assert.equal(originalUpstream.status, 'verified'); assert.deepEqual(originalUpstream.changes, []);
      assert.equal(delivery.filesApplied, false); assert.deepEqual(delivery.files, []);
      assert.equal(delivery.baseSha256, originalUpstream.baseSha256);
      assert.equal(delivery.branchSha256, originalUpstream.branchSha256);
      assert.equal(delivery.reviewedSnapshot.sha256, originalUpstream.baseSha256);
      assert.equal(hash(delivery.reviewedSnapshot.files), delivery.reviewedSnapshot.sha256);
      assert.equal(delivery.resultSha256, hash({ summary: originalUpstream.summary,
        evidenceId: originalUpstream.evidenceId, memory: originalUpstream.memory, turns: originalUpstream.turns }));
      assert.equal(delivery.attemptId, originalUpstream.runtimeAttempt.id);
      const attempt = record('subagent-execution-attempt', delivery.attemptId);
      const { sha256, ...body } = attempt;
      assert.equal(hash(body), sha256); assert.equal(attempt.taskId, originalUpstream.id);
      assert.equal(attempt.sourceSha256, delivery.baseSha256);
      if (e.scenario === 'review-bare-status')
        assert.equal(record('subagent-task', originalUpstream.id).verifiedPrerequisite, undefined);
    } else {
      assert.equal(delivery.checkpointId, originalUpstream.checkpointId);
      const point = record('shared-checkpoint', delivery.checkpointId);
      assert.equal(point.status, ['rollback', 'transitive-rollback'].includes(e.scenario) ? 'rolled_back' : 'applied');
      assert.equal(point.taskId, delivery.taskId); assert.equal(point.ownerId, e.owner);
      for (const [i, file] of delivery.files.entries()) {
        assert.equal(point.files[i].afterSha256, file.sha256);
        assert.equal(point.files[i].path, file.path);
        assert.equal(point.files[i].beforeSha256, file.beforeSha256);
      }
    }
    for (const file of review ? delivery.reviewedSnapshot.files : delivery.files) {
      const branchPath = join(e.root, 'agent/collaboration', e.owner, delivery.taskId, 'project', file.path),
        bytes = await readFile(branchPath);
      assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
      if (!['changed-main', 'live-change', 'transitive-main-change'].includes(e.scenario) && !raced) {
        assert.equal(sha(await readFile(join(e.project.root, file.path))), file.sha256);
      } else assert.notEqual(sha(await readFile(join(e.project.root, file.path))), file.sha256);
    }
  }
  const children = rows('subagent-task').filter((task: any) => task.id !== e.upstream.id);
  for (const consumed of rows('subagent-consumed-dependencies-v1')) {
    authenticateReceipt(consumed);
    const currentTask = record('subagent-task', consumed.taskId);
    const task = e.scenario === 'pointer-swap' ? e.faults.find((f: any) => f.kind === 'dependency-pointer-swap').original :
      currentTask;
    assert.equal(consumed.taskBindingSha256, binding(e.owner, task));
    assert.equal(consumed.baselineSha256, task.baseSha256);
    assert.equal(consumed.verification, 'actual-private-snapshot');
    assert.equal(consumed.grantsPermissions, false);
    assert.deepEqual(task.consumedDependencies, { ref: consumed.id, sha256: consumed.sha256 });
    const expectedDelivery = transitive && task.id !== e.middle.id ? e.middleDelivery : e.originalDelivery;
    assert.deepEqual(consumed.deliveries, [expectedDelivery]);
    assert.deepEqual(task.upstreamDeliveries, [{
      taskId: expectedDelivery.taskId, ref: expectedDelivery.id, sha256: expectedDelivery.sha256,
    }]);
    const storedBase = record('subagent-base', task.id).snapshot;
    assert.equal(hash(storedBase.files), storedBase.sha256);
    const rehashed = e.scenario === 'baseline-rehashed' || e.scenario === 'transitive-baseline' && task.id === e.middle.id;
    const base = rehashed ? e.faults.find((f: any) => f.kind ===
      (transitive ? 'transitive-rehashed-baseline' : 'rehashed-complete-baseline')).original.snapshot : storedBase;
    if (rehashed) {
      assert.notEqual(storedBase.sha256, consumed.baselineSha256);
      assert.equal(storedBase.files.length, base.files.length + 1);
      assert.deepEqual(storedBase.files.filter((f: any) => f.path !== 'unrecorded-extra.js'), base.files);
      assert.equal(storedBase.totalBytes, base.totalBytes + 4);
      assert.equal(storedBase.files.find((f: any) => f.path === 'unrecorded-extra.js').sha256, sha('fake'));
    }
    if (e.scenario === 'pointer-swap') assert.notDeepEqual(currentTask.upstreamDeliveries, task.upstreamDeliveries);
    assert.equal(hash(base.files), base.sha256); assert.equal(base.sha256, task.baseSha256);
    for (const file of consumed.deliveries[0].files) {
      assert.equal(base.files.find((f: any) => f.path === file.path).sha256, file.sha256);
      const bytes = await readFile(join(e.root, 'agent/collaboration', e.owner, task.id, 'project', file.path));
      assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
    }
    const specification = record('subagent-task-context-v1', task.contextPackage.ref);
    const { id, sha256, ...body } = specification;
    assert.equal(hash(body), sha256); assert.equal(id, sha256);
    assert.deepEqual(specification.binding.consumedDependencies, task.consumedDependencies);
    assert.equal(specification.fields.find((f: any) => f.id === 'consumed-dependencies').text, JSON.stringify(consumed));
  }
  for (const detail of rows('tool-detail')) {
    const archive = record('tool-payload', detail.id);
    assert.equal(detail.id, sha(detail.projectId + '\0' + detail.runId + '\0' + detail.toolCallId));
    assert.equal(sha(archive.text), detail.sha256);
    const value = JSON.parse(archive.text);
    assert.equal(value.isError, detail.isError);
    const call = e.calls.find((c: any) => c.id === detail.toolCallId);
    assert(call); assert.equal(call.name, detail.name); assert.deepEqual(value.arguments, call.args);
  }
  for (const call of e.calls) {
    const attempt = events.filter((ev: any) => ev.kind === 'model.attempt.finished').map(payload)
      .some((p: any) => p.content?.some((c: any) => c.type === 'toolCall' && c.id === call.id &&
        c.name === call.name && JSON.stringify(c.arguments) === JSON.stringify(call.args)));
    assert(attempt, key + ': actual native call missing');
  }
  for (const read of e.reads) {
    const detail = record('tool-detail', read.detail.id), raw = record('tool-payload', detail.id).text;
    assert.deepEqual(detail, read.detail); assert.deepEqual(JSON.parse(raw), read.archive);
    assert(!detail.isError);
    const messages = e.wires.filter((w: any) => w.taskId === read.taskId)
      .flatMap((w: any) => JSON.parse(w.body).messages)
      .filter((m: any) => m.role === 'tool' && m.tool_call_id === read.call.id);
    assert(messages.some((m: any) => text(m.content) === read.received && read.received.includes(detail.summary)));
    if (read.page) {
      const page = read.page, task = record('subagent-task', read.taskId);
      const expected = record('subagent-task-context-v1', task.contextPackage.ref)
        .fields.find((f: any) => f.id === page.field).text;
      assert.equal(page.sha256, sha(expected)); assert.equal(page.text, expected.slice(page.offset, page.nextOffset));
      assert.equal(page.nextOffset, page.offset + page.text.length); assert.equal(page.complete, page.nextOffset === expected.length);
      assert(read.received.includes(page.text)); pages++;
    } else if (read.upstreamSource) {
      const expectedDelivery = transitive && read.taskId !== e.middle.id ? e.middleDelivery : e.originalDelivery;
      assert.equal(sha(read.upstreamSource), expectedDelivery.protocol === 'subagent-verified-prerequisite-v1'
        ? expectedDelivery.reviewedSnapshot.files.find((f: any) => f.path === read.call.args.path).sha256
        : expectedDelivery.files.find((f: any) => f.path === read.call.args.path).sha256);
    }
  }
  const transport = (body: any) => JSON.stringify([body.messages, body.tools, body.tool_choice,
    body.max_tokens, body.max_completion_tokens, body.parallel_tool_calls]);
  const fetches = events.filter((ev: any) => ev.kind === 'model.http_request').map(payload);
  const native = new Set<any>(events.filter((ev: any) => ev.kind === 'model.request').map(payload));
  const upstreamWires = new Set<any>(e.wires);
  assert.equal(e.gatewayWires.length, e.wires.length);
  for (const gateway of e.gatewayWires) {
    assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
    assert(fetches.some((p: any) => p.requestBody?.sha256 === gateway.sha256 && p.requestBody.bytes === gateway.bytes));
    const actual = transport(JSON.parse(gateway.body)),
      wire = [...upstreamWires].find(w => transport(JSON.parse(w.body)) === actual),
      request = [...native].find(p => transport(p) === actual);
    assert(wire && request, key + ': native trace/gateway/provider identity missing');
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    upstreamWires.delete(wire); native.delete(request); requests++;
  }
  assert.equal(upstreamWires.size, 0); assert.equal(native.size, 0);
  assert.equal(record('agent-goal', e.goal.id).status, 'active');
  assert.equal(rows('goal-completion-candidate').length, 0);
  if (transitive) {
    const middle = record('subagent-task', e.middle.id);
    assert.deepEqual(middle, e.middle); assert.equal(middle.status, 'merged');
    assert.deepEqual(record('subagent-integrated-delivery-v1', middle.integratedDelivery.ref), e.middleDelivery);
    const downstream = children.filter((t: any) => t.id !== middle.id);
    const successful = ['transitive-valid', 'transitive-review'].includes(e.scenario);
    const reported = e.scenario === 'transitive-main-change';
    assert.equal(downstream.length, successful || reported || e.scenario === 'transitive-review-unseen' ? 1 : 0);
    for (const task of children.filter((t: any) => t.sourceSubmission)) {
      const submission = record('subagent-source-submission', task.sourceSubmission.ref);
      const { id, sha256, ...body } = submission;
      assert.equal(hash(body), sha256); assert.equal(id, hash(['subagent-source-submission-v1', e.owner, sha256]));
      assert.equal(submission.taskId, task.id); assert.equal(submission.attemptId, task.runtimeAttempt.id);
      const attempt = record('subagent-execution-attempt', task.runtimeAttempt.id);
      const { sha256: attemptSha256, ...attemptBody } = attempt;
      assert.equal(hash(attemptBody), attemptSha256); assert.equal(attempt.taskId, task.id);
      assert.equal(attempt.sourceSha256, task.baseSha256);
      for (const file of submission.files) {
        const bytes = await readFile(join(e.root, 'agent/collaboration', e.owner, task.id, 'project', file.path));
        assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
      }
      if (task.status === 'merged') {
        const receipt = record('subagent-integrated-delivery-v1', task.integratedDelivery.ref);
        authenticateReceipt(receipt); assert.equal(receipt.taskBindingSha256, binding(e.owner, task));
        assert.equal(receipt.baseSha256, task.baseSha256); assert.equal(receipt.branchSha256, task.branchSha256);
        const point = record('shared-checkpoint', receipt.checkpointId);
        assert.equal(point.status, 'applied'); assert.equal(point.taskId, task.id);
        for (const [i, file] of receipt.files.entries()) {
          assert.equal(point.files[i].path, file.path); assert.equal(point.files[i].afterSha256, file.sha256);
          assert.equal(point.files[i].beforeSha256, file.beforeSha256);
          assert.equal(point.files[i].before === null ? null : sha(point.files[i].before), file.beforeSha256);
          const bytes = await readFile(join(e.project.root, file.path));
          assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
        }
      }
    }
    if (successful || reported) {
      const task = downstream[0];
      assert.equal(task.status, successful ? 'merged' : 'reported');
      assert(task.sourceSubmission && task.consumedDependencies);
      assert.deepEqual(record('subagent-consumed-dependencies-v1', task.consumedDependencies.ref).deliveries, [e.middleDelivery]);
      const code = 'import {pathToFileURL} from "node:url"; const m=await import(pathToFileURL(process.argv[1]));' +
        'console.log(JSON.stringify(m.audioHit()));';
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', code,
        join(e.root, 'agent/collaboration', e.owner, task.id, 'project', 'audio/events.js')], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr); assert.deepEqual(JSON.parse(run.stdout), e.executedSlice.results.audio);
      assert.equal(e.executedSlice.results.audio.framePhase, 'hit');
      assert.equal(e.executedSlice.results.audio.soundEvent, 'fixture-hit');
      assert.equal(e.executedSlice.results.audio.type, 'attackHit');
      assert.equal(e.executedSlice.results.audio.timeSeconds, 0.125);
      assert.equal(e.executedSlice.producesRealAudio, false); assert.equal(e.executedSlice.rendersPixels, false);
      if (successful) {
        const run = spawnSync(process.execPath, ['--input-type=module', '-e', code,
          join(e.project.root, 'audio/events.js')], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr); assert.deepEqual(JSON.parse(run.stdout), e.executedSlice.results.audio);
      } else {
        const refusal = e.transitions.find((t: any) => t.stage === 'transitive-native-refused');
        assert.equal(refusal.refused, true); assert.equal(refusal.code, 'SUBAGENT_DEPENDENCY_INVALID');
        assert.equal(refusal.statusCode, 409); assert.equal(refusal.taskId, task.id);
        for (const id of [task.id, middle.id, e.upstream.id]) assert(refusal.message.includes(id));
        assert(refusal.message.includes('gameplay/rules.js'));
        await assert.rejects(readFile(join(e.project.root, 'audio/events.js')), { code: 'ENOENT' });
      }
    } else if (e.scenario === 'transitive-review-unseen') {
      assert.equal(downstream[0].status, 'interrupted'); assert.equal(downstream[0].consumedDependencies, undefined);
      assert.equal(e.wires.filter((w: any) => w.taskId === downstream[0].id).length, 0);
      assert.match(downstream[0].summary, /零文件审阅所依据的非本任务源码已变化/);
      for (const id of [downstream[0].id, middle.id, e.upstream.id]) assert(downstream[0].summary.includes(id));
    } else {
      const refusal = e.transitions.find((t: any) => t.stage === 'delegation-refused');
      assert(refusal);
      assert.match(refusal.error, e.scenario === 'transitive-baseline' ? /源码提交与原始基线/
        : e.scenario === 'transitive-rollback' ? /原合并检查点/ : /传递依赖的读写边界/);
      assert.equal(children.length, 1);
    }
    for (const task of [middle, ...downstream.filter((t: any) => t.sourceSubmission)]) {
      const pages = e.reads.filter((r: any) => r.taskId === task.id && r.page?.field === 'consumed-dependencies');
      assert(pages.length > 0 && pages.at(-1).page.complete);
      assert.equal(JSON.parse(pages.map((r: any) => r.page.text).join('')).id, task.consumedDependencies.ref);
    }
  } else if (executed) {
    assert.equal(children.length, e.scenario === 'valid' ? 2 : 1);
    for (const task of children) {
      assert.equal(task.status, e.scenario === 'review' ? 'merged' : e.scenario === 'merge-change' ? 'verified' : 'reported');
      assert(task.sourceSubmission);
      const submission = record('subagent-source-submission', task.sourceSubmission.ref);
      const { id, sha256, ...body } = submission;
      assert.equal(hash(body), sha256); assert.equal(id, hash(['subagent-source-submission-v1', e.owner, sha256]));
      for (const file of submission.files) {
        const bytes = await readFile(join(e.root, 'agent/collaboration', e.owner, task.id, 'project', file.path));
        assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
      }
      // Execute exact current private bytes in a fresh isolated process. This
      // validates event consumption, not actual audio or pixel rendering.
      const code = 'import {pathToFileURL} from "node:url"; const m=await import(pathToFileURL(process.argv[1]));' +
        'console.log(JSON.stringify(m.renderHit ? m.renderHit() : m.audioHit()));';
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', code,
        join(e.root, 'agent/collaboration', e.owner, task.id, 'project', task.writePaths[0])], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout), e.executedSlice.results[task.role.id]);
      if (e.scenario === 'review') {
        const integrated = record('subagent-integrated-delivery-v1', task.integratedDelivery.ref);
        authenticateReceipt(integrated);
        assert.equal(integrated.taskBindingSha256, binding(e.owner, task));
        assert.equal(record('shared-checkpoint', integrated.checkpointId).status, 'applied');
        const mainRun = spawnSync(process.execPath, ['--input-type=module', '-e', code,
          join(e.project.root, task.writePaths[0])], { encoding: 'utf8' });
        assert.equal(mainRun.status, 0, mainRun.stderr);
        assert.deepEqual(JSON.parse(mainRun.stdout), e.executedSlice.results[task.role.id]);
      }
    }
    const { framePhase: _, ...render } = e.executedSlice.results.framework;
    if (e.scenario === 'valid') {
      const { soundEvent: __, ...audio } = e.executedSlice.results.audio;
      assert.deepEqual(render, audio);
    }
    assert.equal(render.type, 'attackHit'); assert.equal(render.timeSeconds, 0.125);
    assert.equal(e.executedSlice.producesRealAudio, false);
    if (!['valid', 'review'].includes(e.scenario)) {
      const refusal = e.transitions.find((t: any) => t.stage === 'native-boundary-refused');
      assert.equal(refusal.refused, true); assert.equal(refusal.taskId, children[0].id);
      assert.equal(refusal.action, e.scenario === 'merge-change' ? 'merge' : 'verify');
      assert.match(refusal.message, /基线|消费回执|依赖|上游/);
      if (raced) assert.equal(e.faults.filter((f: any) => f.kind === 'dependency-during-' + e.scenario).length, 1);
      await assert.rejects(readFile(join(e.project.root, children[0].writePaths[0])), { code: 'ENOENT' });
    }
  } else {
    assert(children.every((t: any) => !t.sourceSubmission));
    if (e.scenario === 'live-change') {
      assert.equal(children.length, 1); assert(e.wires.length > 0);
      assert.equal(children[0].status, 'interrupted');
      await assert.rejects(readFile(join(e.root, 'agent/collaboration', e.owner, children[0].id,
        'project', children[0].writePaths[0])), { code: 'ENOENT' });
    } else {
      assert.equal(e.wires.length, 0);
      if (['missing-baseline', 'changed-main', 'review-stale'].includes(e.scenario)) {
        assert.equal(children.length, 1); assert.equal(children[0].status, 'interrupted');
        assert.equal(children[0].consumedDependencies, undefined);
      } else assert.equal(children.length, 0);
    }
  }
  captures.push({ path, sha256: sha(bytes), runtime: e.runtime, scenario: e.scenario,
    databaseSha256: db.sha256, cloudSha256: cloud.sha256, requests: e.wires.length, children: children.length });
}
for (const runtime of ['source', 'dist']) for (const scenario of scenarios) assert(seen.has(runtime + ':' + scenario));
const readerBoundaries: any[] = [], readerRuntimes = new Set<string>();
if (scenarios.includes('baseline-rehashed')) {
  assert.equal(index.readerBoundaries?.length, 2, 'The earlier source-submission refusal cannot prove the consumption reader');
  for (const path of index.readerBoundaries) {
    const bytes = await readFile(path), p = JSON.parse(bytes.toString());
    assert.equal(p.protocol, 'consumed-dependencies-boundary-v1'); assert.equal(p.passed, true);
    assert.equal(p.failure, undefined); assert.equal(p.directProductionReader, true);
    assert.equal(p.nativeSdkRequestsInThisProbe, 0); assert.equal(p.realProviderCalls, 0);
    assert.equal(p.evaluatedCaseWrites, 0); assert.equal(p.grantsAcceptance, false);
    assert(['source', 'dist'].includes(p.runtime) && !readerRuntimes.has(p.runtime));
    readerRuntimes.add(p.runtime);
    assert(index.final.includes(p.capturePath));
    const nativeBytes = await readFile(p.capturePath), native = JSON.parse(nativeBytes.toString());
    assert.equal(sha(nativeBytes), p.captureSha256); assert.equal(native.runtime, p.runtime);
    assert.equal(native.scenario, 'baseline-rehashed');
    assert.equal(p.originalDb, join(native.root, 'agent/local.sqlite'));
    const original = await readDatabase(p.originalDb), copy = await readDatabase(join(p.root, 'copy.sqlite'));
    assert.equal(original.sha256, p.originalDbSha256); assert.equal(p.originalUnchanged, true);
    assert.deepEqual(copy.rows, p.afterRows);
    const originalTask = JSON.parse(original.rows.find((r: any) =>
      r.kind === 'subagent-task' && r.id === p.task.id).data);
    assert.deepEqual(p.task, originalTask);
    const originalReceipt = JSON.parse(original.rows.find((r: any) =>
      r.kind === 'subagent-consumed-dependencies-v1' && r.id === p.task.consumedDependencies.ref).data);
    assert.deepEqual(p.receipt, originalReceipt);
    const { id, sha256, ...body } = p.receipt;
    assert.equal(hash(body), sha256); assert.equal(id, hash([p.receipt.protocol, native.owner, sha256]));
    assert.equal(p.receipt.taskBindingSha256, binding(native.owner, p.task));
    assert.equal(p.receipt.baselineSha256, p.task.baseSha256);
    assert.deepEqual(p.originalBase, native.faults.find((f: any) => f.kind === 'rehashed-complete-baseline').original);
    assert.equal(hash(p.originalBase.snapshot.files), p.originalBase.snapshot.sha256);
    assert.equal(p.originalBase.snapshot.sha256, p.receipt.baselineSha256);
    assert.equal(hash(p.changedBase.snapshot.files), p.changedBase.snapshot.sha256);
    assert.notEqual(p.changedBase.snapshot.sha256, p.receipt.baselineSha256);
    assert.deepEqual(p.changedBase.snapshot.files.filter((f: any) => f.path !== 'unrecorded-extra.js'),
      p.originalBase.snapshot.files);
    assert.equal(p.changedBase.snapshot.files.length, p.originalBase.snapshot.files.length + 1);
    assert.equal(p.changedBase.snapshot.totalBytes, p.originalBase.snapshot.totalBytes + 4);
    const replaceBase = (rows: any[], base: any) => rows.map(r =>
      r.kind === 'subagent-base' && r.id === p.task.id ? { ...r, data: JSON.stringify(base) } : r);
    assert.deepEqual(p.beforeRows, replaceBase(original.rows, p.originalBase));
    assert.deepEqual(p.afterRows, replaceBase(p.beforeRows, p.changedBase));
    assert.deepEqual(p.refusal, { code: 'SUBAGENT_DEPENDENCY_INVALID', statusCode: 409,
      message: '消费回执的原始私有快照缺失或完整基线SHA已变化' });
    assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
    for (const entry of p.sourceAtStart)
      assert.equal(sha(await readFile(join(workspace, entry.path))), entry.sha256);
    if (p.runtime === 'dist') {
      const f = p.facadeReceipt, bytes = await readFile(f.copy);
      assert.equal(sha(bytes), f.copiedSha256);
      assert.equal(bytes.length, f.originalBytes + Buffer.byteLength(f.appendedExports));
      assert.deepEqual(bytes.subarray(0, f.originalBytes), await readFile(join(workspace, 'dist/agent/server.js')));
      assert.equal(bytes.subarray(f.originalBytes).toString(), '\nexport { readConsumedDependencies };\n');
    }
    readerBoundaries.push({ path, sha256: sha(bytes), runtime: p.runtime,
      originalCapture: p.capturePath, originalCaptureSha256: p.captureSha256,
      originalDbSha256: original.sha256, copiedDbSha256: copy.sha256,
      originalUnchanged: true, directProductionReader: true, nativeSdkRequestsInThisProbe: 0 });
  }
}
const historical = await Promise.all((index.historical || []).map(async (path: string) => {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  return { path, sha256: sha(bytes), runtime: e.runtime, scenario: e.scenario,
    passedAtCapture: e.passed, failure: e.failure, currentRevisionEvidence: false };
}));
const transitiveReaderBoundaries: any[] = [], transitiveReaderRuntimes = new Set<string>();
if (scenarios.includes('transitive-valid')) {
  assert.equal(index.transitiveReaderBoundaries?.length, 2,
    'Native source-submission preflight refusal alone does not prove the nested consumption reader');
  for (const path of index.transitiveReaderBoundaries) {
    const bytes = await readFile(path), p = JSON.parse(bytes.toString());
    assert.equal(p.protocol, 'consumed-dependencies-boundary-v1'); assert.equal(p.passed, true);
    assert.equal(p.probe, 'transitive-consumption'); assert.equal(p.failure, undefined);
    assert.equal(p.directProductionReader, true); assert.equal(p.nativeSdkRequestsInThisProbe, 0);
    assert.equal(p.realProviderCalls, 0); assert.equal(p.evaluatedCaseWrites, 0); assert.equal(p.grantsAcceptance, false);
    assert(['source', 'dist'].includes(p.runtime) && !transitiveReaderRuntimes.has(p.runtime));
    transitiveReaderRuntimes.add(p.runtime);
    assert(index.final.includes(p.capturePath));
    const nativeBytes = await readFile(p.capturePath), native = JSON.parse(nativeBytes.toString());
    assert.equal(sha(nativeBytes), p.captureSha256); assert.equal(native.runtime, p.runtime);
    assert.equal(native.scenario, 'transitive-valid');
    const original = await readDatabase(p.originalDb), copy = await readDatabase(join(p.root, 'copy.sqlite'));
    assert.equal(p.originalDb, join(native.root, 'agent/local.sqlite'));
    assert.equal(original.sha256, p.originalDbSha256); assert.equal(p.originalUnchanged, true);
    assert.deepEqual(p.beforeRows, original.rows); assert.deepEqual(p.afterRows, copy.rows);
    const originalRecord = (kind: string, id: string) => JSON.parse(original.rows.find((r: any) =>
      r.kind === kind && r.id === id && r.owner === native.owner).data);
    assert.deepEqual(p.originalMiddle, originalRecord('subagent-task', native.middle.id));
    assert.deepEqual(p.task, originalRecord('subagent-task', p.task.id));
    assert.equal(p.task.role.id, 'audio'); assert.deepEqual(p.task.dependsOn, [p.originalMiddle.id]);
    assert.deepEqual(p.receipt, originalRecord('subagent-consumed-dependencies-v1', p.task.consumedDependencies.ref));
    const { id, sha256, ...body } = p.receipt;
    assert.equal(hash(body), sha256); assert.equal(id, hash([p.receipt.protocol, native.owner, sha256]));
    assert.equal(p.receipt.taskBindingSha256, binding(native.owner, p.task));
    assert.equal(p.receipt.baselineSha256, p.task.baseSha256);
    assert.deepEqual(p.receipt.deliveries, [native.middleDelivery]);
    const expectedMiddle = { ...p.originalMiddle };
    delete expectedMiddle.consumedDependencies;
    assert.deepEqual(p.changedMiddle, expectedMiddle);
    assert.deepEqual(p.afterRows, p.beforeRows.map((r: any) =>
      r.kind === 'subagent-task' && r.id === p.originalMiddle.id
        ? { ...r, data: JSON.stringify(expectedMiddle) } : r));
    assert.deepEqual(p.refusal, { code: 'SUBAGENT_DEPENDENCY_INVALID', statusCode: 409,
      message: `依赖消费者缺少实际私有快照消费回执：${p.originalMiddle.id}` });
    assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
    for (const entry of p.sourceAtStart)
      assert.equal(sha(await readFile(join(workspace, entry.path))), entry.sha256);
    if (p.runtime === 'dist') {
      const f = p.facadeReceipt, bytes = await readFile(f.copy);
      assert.equal(sha(bytes), f.copiedSha256);
      assert.equal(bytes.length, f.originalBytes + Buffer.byteLength(f.appendedExports));
      assert.deepEqual(bytes.subarray(0, f.originalBytes), await readFile(join(workspace, 'dist/agent/server.js')));
      assert.equal(bytes.subarray(f.originalBytes).toString(), '\nexport { readConsumedDependencies };\n');
    }
    transitiveReaderBoundaries.push({ path, sha256: sha(bytes), runtime: p.runtime,
      originalCapture: p.capturePath, originalCaptureSha256: p.captureSha256,
      originalDbSha256: original.sha256, copiedDbSha256: copy.sha256, originalUnchanged: true,
      directProductionReader: true, nativeSdkRequestsInThisProbe: 0 });
  }
}
await writeFile(output, JSON.stringify({ protocol: 'subagent-dependencies-native-audit-v1', passed: true,
  createdAt: new Date().toISOString(), indexPath, indexSha256: sha(indexBytes), captures, historical,
  readerBoundaries, transitiveReaderBoundaries, priorAuditAttempts: index.priorAuditAttempts || [],
  totals: { requests, pages, traceEvents, checkpoints, receipts, sourceIdentities },
  verificationScope: { scenarios, runtimes: ['source', 'dist'], completeScenarioMatrix: scenarios.length === allScenarios.length,
    nativeMainSdk: false, nativeMainVerifyMergeMethods: true, actualChildSdk: true,
    consumptionReaderBoundaryVerified: readerBoundaries.length === 2,
    checkpointRollbackIsFaultInjection: true, waitingUpstreamQueueVerified: false,
    transitiveDependencyScenarios: scenarios.filter(s => s.startsWith('transitive-')),
    nestedConsumptionReaderBoundaryVerified: transitiveReaderBoundaries.length === 2,
    transitiveRehashedNativeRefusalBoundary: scenarios.includes('transitive-baseline') ? 'source-submission-preflight' : undefined,
    compatibleMigrationVerified: false, wholeGameAcceptance: false },
  realProviderCalls: 0, evaluatedCaseWrites: 0, wholeGameAcceptance: false }, null, 2) + '\n',
  { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, passed: true, captures: captures.length, requests, pages, traceEvents }));
