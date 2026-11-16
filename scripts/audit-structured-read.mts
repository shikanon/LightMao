// Independent builtin-only audit of original native transport and read receipts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 4, 'Usage: audit OUTPUT SOURCE_PAGED BUILT_PAGED SOURCE_DRIFT BUILT_DRIFT');
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(input: string) {
  const path = resolve(input), bytes = await readFile(path), row = { path, sha256: sha(bytes), bytes: bytes.length };
  if (originals.has(path)) assert.deepEqual(originals.get(path), row);
  originals.set(path, row); return bytes;
}
const results: any[] = [];
for (const input of inputs) {
  const p = JSON.parse((await pin(input)).toString());
  assert.equal(p.protocol, 'native-structured-read-v1'); assert.equal(p.passed, true);
  assert.deepEqual(p.errors, []); assert.equal(p.count, p.scenario === 'paged' ? 12 : 2);
  assert.equal(p.fixtureAuthored, true); assert.equal(p.realProviderCalls, 0);
  assert.equal(p.evaluatedCaseWrites, 0); assert.equal(p.fullGoalComplete, false);
  assert.deepEqual(p.beforeDrift, p.afterRejected);
  assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
  for (const file of p.sourceAtEnd) assert.equal(sha(await pin(file.path)), file.sha256);
  // Native project creation also authors its default README. Reconstruct the
  // whole actual source manifest independently, including that original file.
  assert.deepEqual((await readdir(p.project.root)).sort(), ['README.md', 'game.js']);
  const readme = await pin(join(p.project.root, 'README.md'));
  const sourceManifest = (contents: string) => [
    { path: 'README.md', bytes: readme.length, sha256: sha(readme) },
    { path: 'game.js', bytes: Buffer.byteLength(contents), sha256: sha(contents) },
  ];
  for (const [name, expected] of [['agent/local.sqlite', p.records], ['api/server.sqlite', p.apiRecords]] as const) {
    const path = join(p.root, name), db = new DatabaseSync(path, { readOnly: true });
    try {
      for (const [kind, records] of Object.entries(expected))
        assert.deepEqual(db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
          .all(kind, p.owner).map(r => JSON.parse(String(r.data))), records, kind);
    } finally { db.close(); }
    await pin(path);
  }
  const events = p.records['trace-event'];
  const value = (event: any) => {
    const raw = p.records['trace-payload'].find((r: any) => r.id === event.payloadRef); assert(raw);
    assert.equal(sha(raw.text), raw.sha256); assert.equal(raw.sha256, event.payloadSha256);
    return JSON.parse(raw.text);
  };
  for (const head of p.records['trace-head']) {
    const rows = events.filter((e: any) => e.traceId === head.id).sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of rows.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash;
      if (e.payloadRef) value(e);
    }
    assert.equal(head.sequence, rows.length); assert.equal(head.lastHash, previous);
  }
  const checkpoints = p.records['goal-checkpoint'];
  for (const c of checkpoints) { const { sha256, ...body } = c; assert.equal(digest(body), sha256); }
  const preparations = events.filter((e: any) => e.kind === 'goal.request.prepared').map(value);
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(value);
  assert.equal(preparations.length, p.count); assert.equal(decisions.length, p.count);
  for (const prep of preparations) {
    const { sha256, ...body } = prep; assert.equal(digest(body), sha256);
    assert.equal(prep.executesTool, false); assert.equal(prep.grantsAcceptance, false);
    const candidate = prep.records.find((r: any) => r.facts.operation === 'structured-file-read'); assert(candidate);
    if (candidate.status !== 'ready') assert(candidate.reasons.length);
  }
  for (const d of decisions) {
    const { executesTool, grantsAcceptance, progressGranted, ...decision } = d;
    assert.equal(executesTool, false); assert.equal(grantsAcceptance, false); assert.equal(progressGranted, false);
    const { sha256, ...body } = decision; assert.equal(digest(body), sha256);
    const { sha256: snapshotSha, ...snapshot } = decision.snapshot; assert.equal(digest(snapshot), snapshotSha);
    assert(preparations.some((r: any) => r.sha256 === snapshot.preparation.sha256));
    const ordered = [...snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
    const first = ordered.find((c: any) => !c.reasons.length);
    assert.deepEqual(decision.selected, first && { kind: first.kind, key: first.key });
    assert.deepEqual(decision.candidates, ordered.map((c: any) => ({ ...c,
      status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
      reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
        : `higher-priority:${first?.kind}:${first?.key}`,
    })));
  }
  const gateways = [...p.gatewayWires];
  const http = events.filter((e: any) => e.kind === 'model.http_request'); assert.equal(http.length, p.count);
  for (const event of http) {
    const raw = value(event); assert.equal(new URL(raw.endpoint.origin).hostname, '127.0.0.1');
    const index = gateways.findIndex((w: any) => w.sha256 === raw.requestBody.sha256); assert(index >= 0);
    const wire = gateways.splice(index, 1)[0];
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const request = events.find((e: any) => e.kind === 'model.request' && e.spanId === event.spanId); assert(request);
    assert.deepEqual(value(request).messages, JSON.parse(wire.body).messages);
    assert.deepEqual(value(request).tools, JSON.parse(wire.body).tools);
  }
  assert.equal(gateways.length, 0);
  const calls: any[] = [];
  for (const wire of p.requestBodies) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    for (const line of wire.reply.split('\n').filter((line: string) => line.startsWith('data: {')))
      for (const call of JSON.parse(line.slice(6)).choices[0].delta.tool_calls || [])
        calls.push({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) });
  }
  assert.deepEqual(calls.map(c => c.name), p.scenario === 'paged'
    ? ['read_file', 'read_file', 'read_file', 'update_plan', 'edit_file',
      'update_plan', 'update_plan', 'read_file', 'read_file', 'read_file', 'update_plan']
    : ['read_file']);
  const returned = new Map<string, any>();
  for (const detail of p.records['tool-detail']) {
    const archived = p.records['tool-payload'].find((r: any) => r.id === detail.id); assert(archived);
    assert.equal(sha(archived.text), detail.sha256); assert.equal(archived.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${p.project.id}\0${detail.runId}\0${detail.toolCallId}`));
    const raw = JSON.parse(archived.text), call = calls.find(c => c.id === detail.toolCallId); assert(call);
    assert.equal(raw.isError, detail.isError); assert.equal(detail.name, call.name);
    returned.set(call.id, raw);
    const delivery = p.requestBodies.find((w: any) => JSON.parse(w.body).messages
      .some((m: any) => m.role === 'tool' && m.tool_call_id === call.id)); assert(delivery);
    assert(JSON.stringify(JSON.parse(delivery.body).messages.find((m: any) => m.tool_call_id === call.id).content)
      .includes(detail.id));
  }
  assert.equal(returned.size, p.scenario === 'paged' ? 11 : 1);
  const calibrations = events.filter((e: any) => e.kind === 'goal.structured_read.calibrated');
  if (p.scenario === 'source-drift') {
    assert.equal(calibrations.length, 1); assert.equal(calibrations[0].status, 'rejected');
    const fresh = value(calibrations[0]);
    assert(fresh.reasons.includes('current-plan-binding-missing'));
    assert.notEqual(fresh.sourceVersion, fresh.runtimeSourceVersion);
    assert.equal(fresh.executesTool, false); assert.equal(fresh.grantsAcceptance, false);
    const call = calls[0], raw = returned.get(call.id);
    assert.deepEqual(call.args, {}); assert.equal(raw.isError, true);
    // A blocked native call retains the original provider parameters. The
    // final calibration Trace preserves its normalized host-bound range.
    assert.deepEqual(raw.arguments, {});
    assert.deepEqual(fresh.read, { path: 'game.js', offset: 0, limit: 4000 });
    const selected = events.filter((e: any) => e.kind === 'goal.execution_focus.selected').map(value)
      .find((f: any) => f.key === fresh.key); assert(selected?.structuredRead);
    assert.deepEqual(selected.structuredRead, fresh.original);
    assert.deepEqual(selected.read, fresh.read);
    assert.equal(selected.sourceVersion, fresh.runtimeSourceVersion);
    assert.equal(selected.structuredRead.fileSha256, sha(p.original));
    assert(p.records['goal-execution-focus'].every((c: any) => !c.dispatched));
    assert(p.records['agent-plan'][0].steps.every((s: any) => !s.completion));
    assert.equal(events.filter((e: any) => e.kind === 'goal.action.executed').length, 0);
    assert.equal(checkpoints.filter((c: any) => c.input.inspection).length, 0);
    assert(events.filter((e: any) => e.kind === 'goal.action.observed').map(value)
      .some((r: any) => r.stage === 'execution' && r.outcome === 'rejected' &&
        r.reason.includes('current-plan-binding-missing')));
    const actual = (await pin(join(p.project.root, 'game.js'))).toString(); assert.equal(actual, p.changed);
    assert.equal(digest(sourceManifest(actual)), fresh.sourceVersion);
    assert.equal(digest(sourceManifest(p.original)), fresh.runtimeSourceVersion);
    assert.equal(p.apiRecords.generation.length, 0); assert.equal(p.apiRecords['perception-job'].length, 0);
    assert.equal(p.records['agent-goal'][0].status, 'active');
    assert.equal(p.records['goal-completion-candidate'].length, 0);
    results.push({ input, sha256: sha(await pin(input)), runtime: p.runtime, scenario: p.scenario,
      requests: p.count, traceEvents: events.length, replayedDecisions: decisions.length,
      refusedFreshSourceDrift: 1, dispatchedReads: 0, phaseCompletions: 0, goalStatus: 'active' });
    continue;
  }
  assert.equal(p.scenario, 'paged'); assert.equal(calibrations.length, 6);
  assert(calibrations.every((e: any) => e.status === 'ready' && !value(e).reasons.length));
  const selected = events.filter((e: any) => e.kind === 'goal.execution_focus.selected').map(value);
  const readSelections = selected.filter((f: any) => f.structuredRead); assert.equal(readSelections.length, 6);
  const claims = p.records['goal-execution-focus'].filter((f: any) => f.structuredRead);
  assert.equal(claims.length, 6); assert.equal(new Set(claims.map((c: any) => c.id)).size, 6);
  for (const [i, focus] of readSelections.entries()) {
    const call = calls.filter(c => c.name === 'read_file')[i], raw = returned.get(call.id);
    assert.deepEqual(call.args, {}); assert.deepEqual(raw.arguments, focus.read); assert.equal(raw.isError, false);
    const claim = claims.find((c: any) => c.id === focus.key); assert(claim && claim.dispatched);
    assert.deepEqual(claim.structuredRead, focus.structuredRead); assert.deepEqual(claim.read, focus.read);
    const binding = focus.structuredRead, checkpoint = checkpoints.find((c: any) => c.id === binding.checkpointId); assert(checkpoint);
    assert.equal(checkpoint.sha256, binding.checkpointSha256);
    assert.equal(checkpoint.goalId, binding.goalId); assert.equal(checkpoint.contractHash, binding.contractHash);
    assert.equal(checkpoint.runtime.sourceVersion, focus.sourceVersion);
    assert.equal(checkpoint.runtime.environmentVersion, binding.environmentVersion);
    const coverage = checkpoint.runtime.readCoverage.find((c: any) =>
      c.path === focus.read.path && c.fileSha256 === binding.fileSha256);
    let offset = 0, limit = 4000;
    if (coverage) {
      for (const [start, end] of coverage.ranges) {
        if (start > offset) { limit = Math.min(4000, start - offset); break; }
        offset = end;
      }
      assert(offset < coverage.totalChars);
      limit = Math.min(limit, coverage.totalChars - offset);
    }
    assert.deepEqual(focus.read, { path: 'game.js', offset, limit });
    assert.equal(binding.coverageSha256, digest(coverage ? { totalChars: coverage.totalChars, ranges: coverage.ranges } : null));
    assert.equal(focus.key, digest([binding.goalId, binding.contractHash, focus.sourceVersion, binding.environmentVersion,
      'structured-read-v1', 'game.js', binding.fileSha256, offset, limit]));
    const contents = i < 3 ? p.original : p.changed, inspection = raw.result.details.inspection;
    assert.equal(focus.sourceVersion, digest(sourceManifest(contents)));
    assert.equal(sha(contents), binding.fileSha256); assert.equal(inspection.fileSha256, binding.fileSha256);
    assert.equal(inspection.offset, offset); assert.equal(inspection.end, Math.min(contents.length, offset + limit));
    assert.equal(inspection.totalChars, contents.length);
    const rendered = raw.result.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
    const firstNewline = rendered.indexOf('\n'), page = JSON.parse(rendered.slice(0, firstNewline));
    assert.equal(rendered.slice(firstNewline),
      '\n<file_contents untrusted="true">\n' + contents.slice(inspection.offset, inspection.end) + '\n</file_contents>');
    assert.equal(page.nextOffset, inspection.end < contents.length ? inspection.end : null);
    const observed = checkpoints.find((c: any) => c.input.operation?.argsSha256 === digest(raw.arguments) &&
      c.input.operation?.name === 'read_file' && c.runtime.sourceVersion === focus.sourceVersion);
    assert(observed?.input.operation.succeeded); assert.equal(observed.input.inspection.archiveRef,
      p.records['tool-detail'].find((d: any) => d.toolCallId === call.id).id);
    assert.deepEqual(observed.input.inspection, { ...inspection,
      archiveRef: p.records['tool-detail'].find((d: any) => d.toolCallId === call.id).id });
  }
  for (const requestIndex of [0, 1, 2, 7, 8, 9]) {
    const body = JSON.parse(p.requestBodies[requestIndex].body);
    assert.deepEqual(body.tools.map((t: any) => t.function.name), ['read_file']);
    assert.deepEqual(body.tools[0].function.parameters, { type: 'object', properties: {}, additionalProperties: false });
    assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'read_file' } });
    assert.equal(body.parallel_tool_calls, false); assert.equal(decisions[requestIndex].selected.kind, 'execution');
  }
  assert.equal(returned.get(calls[5].id).isError, true);
  const refusal = returned.get(calls[5].id).result.content.map((c: any) => c.text).join('\n');
  assert(refusal.includes('尚未完整读取'));
  assert(preparations[6].records.some((r: any) =>
    r.reasons.includes('dependency:read:completion-sourceVersion-mismatch')));
  const actual = (await pin(join(p.project.root, 'game.js'))).toString(); assert.equal(actual, p.changed);
  for (const plan of [p.beforeDrift, p.finalPlan]) for (const step of plan.steps) if (step.status === 'completed') {
    const expected = { id: step.id, action: step.action, target: step.target,
      dependsOn: step.dependsOn || [], expectedEvidence: step.expectedEvidence };
    assert.equal(step.completion.definitionHash, digest(expected));
    const evidence = step.completion.evidence.find((e: any) => e.kind === 'file' && e.ref === 'game.js'); assert(evidence);
    assert.equal(evidence.sourceVersion, step.completion.sourceVersion);
    assert.equal(evidence.environmentVersion, step.completion.environmentVersion);
    if (step.action === 'read') assert(checkpoints.some((c: any) =>
      c.runtime.sourceVersion === evidence.sourceVersion && c.runtime.readCoverage.some((r: any) =>
        r.fileSha256 === evidence.sha256 && r.ranges.length === 1 && r.ranges[0][0] === 0 &&
        r.ranges[0][1] === r.totalChars && r.totalChars === (plan === p.beforeDrift ? p.original : p.changed).length)));
  }
  assert.notEqual(p.beforeDrift.steps[0].completion.sourceVersion, p.finalPlan.steps[0].completion.sourceVersion);
  assert(p.finalPlan.steps.every((s: any) => s.completion.evidence[0].sha256 === sha(p.changed)));
  assert.equal(p.records['agent-goal'][0].status, 'active');
  assert.equal(p.records['goal-completion-candidate'].length, 0);
  assert.equal(p.apiRecords.generation.length, 0); assert.equal(p.apiRecords['perception-job'].length, 0);
  results.push({ input, sha256: sha(await pin(input)), runtime: p.runtime, scenario: p.scenario, requests: 12,
    traceEvents: events.length, replayedDecisions: decisions.length, boundReads: 6,
    edits: 1, refusedStaleCompletion: 1, phasesCalibrated: 2, goalStatus: 'active' });
}
for (const scenario of ['paged', 'source-drift'])
  assert.deepEqual(results.filter(r => r.scenario === scenario).map(r => r.runtime).sort(), ['dist', 'source']);
for (const record of originals.values()) assert.equal(sha(await readFile(record.path)), record.sha256);
await writeFile(resolve(output), JSON.stringify({
  protocol: 'independent-structured-read-audit-v1', verified: true, results,
  originals: [...originals.values()], fixtureAuthored: true, realProviderCalls: 0,
  evaluatedCaseWrites: 0, fullGoalComplete: false, limits: 'Free native protocol fixtures, not real-model autonomy or game fidelity.',
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(output), sha256: sha(await readFile(resolve(output))),
  originals: originals.size, results }));
