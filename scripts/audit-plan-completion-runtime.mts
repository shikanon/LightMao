// Independent builtin-only audit. No production Store, verifier or scheduler imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_EVIDENCE BUILT_EVIDENCE');
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(input: string) {
  const path = resolve(input), bytes = await readFile(path), row = { path, sha256: sha(bytes), bytes: bytes.length };
  if (originals.has(path)) assert.deepEqual(originals.get(path), row);
  originals.set(path, row); return bytes;
}
const text = (result: any) => result.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
const results: any[] = [];
for (const path of inputs) {
  const proof = JSON.parse((await pin(path)).toString());
  assert.equal(proof.protocol, 'native-structured-plan-runtime-v2');
  assert.equal(proof.passed, true); assert.deepEqual(proof.errors, []);
  assert.equal(proof.fixtureAuthored, true); assert.equal(proof.realProviderCalls, 0);
  assert.equal(proof.evaluatedCaseWrites, 0); assert.equal(proof.fullGoalComplete, false);
  assert.equal(proof.count, 8); assert.deepEqual(proof.initial, proof.afterRejected);
  assert.deepEqual(proof.beforeDrift, proof.afterDriftRejected);
  assert.deepEqual(proof.sourceAtStart, proof.sourceAtEnd);
  for (const source of proof.sourceAtEnd) assert.equal(sha(await pin(source.path)), source.sha256);
  for (const [name, expected] of [['agent/local.sqlite', proof.records], ['api/server.sqlite', proof.apiRecords]] as const) {
    const path = join(proof.root, name), db = new DatabaseSync(path, { readOnly: true });
    try {
      for (const [kind, records] of Object.entries(expected)) {
        const rows = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
          .all(kind, proof.owner).map(row => JSON.parse(String(row.data)));
        assert.deepEqual(rows, records, kind);
      }
    } finally { db.close(); }
    await pin(path);
  }
  const payloads = new Map<string, any>(proof.records['trace-payload'].map((p: any) => [p.id, p]));
  const value = (event: any) => {
    const p = payloads.get(event.payloadRef); assert(p);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let traceCount = 0;
  for (const head of proof.records['trace-head']) {
    const events = proof.records['trace-event'].filter((e: any) => e.traceId === head.id)
      .sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of events.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; traceCount++;
      if (event.payloadRef) value(event);
    }
    assert.equal(head.sequence, events.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(traceCount, proof.records['trace-event'].length);
  const events = proof.records['trace-event'];
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(value);
  const preparations = events.filter((e: any) => e.kind === 'goal.request.prepared').map(value);
  assert.equal(preparations.length, 8); assert.equal(decisions.length, 8);
  for (const p of preparations) {
    const { sha256, ...body } = p; assert.equal(digest(body), sha256);
    assert.equal(p.executesTool, false); assert.equal(p.grantsAcceptance, false); assert.equal(p.progressGranted, false);
    for (const operation of ['media-wiring', 'event-result-read', 'motion-result-read', 'audio-coverage-read',
      'structured-native-replay', 'structured-browser-replay', 'browser-replay', 'first-godot-playtest',
      'first-browser-playtest', 'reviewed-execution', 'planned-repair', 'main-file-creation']) {
      const candidate = p.records.find((r: any) => r.facts.operation === operation); assert(candidate, operation);
      assert(['selected', 'deferred', 'unavailable'].includes(candidate.facts.disposition));
      if (candidate.facts.disposition !== 'selected') assert(candidate.reasons.length);
    }
  }
  for (const archived of decisions) {
    const { executesTool, grantsAcceptance, progressGranted, ...decision } = archived;
    assert.equal(executesTool, false); assert.equal(grantsAcceptance, false); assert.equal(progressGranted, false);
    const { sha256, ...body } = decision; assert.equal(digest(body), sha256);
    const { sha256: snapshotSha, ...snapshot } = decision.snapshot; assert.equal(digest(snapshot), snapshotSha);
    assert(preparations.some((p: any) => p.sha256 === snapshot.preparation.sha256));
    const ordered = [...snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
    const first = ordered.find((c: any) => !c.reasons.length);
    assert.deepEqual(decision.selected, first && { kind: first.kind, key: first.key });
    assert.deepEqual(decision.candidates, ordered.map((c: any) => ({ ...c,
      status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
      reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
        : `higher-priority:${first?.kind}:${first?.key}`,
    })));
  }
  assert(preparations[5].records.some((r: any) =>
    r.reasons.includes('dependency:read:completion-sourceVersion-mismatch')));
  assert.equal(decisions[5].snapshot.candidates.find((c: any) => c.kind === 'execution').reasons
    .some((reason: string) => reason.includes('completion-sourceVersion-mismatch')), true);
  const http = events.filter((e: any) => e.kind === 'model.http_request');
  assert.equal(http.length, 8); assert.equal(proof.gatewayWires.length, 8);
  const gateways = [...proof.gatewayWires];
  for (const event of http) {
    const observed = value(event); assert.equal(new URL(observed.endpoint.origin).hostname, '127.0.0.1');
    const index = gateways.findIndex((w: any) => w.sha256 === observed.requestBody.sha256); assert(index >= 0);
    const wire = gateways.splice(index, 1)[0];
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const declared = events.find((e: any) => e.kind === 'model.request' && e.spanId === event.spanId); assert(declared);
    const json = JSON.parse(wire.body);
    assert.deepEqual(value(declared).messages, json.messages); assert.deepEqual(value(declared).tools, json.tools);
  }
  assert.equal(gateways.length, 0);
  const calls: any[] = [];
  for (const wire of proof.requestBodies) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    for (const line of wire.reply.split('\n').filter((line: string) => line.startsWith('data: {')))
      for (const call of JSON.parse(line.slice(6)).choices[0].delta.tool_calls || [])
        calls.push({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) });
  }
  assert.deepEqual(calls.map(c => c.name), ['update_plan', 'read_file', 'update_plan', 'edit_file',
    'update_plan', 'read_file', 'update_plan']);
  const returns = new Map<string, any>();
  for (const detail of proof.records['tool-detail']) {
    const p = proof.records['tool-payload'].find((p: any) => p.id === detail.id); assert(p);
    assert.equal(sha(p.text), detail.sha256); assert.equal(p.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${proof.project.id}\0${detail.runId}\0${detail.toolCallId}`));
    const raw = JSON.parse(p.text), call = calls.find(c => c.id === detail.toolCallId); assert(call);
    assert.equal(detail.name, call.name); assert.equal(raw.isError, detail.isError);
    if (call.name === 'edit_file') {
      assert.equal(raw.arguments.path, 'game.js'); assert.equal(raw.arguments.oldText, call.args.oldText);
      assert.equal(raw.arguments.newText, call.args.newText);
    } else assert.deepEqual(raw.arguments, call.args);
    returns.set(call.id, raw);
    const delivered = proof.requestBodies.find((w: any) => JSON.parse(w.body).messages
      .some((m: any) => m.role === 'tool' && m.tool_call_id === call.id)); assert(delivered);
    const page = JSON.parse(delivered.body).messages.find((m: any) => m.tool_call_id === call.id).content;
    assert(page.includes(detail.id), 'native Main must receive the original archive reference');
    if (detail.isError) assert(page.includes(JSON.parse(text(raw.result)).error));
  }
  assert.equal(returns.size, 7);
  assert.equal(returns.get(calls[0].id).isError, true);
  assert.equal(returns.get(calls[4].id).isError, true);
  assert.match(JSON.parse(text(returns.get(calls[4].id).result)).error, /尚未完整读取/);
  assert.deepEqual(JSON.parse(text(returns.get(calls[2].id).result)), proof.beforeDrift);
  assert.deepEqual(JSON.parse(text(returns.get(calls[6].id).result)), proof.finalPlan);
  const oldText = 'export const feedback = "weak";\n', newText = 'export const feedback = "clear";\n';
  for (const [index, contents] of [[1, oldText], [5, newText]] as const) {
    const result = returns.get(calls[index].id).result, inspection = result.details.inspection;
    assert(text(result).includes(contents.trim())); assert.equal(inspection.path, 'game.js');
    assert.equal(inspection.fileSha256, sha(contents)); assert.equal(inspection.offset, 0);
    assert.equal(inspection.end, contents.length); assert.equal(inspection.totalChars, contents.length);
  }
  for (const checkpoint of proof.records['goal-checkpoint']) {
    const { sha256, ...body } = checkpoint; assert.equal(digest(body), sha256);
    assert.equal(checkpoint.goalId, proof.records['agent-goal'][0].id);
  }
  for (const [plan, fileText] of [[proof.beforeDrift, oldText], [proof.finalPlan, newText]] as const) {
    for (const step of plan.steps.filter((s: any) => s.status === 'completed')) {
      const c = step.completion;
      assert.equal(c.definitionHash, digest({ id: step.id, action: step.action, target: step.target,
        dependsOn: step.dependsOn || [], expectedEvidence: step.expectedEvidence }));
      assert.equal(c.goalId, plan.goalId); assert.equal(c.contractHash, plan.contractHash);
      assert.equal(c.evidence[0].sha256, sha(fileText)); assert.equal(c.evidence[0].sourceVersion, c.sourceVersion);
      assert.equal(c.evidence[0].environmentVersion, c.environmentVersion);
      const checkpoint = proof.records['goal-checkpoint'].find((p: any) => p.runtime.sourceVersion === c.sourceVersion &&
        p.runtime.environmentVersion === c.environmentVersion && p.runtime.readCoverage?.some((r: any) =>
          r.path === 'game.js' && r.fileSha256 === sha(fileText) &&
          r.totalChars === fileText.length && digest(r.ranges) === digest([[0, fileText.length]])));
      assert(checkpoint, 'each receipt must have an immutable checkpoint containing an actual full read');
    }
  }
  assert.notEqual(proof.beforeDrift.steps[0].completion.sourceVersion, proof.finalPlan.steps[0].completion.sourceVersion);
  assert.equal(proof.finalPlan.steps[0].completion.sourceVersion, proof.finalPlan.steps[1].completion.sourceVersion);
  assert.deepEqual(proof.finalPlan.steps[1].dependsOn, ['read']);
  assert.equal((await pin(join(proof.project.root, 'game.js'))).toString(), newText);
  assert.equal(proof.records['goal-completion-candidate'].length, 0);
  assert.equal(proof.apiRecords.generation.length, 0); assert.equal(proof.apiRecords['perception-job'].length, 0);
  assert.equal(proof.records['agent-goal'][0].status, 'active');
  assert.equal(events.filter((e: any) => e.kind === 'goal.action.executed').length, 1);
  results.push({ runtime: proof.runtime, evidence: resolve(path), evidenceSha256: sha(await pin(path)),
    requests: 8, traceEvents: traceCount, replayedDecisions: decisions.length, actualEdits: 1,
    refusedCompletions: 2, currentReads: 2, historicalReceiptPreserved: true,
    driftRecalibrated: true, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['dist', 'source']);
await pin(fileURLToPath(import.meta.url));
for (const p of originals.values()) assert.equal(sha(await readFile(p.path)), p.sha256);
const report = { protocol: 'plan-completion-runtime-audit-v1', at: new Date().toISOString(), results,
  originals: [...originals.values()], fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
  fullGoalComplete: false, passed: true };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output, passed: true, authenticatedOriginals: originals.size, results }));
