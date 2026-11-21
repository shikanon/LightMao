// Builtin-only independent read-only audit of actual SDK/API/SQLite originals.
// No application parser, fixture helper, Store or inferred model verdict.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, realpath, lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditRequiredRuleDisplay, auditRequiredRuleDisplaySnapshot } from './required-rule-display-audit.mts';

const [logPath, outputPath, failed] = process.argv.slice(2);
assert(logPath && outputPath);
const log = await readFile(logPath, 'utf8');
const controlsPassed = /ℹ fail 0(?:\r?\n|$)/u.test(log);
assert(controlsPassed || failed === '--failed-control' && /ℹ fail [1-9]\d*(?:\r?\n|$)/u.test(log),
  'Supply a completed control log; failed originals require explicit --failed-control');
const roots = [...log.matchAll(/Required-rule SDK originals: (\/(?:private\/)?tmp\/lm-required-rule-sdk-native-[\w-]+)/gu)]
  .map(match => match[1]);
assert(roots.length && new Set(roots).size === roots.length);
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}'
    : JSON.stringify(value);
const hash = (value: any) => sha(canonical(value));
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : JSON.stringify(value);
const results: any[] = [];
for (const selected of roots) {
  const root = await realpath(selected);
  assert(/^\/(?:private\/)?tmp\/lm-required-rule-sdk-native-[\w-]+$/u.test(root));
  const e = JSON.parse(await readFile(join(root, 'evidence.private.json'), 'utf8'));
  assert.equal(e.protocol, 'lightmao-required-rule-sdk-native-v1');
  if (controlsPassed) { assert.equal(e.passed, true); assert.deepEqual(e.errors, []); }
  assert.equal(e.fixtureAuthored, true); assert.equal(e.realModelDecisions, 'unverified');
  assert.equal(e.paidCalls, 0); assert.equal(e.wholeGameVerified, false); assert.equal(e.grantsAcceptance, false);
  assert.deepEqual(e.identities, e.finalIdentities);
  assert.deepEqual(e.setupPermissions, e.finalPermissions); assert.deepEqual(e.setupPlugins, e.finalPlugins);
  for (const file of e.identities) {
    const bytes = await readFile(resolve(file.path));
    assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
  }
  for (const file of e.installationFiles) {
    const path = join(root, 'installation', file.path), stat = await lstat(path);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    const bytes = await readFile(path);
    assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
    assert(bytes.equals(await readFile(resolve(file.path))), 'Published installation bundle remains intact');
  }
  if (e.runtime === 'dist') for (const path of ['dist/agent/server.js', 'dist/api/server.js',
    'dist/runtime/file-worker.cjs', 'dist/runtime/project-fingerprint-worker.cjs', 'dist/runtime/goal-supervisor-worker.cjs'])
    assert(e.installationFiles.some((file: any) => file.path === path));
  const db = new DatabaseSync(join(root, 'agent/local.sqlite'), { readOnly: true });
  const api = new DatabaseSync(join(root, 'api/server.sqlite'), { readOnly: true });
  try {
    const all = (db.prepare('SELECT kind,id,owner,data FROM records WHERE owner=? ORDER BY kind,id').all(e.owner) as any[])
      .map(row => ({ ...row, value: JSON.parse(row.data) }));
    const get = (kind: string, id: string) => {
      const rows = all.filter(row => row.kind === kind && row.id === id);
      assert.equal(rows.length, 1, kind + '/' + id); return rows[0].value;
    };
    const run = get('run', e.run.id), goal = get('agent-goal', e.goal.id);
    assert.equal(run.workMode, 'goal'); assert.equal(run.goalId, goal.id);
    assert.equal(run.sessionId, e.session.id); assert.equal(run.projectId, e.project.id);
    assert.equal(goal.completion, undefined);
    for (const recorded of e.mainRuns ?? []) {
      const current = get('run', recorded.id);
      assert.deepEqual(current, recorded);
      assert.equal(current.goalId, goal.id); assert.equal(current.workMode, 'goal');
      assert.equal(current.sessionId, e.session.id); assert.equal(current.projectId, e.project.id);
      if (controlsPassed) assert.notEqual(current.status, 'running');
    }
    assert.deepEqual([...run.referenceIds].sort(), e.references.map((row: any) => row.media.id).sort());
    const session = get('session', e.session.id);
    assert.deepEqual([...new Set(session.messages.flatMap((row: any) => row.referenceIds ?? []))].sort(),
      [...run.referenceIds].sort());
    for (const row of e.references) {
      const original = get('reference-media', row.media.id);
      assert.equal(original.ownerId, e.owner); assert.equal(original.projectId, e.project.id);
      assert.equal(sha(row.source), row.media.sha256);
      assert.deepEqual(original, { ...row.media, ownerId: e.owner });
      const physical = await readFile(join(row.folder, 'original'));
      if (e.mutation?.path === join(row.folder, 'original')) assert.equal(sha(physical), e.mutation.currentSha256);
      else assert.equal(sha(physical), row.media.sha256);
    }
    for (const wire of e.wires) {
      assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
      if (wire.reply) assert.equal(sha(wire.reply), wire.replySha256);
      else if (wire.failureReply) {
        assert.equal(sha(wire.failureReply), wire.failureReplySha256);
        assert.equal(wire.failureStatus, 500);
      } else assert(!controlsPassed, 'Green control requires every provider reply archive');
      if (!wire.call) continue;
      const body = JSON.parse(wire.body), call = wire.call;
      assert(body.tools.some((tool: any) => tool.function.name === call.name));
      const calls = wire.reply.split('\n').filter((line: string) => line.startsWith('data: {'))
        .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? []);
      assert.deepEqual(calls.map((value: any) => ({ id: value.id, name: value.function.name,
        args: JSON.parse(value.function.arguments) })), [call]);
    }
    for (const original of e.gateway) {
      assert.equal(sha(original.body), original.sha256);
      assert.equal(Buffer.byteLength(original.body), original.bytes);
    }
    let originalToolPairs = 0;
    for (const row of all.filter(row => row.kind === 'tool-detail')) {
      const detail = row.value, payload = get('tool-payload', detail.id);
      assert.equal(sha(payload.text), detail.sha256);
      assert.equal(payload.text.length, detail.payloadChars);
      assert.equal(detail.ownerId, e.owner);
      const native = JSON.parse(payload.text);
      const callWire = e.wires.find((wire: any) => wire.call?.id === detail.toolCallId);
      assert(callWire, 'Every executed fixture tool came from an actual declared SDK call');
      assert.equal(detail.name, callWire.call.name);
      assert.deepEqual(native.arguments, callWire.call.args);
      if (callWire.roleId === 'main') {
        const executing = get('run', detail.runId);
        assert.equal(executing.goalId, goal.id);
        assert.equal(detail.projectId, e.project.id); assert.equal(detail.sessionId, e.session.id);
      } else {
        assert.equal(callWire.roleId, 'child');
        const task = get('subagent-task', callWire.taskId);
        assert.equal(detail.projectId, task.id); assert.equal(detail.sessionId, task.id);
        assert.equal(detail.runId, task.runtimeAttempt.id);
      }
      originalToolPairs++;
    }
    const inventory = all.filter(row => row.kind.startsWith('required-rule-inventory-'));
    for (const row of inventory) {
      const { sha256, ...body } = row.value;
      assert.equal(row.value.id, row.id); assert.equal(hash(body), sha256);
    }
    const requests = inventory.filter(row => row.kind === 'required-rule-inventory-request-v1');
    if (!requests.length) {
      assert(!controlsPassed && !e.passed, 'A missing original extraction cannot pass');
      for (const row of all.filter(row => row.kind === 'tool-detail')) {
        const detail = row.value, payload = get('tool-payload', detail.id);
        assert.equal(sha(payload.text), detail.sha256);
        const wire = e.wires.find((wire: any) => wire.call?.id === detail.toolCallId);
        assert(wire); assert.deepEqual(JSON.parse(payload.text).arguments, wire.call.args);
      }
      results.push({ root, runtime: e.runtime, scenario: e.scenario, controlsPassed: false,
        authenticatedInventoryRecords: 0, actualSDKDeliveredPages: e.pages.length,
        extractionPOSTs: e.wires.filter((wire: any) => wire.roleId === 'required-rule-extraction').length,
        failureBeforeExtraction: true, wholeGameVerified: false, semantics: 'unverified' });
      continue;
    }
    assert.equal(requests.length, 1);
    const request = requests[0].value, packet = request.snapshot;
    assert.equal(packet.goal.id, goal.id); assert.equal(packet.goal.contractHash, goal.contractHash);
    assert.equal(packet.goal.objective, goal.objective);
    assert.equal(packet.projectId, e.project.id); assert.equal(packet.sessionId, e.session.id);
    assert.equal(packet.ownerId, e.owner);
    assert.equal(hash(packet), request.sourcePacketSha256);
    assert.equal(request.id, hash({ protocol: 'lightmao-required-rule-inventory-v1',
      ownerId: e.owner, projectId: e.project.id, sessionId: e.session.id,
      goalId: goal.id, goalContractHash: goal.contractHash, sourcePacketSha256: hash(packet) }));
    assert.deepEqual(packet.selectedReferenceIds, [...run.referenceIds].sort());
    assert(!Object.hasOwn(packet, 'contract') && !Object.hasOwn(packet, 'plan') && !Object.hasOwn(packet, 'functionalSlices'));
    assert.equal(packet.hostReferenceEvidence.sources.length, 2);
    assert.equal(packet.hostReferenceEvidence.candidates.length, 2);
    assert.equal(packet.sourceCoverage.length, 2);
    for (const coverage of packet.sourceCoverage) {
      const reference = e.references.find((row: any) => row.media.id === coverage.sourceRef.id);
      assert(reference); assert.equal(coverage.metadata.durationSeconds, reference.media.durationSeconds);
      assert.equal(coverage.sourceRef.sha256, reference.media.sha256);
      assert.equal(coverage.semanticCoverage, 'not-certified');
    }
    assert.equal(packet.hostReferenceEvidence.responseEnvelopeValidation, 'not-archived');
    assert(packet.gaps.some((row: any) => row.code === 'provider-response-envelope-unarchived'));
    assert(packet.units.some((row: any) => row.kind === 'reference-unknown'));
    for (const unit of packet.units) {
      const { id, ...body } = unit; assert.equal(id, hash(body));
    }
    const { unitRegistry, ...outbound } = JSON.parse(request.request.messages[1].content);
    assert.equal(hash(outbound), hash(packet));
    assert.deepEqual(unitRegistry, packet.units.map((unit: any, index: number) => ({ key: `u${index + 1}`, id: unit.id })));
    assert.equal(request.request.stream, false); assert.equal(request.request.tool_choice, 'none');
    assert.deepEqual(request.request.tools, []);
    const extraction = e.wires.filter((wire: any) => wire.roleId === 'required-rule-extraction');
    assert.equal(extraction.length, 1);
    const wire = JSON.parse(extraction[0].body);
    assert.deepEqual(wire.messages, request.request.messages);
    assert(e.gateway.some((row: any) => row.body === JSON.stringify(request.request)), 'Exact host request entered actual API gateway');
    const stopped = e.scenario.endsWith('-stop'), drift = e.scenario.endsWith('-drift');
    const responses = inventory.filter(row => row.kind === 'required-rule-inventory-response-v1');
    const parsed = inventory.filter(row => row.kind === 'required-rule-inventory-parsed-v1');
    const resultsRows = inventory.filter(row => row.kind === 'required-rule-inventory-result-v1');
    if (controlsPassed && stopped) {
      assert.equal(goal.status, 'paused'); assert.notEqual(run.status, 'running');
      assert.equal(responses.length, 0); assert.equal(parsed.length, 0); assert.equal(e.pages.length, 0);
      assert(e.stopReceipt?.ok && e.barrierReached && e.barrierReleased);
      const stoppedRun = get('run', e.stopReceipt.stoppedRunId);
      assert.equal(stoppedRun.goalId, goal.id); assert.notEqual(stoppedRun.status, 'running');
      for (const row of resultsRows) {
        assert.equal(row.value.interpretation.status, 'unknown');
        assert.equal(row.value.interpretation.diagnosticCode, 'SUBMISSION_OR_TRANSPORT_UNKNOWN');
      }
    } else if (responses.length) {
      assert.equal(responses.length, 1); assert.equal(parsed.length, 1); assert.equal(resultsRows.length, 1);
      const response = responses[0].value, interpretation = parsed[0].value.interpretation;
      assert.equal(response.responseText, extraction[0].reply);
      assert.equal(response.responseSha256, sha(response.responseText));
      assert.equal(response.requestSha256, request.sha256);
      assert.equal(interpretation.status, 'partial');
      const reply = JSON.parse(JSON.parse(response.responseText).choices[0].message.content);
      assert.deepEqual(reply.unitReview.map((row: any) => row.unitId).sort(), packet.units.map((row: any) => row.id).sort());
      assert.deepEqual(interpretation.inventory.unitReview, reply.unitReview);
      assert.equal(interpretation.inventory.wholeGameVerified, false);
      assert.equal(interpretation.inventory.requiredRuleCompleteness, 'not-certified');
      const result = resultsRows[0].value;
      assert.equal(result.parsedRef, parsed[0].id); assert.equal(result.parsedSha256, parsed[0].value.sha256);
      assert.deepEqual(result.interpretation, interpretation);
    }
    const streams = new Map<string, { full: string; snapshot: string; last: any }>();
    for (const row of e.pages) {
      const callWire = e.wires.find((wire: any) => wire.call?.id === row.toolCallId);
      assert(callWire && callWire.roleId === row.roleId);
      const detail = get('tool-detail', row.detailRef), payload = get('tool-payload', row.detailRef);
      assert.equal(detail.toolCallId, row.toolCallId); assert.equal(detail.isError, false);
      assert.equal(sha(payload.text), detail.sha256);
      const original = JSON.parse(payload.text), page = row.page;
      assert.deepEqual(original.arguments, callWire.call.args);
      assert.equal(page.text, JSON.parse(text(original.result.content)).text.slice(0, page.text.length));
      assert.equal(detail.summary, JSON.stringify(page));
      const delivered = JSON.parse(e.wires[row.wireIndex].body).messages.find((message: any) =>
        message.role === 'tool' && message.tool_call_id === row.toolCallId);
      assert(delivered && text(delivered.content).includes(detail.summary), 'Actual next SDK request delivers exact displayed characters');
      const key = row.roleId + ':' + page.snapshot;
      const stream = streams.get(key) ?? { full: '', snapshot: page.snapshot, last: null };
      assert.equal(page.offset, stream.full.length);
      stream.full += page.text; stream.last = page; streams.set(key, stream);
      assert.equal(page.nextOffset, stream.full.length < page.totalChars ? stream.full.length : null);
      assert.equal(page.complete, stream.full.length === page.totalChars);
      assert.equal(page.grantsAcceptance, false); assert.equal(page.grantsPermissions, false);
      if (page.complete) {
        const outcome = page.protocol.endsWith('-v2') ? auditRequiredRuleDisplay(JSON.parse(stream.full)) : JSON.parse(stream.full);
        assert.equal(page.protocol.endsWith('-v2') ? auditRequiredRuleDisplaySnapshot(page.protocol, hash(outcome), stream.full)
          : hash(outcome), page.snapshot); assert.equal(outcome.ref, request.id);
        assert.deepEqual(outcome.inventory, parsed[0].value.interpretation.inventory);
        assert.equal(outcome.grantsAcceptance, false); assert.equal(outcome.wholeGameVerified, false);
        assert.equal(outcome.applicability, drift ? 'unknown' : 'current');
      }
    }
    if (controlsPassed && !stopped) {
      assert.equal(run.status, 'completed'); assert(['active', 'reviewing'].includes(goal.status));
      if (drift) {
        assert.equal(e.refusals.length, 1);
        assert.deepEqual(e.beforeDrift, e.finalInventoryRows);
        const refusal = e.refusals[0], detail = get('tool-detail', refusal.detailRef);
        assert.equal(detail.isError, true);
        assert(refusal.received.includes('原链、适用性或游标已变化'));
        assert(e.pages.some((row: any) => row.page.applicability === 'current'));
        assert(![...streams.values()].some(stream => stream.last.complete));
      } else {
        assert([...streams.values()].some(stream => stream.last.complete));
        assert(e.pages.length > 1);
      }
    }
    if (e.scenario.startsWith('child-')) {
      const tasks = all.filter(row => row.kind === 'subagent-task');
      assert.equal(tasks.length, 1);
      const task = tasks[0].value;
      assert.equal(task.role.kind, 'reviewer'); assert.deepEqual(task.writePaths, []);
      assert.equal(task.parentRunId, run.id); assert.equal(task.goalBinding.goalId, goal.id);
      assert.equal(task.sessionId, e.session.id); assert.equal(task.projectId, e.project.id);
      assert(e.wires.some((wire: any) => wire.roleId === 'main' && wire.call?.name === 'delegate_subagent'));
      assert(e.wires.some((wire: any) => wire.roleId === 'child' && wire.taskId === task.id &&
        wire.call?.name === 'analyze_reference'));
      for (const wait of e.authorityWaits ?? []) {
        assert.equal(wait.beforeStatus, 'reviewing'); assert.equal(wait.afterStatus, 'active');
        assert.equal(wait.goalId, goal.id); assert.equal(wait.afterGoalId, goal.id);
        assert.equal(wait.contractHash, goal.contractHash); assert.equal(wait.afterContractHash, goal.contractHash);
        assert(wait.ticks > 0);
        assert(e.wires.some((wire: any) => wire.roleId === 'goal-review'), 'Ordinary supervisor processed the lifecycle boundary');
      }
    }
    const apiRows = api.prepare("SELECT kind FROM records WHERE owner=? AND kind IN ('generation','perception-job')").all(e.owner);
    assert.equal(apiRows.length, 0);
    results.push({ root, runtime: e.runtime, scenario: e.scenario, controlsPassed: e.passed,
      completeDisplayedStreams: [...streams.values()].filter(stream => stream.last.complete).length,
      actualSDKDeliveredPages: e.pages.length, extractionPOSTs: extraction.length,
      sourceUnits: packet.units.length, retainedUnknowns: packet.units.filter((unit: any) => unit.kind === 'reference-unknown').length,
      authenticatedInventoryRecords: inventory.length, driftRefusals: e.refusals.length,
      originalToolPairs,
      wholeGameVerified: false, semantics: 'unverified' });
  } finally { db.close(); api.close(); }
}
await writeFile(outputPath, JSON.stringify({ protocol: 'independent-required-rule-sdk-audit-v1',
  controlsPassed, results, grantsAcceptance: false, wholeGameVerified: false }, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ controlsPassed, auditedRoots: results.length, results }));
