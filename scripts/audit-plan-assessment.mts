import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_EVIDENCE DIST_EVIDENCE');
const results = [];
for (const path of inputs) {
  const original = await readFile(path), p = JSON.parse(original.toString());
  assert.equal(p.protocol, 'native-plan-assessment-v1'); assert.equal(p.passed, true);
  assert.deepEqual(p.errors, []); assert.equal(p.realProviderCalls, 0);
  assert.equal(p.evaluatedCaseWrites, 0); assert.equal(p.fullGoalComplete, false);
  assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
  for (const pin of p.sourceAtEnd) assert.equal(sha(await readFile(pin.path)), pin.sha256, pin.path);
  const payloads = new Map<string, string>(p.records['trace-payload'].map((v: any) => [v.id, v.text]));
  const events = p.records['trace-event'].sort((a: any, b: any) => a.sequence - b.sequence);
  let previous = '';
  for (const [index, event] of events.entries()) {
    const { hash, ...unsigned } = event;
    assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
    assert.equal(sha(JSON.stringify(unsigned)), hash); previous = hash;
    if (event.payloadRef) assert.equal(sha(payloads.get(event.payloadRef)!), event.payloadSha256);
  }
  const head = p.records['trace-head'][0];
  assert.equal(events.length, head.sequence); assert.equal(previous, head.lastHash);
  const body = (e: any) => JSON.parse(payloads.get(e.payloadRef)!);
  const http = events.filter((e: any) => e.kind === 'model.http_request');
  assert.equal(http.length, 15); assert.equal(p.gatewayWires.length, 15);
  for (const wire of p.gatewayWires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const bound = http.find((e: any) => body(e).requestBody.sha256 === wire.sha256); assert(bound);
    const request = events.find((e: any) => e.kind === 'model.request' && e.spanId === bound.spanId); assert(request);
    const json = JSON.parse(wire.body);
    assert.deepEqual(body(request).messages, json.messages); assert.deepEqual(body(request).tools, json.tools);
  }
  for (const wire of p.wires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
  }
  for (const wire of p.perceptions) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
  }
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(body);
  for (const decision of decisions) assert.equal(arbitrateMainActions(decision.snapshot).sha256, decision.sha256);
  const [frame] = p.framesDone.steps, [score] = p.finalPlan.steps;
  assert.equal(frame.completion.definitionHash, planStepDefinitionHash(frame));
  assert.equal(score.completion.definitionHash, planStepDefinitionHash(score));
  const f = frame.completion.evidence[0], s = score.completion.evidence[0];
  assert.equal(f.assessment.scope, 'sampled-frames'); assert.equal(f.assessment.score, undefined);
  assert.equal(s.assessment.scope, 'sampled-reference-stages'); assert.equal(s.assessment.score, 62);
  for (const e of [f, s]) {
    assert.equal(e.assessment.wholeGameVerified, false);
    assert.equal(e.assessment.referenceId, p.reference.id);
    assert.equal(e.assessment.referenceVersion, p.reference.sha256);
    assert.match(e.assessment.receiptSha256, /^[a-f0-9]{64}$/u);
    assert.equal(e.sourceVersion, p.records.playtest[0].sourceSha256);
  }
  const comparison = p.records['visual-comparison'][0], assessment = p.records['visual-assessment'][0];
  assert.equal(comparison.jobId, f.ref); assert.equal(assessment.jobId, s.ref);
  const scoreResponses = p.effects.filter((e: any) => e.method === 'GET' && e.response)
    .map((e: any) => JSON.parse(e.response)).filter((j: any) => j.id === s.ref && j.status === 'completed');
  assert(scoreResponses.length); assert(scoreResponses.every((j: any) => j.visualScore === 62));
  assert.equal(p.effects.filter((e: any) => e.method === 'POST').length, 3);
  const requiredRefusals = ['frame-cannot-complete-whole-game', 'source-pin', 'original-low-score',
    'reference-pin', 'reference-identity', 'input-drift', 'stage-missing', 'empty-stages', 'intent-race'];
  for (const name of requiredRefusals) assert(p.refusals.some((r: any) => r.name === name), name);
  assert.equal(p.records['agent-goal'][0].status, 'active');
  assert.deepEqual(p.records['agent-goal'][0].runtime.verifiedEvidence, p.baselineGlobalEvidence);
  assert(p.baselineGlobalEvidence.every((e: any) => e.kind !== 'visual-assessment' && e.kind !== 'audio-assessment'));
  assert.equal(p.records.playtest[0].inputActions, 2);
  results.push({ runtime: p.runtime, proofPath: path, proofSha256: sha(original), traceEvents: events.length,
    requests: http.length, replayedDecisions: decisions.length, refusalCases: requiredRefusals.length,
    nativeInputs: 2, originalScore: 62, originalRecordsBound: true, rawGatewayBodiesBound: true,
    currentSourcesVerified: true, phaseEvidencePromoted: false, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['dist', 'source']);
const report = { protocol: 'plan-assessment-calibration-audit-v1', at: new Date().toISOString(),
  results, passed: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report));
