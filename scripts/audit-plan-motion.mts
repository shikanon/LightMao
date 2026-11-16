import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { planStepDefinitionHash, planEvidenceMatches, planTargetEvidenceMatches } from '../apps/agent/structured-plan.ts';
import { matchesVideoObservationReceipt } from '../apps/agent/video-observation.ts';
import { videoMotionAssessmentSchema } from '../packages/shared/video-motion-review.ts';
import { inspectEvidenceMp4 } from '../packages/shared/video-evidence.ts';
import { motionPlanAddress } from '../apps/agent/motion-plan-address.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_EVIDENCE DIST_EVIDENCE');
const results = [];
for (const path of inputs) {
  const original = await readFile(path), p = JSON.parse(original.toString());
  assert.equal(p.protocol, 'native-plan-motion-v1'); assert.equal(p.passed, true); assert.deepEqual(p.errors, []);
  assert.equal(p.realProviderCalls, 0); assert.equal(p.evaluatedCaseWrites, 0); assert.equal(p.fullGoalComplete, false);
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
  const head = p.records['trace-head'][0]; assert.equal(events.length, head.sequence); assert.equal(previous, head.lastHash);
  const body = (e: any) => JSON.parse(payloads.get(e.payloadRef)!);
  const http = events.filter((e: any) => e.kind === 'model.http_request');
  assert.equal(http.length, p.wires.length); assert.equal(p.gatewayWires.length, http.length);
  for (const wire of p.gatewayWires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const bound = http.find((e: any) => body(e).requestBody.sha256 === wire.sha256); assert(bound);
    const request = events.find((e: any) => e.kind === 'model.request' && e.spanId === bound.spanId); assert(request);
    const json = JSON.parse(wire.body); assert.deepEqual(body(request).messages, json.messages);
    assert.deepEqual(body(request).tools, json.tools);
  }
  for (const wire of [...p.wires, ...p.perceptions]) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
  }
  const responseCall = (wire: any) => wire.reply.split('\n')
    .filter((line: string) => line.startsWith('data: {'))
    .flatMap((line: string) => JSON.parse(line.slice(6)).choices[0].delta.tool_calls || [])
    .map((call: any) => ({ id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments) }));
  assert.equal(p.consumedMessages?.length, 6);
  for (const consumed of p.consumedMessages) {
    const wire = p.wires.find((w: any) => w.sha256 === consumed.requestSha256); assert(wire);
    const message = JSON.parse(wire.body).messages.find((m: any) =>
      m.role === 'tool' && m.tool_call_id === consumed.toolCallId); assert(message);
    const messageText = typeof message.content === 'string' ? message.content
      : message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');
    assert.equal(sha(messageText), consumed.messageSha256);
    const previous = p.wires[p.wires.indexOf(wire) - 1]; assert(previous);
    const priorCall = responseCall(previous).find((c: any) => c.id === consumed.toolCallId); assert(priorCall);
    if (consumed.origin === 'playtest') {
      assert.equal(priorCall.name, 'run_browser_playtest');
      assert(messageText.includes(consumed.playtestId + ' · passed'));
      assert.equal(consumed.playtestId, p.records.playtest[0].id);
      continue;
    }
    const addressLine = messageText.split('\n').find((line: string) => line.startsWith('motionPlanAddress='));
    assert(addressLine); assert.deepEqual(JSON.parse(addressLine.slice('motionPlanAddress='.length)), consumed.address);
    const ref = consumed.address.expectedEvidence[0].ref;
    const intent = p.records['video-observation-intent'].find((i: any) => i.jobId === ref); assert(intent);
    assert.deepEqual(consumed.address, motionPlanAddress(intent)); assert.equal(consumed.address.grantsAcceptance, false);
    if (consumed.origin === 'submission') {
      assert.equal(priorCall.name, 'inspect_playtest_capture'); assert.equal(priorCall.arguments.videoReview, 'motion');
      const call = responseCall(wire)[0]; assert.equal(call.name, 'get_perception_result');
      assert.equal(call.arguments.jobId, ref);
    } else {
      assert.equal(consumed.origin, 'read'); assert.equal(priorCall.name, 'get_perception_result');
      assert.equal(priorCall.arguments.jobId, ref);
      const call = responseCall(wire)[0]; assert.equal(call.name, 'update_plan');
      assert.deepEqual(call.arguments.steps[0].target, consumed.address.target);
      assert.equal(call.arguments.steps[0].expectedEvidence[0].ref, ref);
      const detail = p.records['tool-detail'].find((d: any) => d.toolCallId === consumed.toolCallId); assert(detail);
      const payload = p.records['tool-payload'].find((v: any) => v.id === detail.id); assert(payload);
      assert.equal(sha(payload.text), detail.sha256);
      const rawResult = JSON.parse(JSON.parse(payload.text).result.content[0].text);
      assert(!('videoObservationIntent' in rawResult));
      assert(matchesVideoObservationReceipt(rawResult, intent));
      assert.deepEqual(rawResult.motionPlanAddress, consumed.address);
    }
  }
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(body);
  for (const decision of decisions) assert.equal(arbitrateMainActions(decision.snapshot).sha256, decision.sha256);
  assert.equal(p.consumedFocus?.length, 1);
  for (const consumed of p.consumedFocus) {
    const wire = p.wires.find((w: any) => w.sha256 === consumed.requestSha256); assert(wire);
    const json = JSON.parse(wire.body), focus = consumed.focus, binding = focus.resultRead;
    const system = json.messages.find((m: any) => m.role === 'system' &&
      typeof m.content === 'string' && sha(m.content) === consumed.systemSha256); assert(system);
    assert(system.content.split('\n').includes(JSON.stringify(focus)));
    const intent = p.records['video-observation-intent'].find((i: any) => i.jobId === binding.jobId); assert(intent);
    assert.deepEqual(focus.target, motionPlanAddress(intent)!.target);
    assert.deepEqual(focus.next, { tool: 'get_perception_result', parameters: { jobId: intent.jobId } });
    assert.equal(binding.intentId, intent.id); assert.equal(binding.inputSha256, intent.inputSha256);
    assert.equal(binding.contextSha256, sha(JSON.stringify(intent.videoMotionReview)));
    assert.equal(binding.goalId, p.records['agent-goal'][0].id);
    assert.equal(binding.contractHash, p.records['agent-goal'][0].contractHash);
    assert.equal(binding.environmentVersion, p.records['agent-goal'][0].runtime.environmentVersion);
    assert.equal(binding.definitionHash, planStepDefinitionHash(p.diagnosticPlan.steps[0]));
    assert.equal(binding.stepId, p.diagnosticPlan.steps[0].id);
    assert.equal(focus.executesTool, false); assert.equal(focus.grantsAcceptance, false);
    assert.equal(focus.progressGranted, false);
    assert.deepEqual(json.tool_choice, { type: 'function', function: { name: 'get_perception_result' } });
    assert.equal(json.tools.length, 1);
    assert.equal(json.tools[0].function.name, focus.next.tool);
    assert.deepEqual(json.tools[0].function.parameters, { type: 'object',
      properties: { jobId: { type: 'string', enum: [intent.jobId] } }, required: ['jobId'], additionalProperties: false });
    const call = responseCall(wire)[0]; assert.equal(call.name, focus.next.tool);
    assert.deepEqual(call.arguments, focus.next.parameters);
    const selected = events.filter((e: any) => e.kind === 'goal.execution_focus.selected' &&
      body(e).key === focus.key); assert.equal(selected.length, 1);
    assert.deepEqual(body(selected[0]).resultRead, binding);
    const decision = decisions.find((d: any) => d.selected?.key === focus.key); assert(decision);
    assert.equal(decision.selected.kind, 'execution');
    assert.equal(decision.snapshot.planIntent.stepId, binding.stepId);
    assert.equal(decision.snapshot.planRevision, focus.planRevision);
    const prepared = decision.snapshot.preparation.records.find((r: any) =>
      r.facts.operation === 'motion-result-read' && r.facts.key === focus.key); assert(prepared);
    assert.equal(prepared.status, 'ready'); assert.equal(prepared.facts.disposition, 'selected');
    assert.deepEqual(prepared.reasons, []);
    assert(decision.candidates.every((c: any) => c.reason.length && ['selected', 'deferred', 'unavailable'].includes(c.status)));
    assert(decision.candidates.some((c: any) => c.kind === 'continue' && c.status === 'deferred'));
    const claim = p.records['goal-execution-focus'].find((c: any) => c.id === focus.key); assert(claim?.dispatched);
    assert.deepEqual(claim.resultRead, binding);
    assert(events.some((e: any) => e.kind === 'goal.action.observed' &&
      body(e).key === focus.key && body(e).stage === 'claim' && body(e).outcome === 'ready' &&
      body(e).reason === 'atomic-claim-recorded'));
    const calibrated = events.filter((e: any) => e.kind === 'goal.action.calibrated' &&
      body(e).key === focus.key); assert.equal(calibrated.length, 1);
    assert.equal(calibrated[0].status, 'ready'); assert.equal(body(calibrated[0]).outcome, 'ready');
    assert.equal(body(calibrated[0]).callId, call.id);
    const fresh = arbitrateMainActions(body(calibrated[0]).observed);
    assert.equal(fresh.sha256, body(calibrated[0]).observedDecisionSha256);
    assert.equal(fresh.snapshot.sha256, body(calibrated[0]).observedSnapshotSha256);
    assert.equal(fresh.selected?.key, focus.key);
    const executed = events.filter((e: any) => e.kind === 'goal.action.executed' &&
      body(e).key === focus.key); assert.equal(executed.length, 1);
    assert.equal(body(executed[0]).decisionSha256, decision.sha256);
    assert.equal(body(executed[0]).toolCallId, call.id); assert.equal(executed[0].status, 'observed');
    assert.equal(body(executed[0]).sourceBefore, focus.sourceVersion);
    assert.equal(body(executed[0]).sourceAfter, focus.sourceVersion);
    const detail = p.records['tool-detail'].find((d: any) => d.toolCallId === call.id); assert(detail);
    assert.equal(detail.name, call.name); assert.equal(executed[0].toolDetailRef, detail.id);
    const payload = p.records['tool-payload'].find((v: any) => v.id === detail.id); assert(payload);
    assert.equal(sha(payload.text), detail.sha256);
    assert(matchesVideoObservationReceipt(JSON.parse(JSON.parse(payload.text).result.content[0].text), intent));
    // Same in-progress plan on the following turn must explain the claim, then
    // restore ordinary tools so Main can submit host calibration rather than GET again.
    assert(decisions.some((d: any) => d.snapshot.preparation?.records.some((r: any) =>
      r.facts.operation === 'motion-result-read' && r.facts.key === focus.key &&
      r.reasons.includes('claim-already-recorded'))));
    const nextWire = p.wires[p.wires.indexOf(wire) + 1]; assert(nextWire);
    assert.equal(responseCall(nextWire)[0].name, 'update_plan');
  }
  for (const plan of [p.diagnosticPlan, p.matchedPlan]) {
    const s = plan.steps[0], e = s.completion.evidence[0];
    assert.equal(s.completion.definitionHash, planStepDefinitionHash(s));
    assert(planEvidenceMatches(s.expectedEvidence[0], e)); assert(planTargetEvidenceMatches(s, e));
    const intent = p.records['video-observation-intent'].find((i: any) => i.jobId === e.ref); assert(intent);
    const jobs = p.effects.filter((f: any) => f.method === 'GET' && !f.tamperMode && f.response)
      .map((f: any) => JSON.parse(f.response)).filter((j: any) => j.id === e.ref && j.status === 'completed');
    assert(jobs.length);
    const job = jobs[0]; assert(matchesVideoObservationReceipt(job, intent));
    assert.equal(e.assessment.scope, 'sampled-visible-phases-only'); assert.equal(e.assessment.wholeGameVerified, false);
    assert.equal(e.assessment.motion.contextSha256, sha(JSON.stringify(intent.videoMotionReview)));
    assert(videoMotionAssessmentSchema.safeParse(e.assessment.motion).success);
    const canonical = (row: any) => { const { ownerId: _, ...value } = row; return value; };
    const stored = canonical(p.records.playtest.find((j: any) => j.id === intent.playtestId));
    const reference = canonical(p.records['reference-media'].find((r: any) => r.id === intent.referenceId));
    const baseline = sha(JSON.stringify({ intent, playtest: stored, reference }));
    assert.equal(e.assessment.receiptSha256, sha(JSON.stringify({ baseline, inputSha256: job.inputSha256,
      outputSha256: job.outputSha256, result: job.result, inputManifest: job.inputManifest })));
    assert.equal(e.sourceVersion, stored.sourceSha256);
    const projection = e.assessment.motion, review = job.result.videoMotionReview;
    assert.equal(projection.decision, review.decision); assert.equal(projection.correspondence, review.correspondence.status);
    assert.equal(projection.uncertaintiesCount, review.uncertainties.length);
    assert.deepEqual(projection.criteria, review.criteria.map((c: any) => ({ criterion: c.criterion, status: c.status,
      actualVisiblePhases: c.actual.filter((s: any) => s.visibility === 'visible').map((s: any) => s.phase),
      referenceVisiblePhases: c.reference.filter((s: any) => s.visibility === 'visible').map((s: any) => s.phase) })));
    const post = p.effects.find((f: any) => f.method === 'POST' && f.request.requestId === intent.requestId); assert(post);
    assert.deepEqual(post.request.videoMotionReview, intent.videoMotionReview);
    assert.equal(sha(JSON.stringify({ ...post.request, requestId: undefined })), job.inputSha256);
    for (const video of post.request.videos) {
      const bytes = Buffer.from(video.data, 'base64'), m = job.inputManifest.find((m: any) => m.id === video.id);
      assert(m); assert.equal(sha(bytes), m.sha256); assert.equal(bytes.length, m.bytes);
      const measured = inspectEvidenceMp4(bytes);
      assert.equal(measured.frameCount, m.video.frameCount);
      assert.equal(sha(JSON.stringify(measured.frameSeconds)), m.video.timelineSha256);
      const folder = join(p.root, 'agent', 'video-observations', p.owner);
      const receipts = await Promise.all((await readdir(folder)).filter(f => f.endsWith('.json'))
        .map(async f => JSON.parse(await readFile(join(folder, f), 'utf8'))));
      const context = intent.videoMotionReview[video.id === 'actual-video' ? 'actual' : 'reference'];
      const receipt = receipts.find(r => r.manifestSha256 === context.windowManifestSha256); assert(receipt);
      const { manifestSha256, ...body } = receipt;
      assert.equal(sha(JSON.stringify(body)), manifestSha256);
      assert.equal(sha(await readFile(join(folder, receipt.id + '.mp4'))), m.sha256);
      assert.equal(receipt.sourceSha256, context.originalSha256);
      assert.equal(receipt.sourceFrameSeconds.length, measured.frameCount);
      assert(receipt.sourceFrameSeconds.every((t: number, i: number) =>
        Math.abs(t - receipt.offsetSeconds - measured.frameSeconds[i]) <= .00002));
    }
    const model = p.perceptions.find((w: any) =>
      JSON.parse(JSON.parse(w.body).messages.at(-1).content[0].text).videoMotionReview?.actual.sha256 ===
      intent.videoMotionReview.actual.sha256); assert(model);
    const prompt = JSON.parse(JSON.parse(model.body).messages.at(-1).content[0].text);
    assert.deepEqual(prompt.videoMotionReview, intent.videoMotionReview);
    assert.equal(sha(JSON.parse(model.reply).choices[0].message.content), job.outputSha256);
  }
  assert.equal(p.diagnosticPlan.steps[0].completion.evidence[0].assessment.motion.decision, 'revise');
  assert.equal(p.matchedPlan.steps[0].completion.evidence[0].assessment.motion.decision, 'matched');
  const required = ['ordinary-not-motion', 'revise-not-matched', 'unsampled-impact', 'different-window-context',
    'global-boundary', 'wrong-binding', 'wrong-manifest', 'unknown', 'missing-verdict', 'out-of-window',
    'intent-race', 'sealed-window-bytes', 'source-pin', 'reference-pin'];
  for (const name of required) assert(p.refusals.some((r: any) => r.name === name), name);
  assert.equal(p.effects.filter((e: any) => e.method === 'POST').length, 3);
  assert.equal(p.records.playtest[0].inputActions, 1); assert.equal(p.records['agent-goal'][0].status, 'active');
  assert.deepEqual(p.records['agent-goal'][0].runtime.verifiedEvidence, p.baselineGlobalEvidence);
  assert(p.baselineGlobalEvidence.every((e: any) => e.kind !== 'motion-assessment'));
  results.push({ runtime: p.runtime, proofPath: path, proofSha256: sha(original), traceEvents: events.length,
    requests: http.length, replayedDecisions: decisions.length, refusalCases: required.length,
    nativeInputs: 1, originalVerdictsBound: true, originalInputOutputBound: true, rawGatewayBodiesBound: true,
    consumedMotionAddresses: 5, focusedOriginalReads: 1, focusDecisionClaimExecutionBound: true,
    sameJobReadNotRepeatedByHost: true, originalAddressMessageBytesBound: true, noStoreDerivedMainPins: true,
    currentSourcesVerified: true, phaseEvidencePromoted: false, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['dist', 'source']);
await writeFile(output, JSON.stringify({ protocol: 'plan-motion-calibration-audit-v1', at: new Date().toISOString(),
  results, passed: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ output, results, passed: true }));
