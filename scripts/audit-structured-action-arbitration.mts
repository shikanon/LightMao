import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { verifyMainPreparation } from '../apps/agent/main-request-preparation.ts';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_EVIDENCE DIST_EVIDENCE');
const results = [];
for (const path of inputs) {
  const bytes = await readFile(path), proof = JSON.parse(bytes.toString());
  assert.equal(proof.passed, true); assert.equal(proof.realProviderCalls, 0);
  assert.deepEqual(proof.errors, []); assert.equal(proof.fullGoalComplete, false);
  assert.deepEqual(proof.initial, proof.afterRejected);
  assert.deepEqual(proof.sourceAtStart, proof.sourceAtEnd);
  for (const pin of proof.sourceAtEnd) assert.equal(sha(await readFile(pin.path)), pin.sha256, pin.path);
  const payloads = new Map<string, string>(proof.records['trace-payload'].map((p: any) => [p.id, p.text]));
  const events = proof.records['trace-event'].sort((a: any, b: any) => a.sequence - b.sequence);
  const head = proof.records['trace-head'][0];
  let previous = '';
  for (const [index, event] of events.entries()) {
    const { hash, ...unsigned } = event;
    assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
    assert.equal(sha(JSON.stringify(unsigned)), hash); previous = hash;
    if (event.payloadRef) assert.equal(sha(payloads.get(event.payloadRef)!), event.payloadSha256);
  }
  assert.equal(events.length, head.sequence); assert.equal(previous, head.lastHash);
  const body = (event: any) => JSON.parse(payloads.get(event.payloadRef)!);
  const http = events.filter((e: any) => e.kind === 'model.http_request');
  assert.equal(http.length, 6); assert.equal(proof.gatewayWires.length, 6);
  for (const wire of proof.gatewayWires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const request = http.find((e: any) => body(e).requestBody.sha256 === wire.sha256);
    assert(request, 'Original gateway body must bind to same-span HTTP observation');
    const declared = events.find((e: any) => e.kind === 'model.request' && e.spanId === request.spanId);
    assert(declared);
    const json = JSON.parse(wire.body);
    assert.deepEqual(body(declared).messages, json.messages);
    assert.deepEqual(body(declared).tools, json.tools);
  }
  for (const wire of proof.requestBodies) assert.equal(sha(wire.body), wire.sha256);
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(body);
  const preparations = events.filter((e: any) => e.kind === 'goal.request.prepared').map(body);
  assert.equal(preparations.length, 6);
  for (const preparation of preparations) {
    verifyMainPreparation(preparation, preparation.runId);
    assert.equal(preparation.executesTool, false);
    assert.equal(preparation.grantsAcceptance, false); assert.equal(preparation.progressGranted, false);
    for (const stage of ['context', 'source-deliveries', 'intake', 'disposition', 'integration', 'asset', 'execution'])
      assert(preparation.records.some((r: any) => r.stage === stage), `Missing preparation stage ${stage}`);
    if (proof.sourceAtEnd.some((p: any) => p.path === 'apps/agent/main-request-playtest-observation.ts'))
      assert(preparation.records.some((r: any) => r.stage === 'playtest-observation' &&
        r.status === 'absent' && r.reasons.includes('playtest-policy-not-active')));
    if (proof.sourceAtEnd.some((p: any) => p.path === 'apps/agent/main-request-execution-candidates.ts')) {
      for (const operation of ['media-wiring', 'browser-replay', 'first-godot-playtest',
        'first-browser-playtest', 'reviewed-execution', 'planned-repair', 'main-file-creation']) {
        const candidate = preparation.records.find((r: any) => r.stage === 'execution' && r.facts.operation === operation);
        assert(candidate, `Missing internal execution candidate ${operation}`);
        assert(['selected', 'deferred', 'unavailable'].includes(candidate.facts.disposition));
        if (candidate.facts.disposition !== 'selected') assert(candidate.reasons.length);
      }
    }
  }
  assert(decisions.length >= 6);
  for (const decision of decisions) {
    assert.equal(arbitrateMainActions(decision.snapshot).sha256, decision.sha256);
    assert.equal(decision.progressGranted, false);
    assert(preparations.some((p: any) => p.sha256 === decision.snapshot.preparation.sha256));
    assert(decision.candidates.find((c: any) => c.kind === 'integration').reasons
      .includes('source-deliveries:task-missing'));
    assert(decision.candidates.find((c: any) => c.kind === 'asset').reasons
      .includes('asset:source-delivery-missing'));
  }
  assert(decisions.some((d: any) => d.selected.kind === 'execution' &&
    d.snapshot.planIntent.origin === 'structured' && d.snapshot.planIntent.action === 'edit'));
  const actual = events.filter((e: any) => e.kind === 'goal.action.executed');
  assert.equal(actual.length, 1); assert.equal(body(actual[0]).executesTool, true);
  assert.equal(proof.records['tool-detail'].filter((t: any) => t.name === 'edit_file').length, 1);
  const [read, edit] = proof.finalPlan.steps;
  assert.equal(read.status, 'completed'); assert.equal(edit.status, 'completed');
  assert.deepEqual(edit.dependsOn, [read.id]);
  assert.notEqual(read.completion.sourceVersion, edit.completion.sourceVersion);
  assert.equal(read.completion.evidence[0].sha256, sha('export const feedback = "weak";\n'));
  assert.equal(edit.completion.evidence[0].sha256, sha('export const feedback = "clear";\n'));
  assert.equal(proof.records['agent-goal'][0].status, 'active');
  results.push({ runtime: proof.runtime, proofPath: path, proofSha256: sha(bytes), requests: 6,
    traceEvents: events.length, replayedDecisions: decisions.length, actualEdits: 1,
    preparationSnapshots: preparations.length, preparationReasonsBound: true,
    executionCandidatesBound: proof.sourceAtEnd.some((p: any) => p.path === 'apps/agent/main-request-execution-candidates.ts'),
    playtestObservationBound: proof.sourceAtEnd.some((p: any) => p.path === 'apps/agent/main-request-playtest-observation.ts'),
    unchangedRejectedPlan: true, hashChainVerified: true, gatewayBodiesBound: true,
    currentSourcesVerified: true, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['dist', 'source']);
const report = { protocol: 'structured-action-arbitration-audit-v1', at: new Date().toISOString(),
  results, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, passed: true };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report));
