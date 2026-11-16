// Builtin-only audit: no production verifier, Store or scheduler imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const [output, sourceInput, builtInput, negativeInput] = process.argv.slice(2);
assert(output && sourceInput && builtInput && negativeInput,
  'Usage: audit OUTPUT SOURCE_EVIDENCE BUILT_EVIDENCE PRE_FIX_EVIDENCE');
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(input: string) {
  const path = resolve(input), bytes = await readFile(path), row = { path, sha256: sha(bytes), bytes: bytes.length };
  if (originals.has(path)) assert.deepEqual(originals.get(path), row);
  originals.set(path, row); return bytes;
}
async function database(p: any, name: string, expected: any, shutdown = false) {
  const path = join(p.root, name), db = new DatabaseSync(path, { readOnly: true });
  try {
    const actual = Object.fromEntries(Object.keys(expected).map(kind => [kind,
      db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
        .all(kind, p.owner).map(r => JSON.parse(String(r.data)))]));
    for (const [kind, records] of Object.entries(expected))
      if (!shutdown || !['agent-goal', 'run', 'trace-event', 'trace-head', 'trace-payload'].includes(kind))
        assert.deepEqual(actual[kind], records, kind);
    if (shutdown) {
      // The failed fixture sealed its evidence before app.close interrupted
      // the still-running Main. Authenticate the exact immutable prefix and
      // the sole terminal suffix instead of rewriting that original evidence.
      const events = actual['trace-event'], original = expected['trace-event'];
      assert.deepEqual(events.slice(0, original.length), original); assert.equal(events.length, original.length + 1);
      const end = events.at(-1), { hash, ...body } = end;
      assert.equal(end.kind, 'run.finished'); assert.equal(end.status, 'interrupted');
      assert.equal(end.previousHash, original.at(-1).hash); assert.equal(end.sequence, original.length + 1);
      assert.equal(digest(body), hash);
      assert.deepEqual(actual['trace-payload'].slice(0, expected['trace-payload'].length), expected['trace-payload']);
      assert.equal(actual['trace-payload'].length, expected['trace-payload'].length + 1);
      const payload = actual['trace-payload'].at(-1);
      assert.equal(payload.id, end.payloadRef); assert.equal(sha(payload.text), end.payloadSha256);
      assert.equal(payload.sha256, end.payloadSha256); assert.equal(JSON.parse(payload.text).status, 'interrupted');
      assert.equal(actual['trace-head'][0].sequence, end.sequence);
      assert.equal(actual['trace-head'][0].lastHash, hash);
      const oldGoal = expected['agent-goal'][0], goal = actual['agent-goal'][0];
      for (const key of ['id', 'objective', 'projectId', 'sessionId', 'contractHash', 'runtime', 'evidence', 'acceptanceAnchors'])
        assert.deepEqual(goal[key], oldGoal[key], key);
      assert.equal(oldGoal.status, 'active'); assert.equal(goal.status, 'interrupted');
      assert.equal(goal.revision, oldGoal.revision + 1); assert.equal(goal.lastRunId, oldGoal.currentRunId);
      const oldRun = expected.run[0], run = actual.run[0];
      for (const key of ['id', 'ownerId', 'goalId', 'projectId', 'sessionId', 'prompt', 'referenceIds', 'startedAt'])
        assert.deepEqual(run[key], oldRun[key], key);
      assert.equal(run.status, 'interrupted'); assert.equal(run.toolCount, 12); assert.equal(run.toolErrorCount, 0);
    }
  } finally { db.close(); }
  await pin(path);
}
const definition = (s: any) => digest({ id: s.id, action: s.action, target: s.target,
  dependsOn: s.dependsOn || [], expectedEvidence: s.expectedEvidence });
const toolText = (result: any) => result.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
function transport(p: any, requests: number, unfinishedLastResponse = false) {
  const events = p.records['trace-event'], payloads = new Map<string, any>(
    p.records['trace-payload'].map((r: any) => [r.id, r]));
  const value = (e: any) => {
    const payload = payloads.get(e.payloadRef); assert(payload);
    assert.equal(sha(payload.text), payload.sha256); assert.equal(payload.sha256, e.payloadSha256);
    return JSON.parse(payload.text);
  };
  let total = 0;
  for (const head of p.records['trace-head']) {
    const rows = events.filter((e: any) => e.traceId === head.id).sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of rows.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; total++;
      if (e.payloadRef) value(e);
    }
    assert.equal(head.sequence, rows.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(total, events.length);
  const preparations = events.filter((e: any) => e.kind === 'goal.request.prepared').map(value);
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(value);
  assert.equal(preparations.length, requests); assert.equal(decisions.length, requests);
  for (const p of preparations) {
    const { sha256, ...body } = p; assert.equal(digest(body), sha256);
    assert.equal(p.executesTool, false); assert.equal(p.grantsAcceptance, false); assert.equal(p.progressGranted, false);
    for (const r of p.records.filter((r: any) => r.stage === 'execution'))
      if (r.facts.disposition !== 'selected') assert(r.reasons.length);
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
        : `higher-priority:${first?.kind}:${first?.key}` })));
  }
  const http = events.filter((e: any) => e.kind === 'model.http_request');
  assert.equal(http.length, requests); assert.equal(p.gatewayWires.length, requests);
  const gateways = [...p.gatewayWires];
  for (const e of http) {
    const observed = value(e); assert.equal(new URL(observed.endpoint.origin).hostname, '127.0.0.1');
    const index = gateways.findIndex((w: any) => w.sha256 === observed.requestBody.sha256); assert(index >= 0);
    const wire = gateways.splice(index, 1)[0];
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const request = events.find((r: any) => r.kind === 'model.request' && r.spanId === e.spanId); assert(request);
    assert.deepEqual(value(request).messages, JSON.parse(wire.body).messages);
    assert.deepEqual(value(request).tools, JSON.parse(wire.body).tools);
  }
  assert.equal(gateways.length, 0);
  const calls: any[] = [];
  for (const [i, wire] of p.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256);
    if (wire.reply === undefined) {
      assert(unfinishedLastResponse && i === requests - 1 && wire.replySha256 === undefined);
      continue;
    }
    assert.equal(sha(wire.reply), wire.replySha256);
    const body = JSON.parse(wire.body);
    for (const line of wire.reply.split('\n').filter((line: string) => line.startsWith('data: {')))
      for (const call of JSON.parse(line.slice(6)).choices[0].delta.tool_calls || []) {
        assert(body.tools.some((t: any) => t.function.name === call.function.name));
        calls.push({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) });
      }
  }
  for (const wire of p.perceptions) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
  }
  const returned = new Map<string, any>();
  for (const detail of p.records['tool-detail']) {
    const payload = p.records['tool-payload'].find((r: any) => r.id === detail.id); assert(payload);
    assert.equal(sha(payload.text), detail.sha256); assert.equal(payload.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${p.project.id}\0${detail.runId}\0${detail.toolCallId}`));
    const raw = JSON.parse(payload.text), call = calls.find(c => c.id === detail.toolCallId); assert(call);
    assert.equal(detail.name, call.name); assert.equal(raw.isError, detail.isError);
    assert.deepEqual(raw.arguments, call.args);
    returned.set(call.id, { raw, detail, output: JSON.parse(toolText(raw.result)) });
    const delivery = p.wires.find((w: any) => JSON.parse(w.body).messages
      .some((m: any) => m.role === 'tool' && m.tool_call_id === call.id)); assert(delivery);
    assert(JSON.stringify(JSON.parse(delivery.body).messages.find((m: any) => m.tool_call_id === call.id).content)
      .includes(detail.id));
  }
  assert.equal(returned.size, calls.length);
  for (const checkpoint of p.records['goal-checkpoint']) {
    const { sha256, ...body } = checkpoint; assert.equal(digest(body), sha256);
  }
  return { calls, returned, total, decisions: decisions.length };
}
function originalFields(original: any, actual: any) {
  for (const key of ['id', 'requestId', 'projectId', 'sessionId', 'runId', 'status', 'purpose',
    'sourceVersion', 'referenceVersion', 'inputSha256', 'outputSha256', 'inputManifest', 'result', 'visualScore'])
    assert.deepEqual(actual[key], original[key], key);
}
function receipt(p: any, plan: any, job: any) {
  const s = plan.steps[0], c = s.completion, e = c.evidence[0], a = e.assessment;
  assert.equal(c.definitionHash, definition(s)); assert.equal(c.goalId, plan.goalId);
  assert.equal(c.contractHash, plan.contractHash);
  assert.equal(c.sourceVersion, p.records.playtest[0].sourceSha256);
  assert.equal(e.sourceVersion, c.sourceVersion); assert.equal(e.environmentVersion, c.environmentVersion);
  assert.equal(e.kind, 'visual-assessment'); assert.equal(e.ref, job.id); assert.equal(e.sha256, c.sourceVersion);
  assert.equal(a.scope, 'sampled-reference-stages'); assert.equal(a.wholeGameVerified, false);
  assert.equal(a.referenceId, p.reference.id); assert.equal(a.referenceVersion, p.reference.sha256);
  assert.equal(a.score, job.visualScore); assert(a.score >= s.expectedEvidence[0].minScore);
  assert.equal(job.status, 'completed'); assert.equal(job.purpose, 'score');
  assert.equal(job.projectId, p.project.id); assert.equal(job.sessionId, p.sessionId);
  assert.equal(job.runId, p.run.id); assert.equal(job.sourceVersion, c.sourceVersion);
  assert.equal(job.referenceVersion, p.reference.sha256);
  const record = p.records['visual-assessment'].find((r: any) => r.jobId === job.id); assert(record);
  const intent = p.records['visual-assessment-intent'].find((r: any) => r.id === record.id); assert(intent);
  assert.equal(job.requestId, record.id);
  assert.equal(record.sourceSha256, c.sourceVersion); assert.equal(record.referenceSha256, p.reference.sha256);
  assert.deepEqual(record.coverage, intent.coverage); assert.deepEqual(record.imageProvenance, intent.imageProvenance);
  assert.deepEqual(record.referenceStages, intent.referenceStages);
  assert.equal(record.imageProvenance.length, job.inputManifest.length);
  assert.equal(new Set(job.inputManifest.map((r: any) => r.id)).size, job.inputManifest.length);
  for (const image of record.imageProvenance) {
    const actual = job.inputManifest.find((r: any) => r.id === image.id); assert(actual);
    assert.equal(actual.kind, 'image'); assert.equal(actual.sha256, image.encoded.sha256);
    assert.equal(actual.bytes, image.encoded.bytes); assert.equal(actual.seconds, image.seconds);
  }
  assert.deepEqual([...new Set(record.referenceStages.selected.map((r: any) => r.stage))].sort(),
    ['combat', 'lineup', 'result']);
  for (const stage of record.referenceStages.selected)
    assert(job.inputManifest.some((r: any) => r.id === 'reference-' + stage.frameId));
  assert.equal(a.receiptSha256, digest({ baseline: digest({ record, intent }),
    inputSha256: job.inputSha256, outputSha256: job.outputSha256,
    result: job.result, inputManifest: job.inputManifest }));
}
const results: any[] = [];
for (const input of [sourceInput, builtInput]) {
  const p = JSON.parse((await pin(input)).toString());
  assert.equal(p.protocol, 'native-plan-original-freshness-v1'); assert.equal(p.passed, true);
  assert.deepEqual(p.errors, []); assert.equal(p.fixtureAuthored, true);
  assert.equal(p.realProviderCalls, 0); assert.equal(p.evaluatedCaseWrites, 0); assert.equal(p.fullGoalComplete, false);
  assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
  for (const source of p.sourceAtEnd) assert.equal(sha(await pin(source.path)), source.sha256);
  await database(p, 'agent/local.sqlite', p.records); await database(p, 'api/server.sqlite', p.apiRecords);
  const t = transport(p, 16);
  assert.deepEqual(t.calls.map(c => c.name), ['load_capabilities', 'run_browser_playtest',
    'analyze_reference', 'get_perception_result', 'evaluate_game_visuals', 'get_perception_result',
    'update_plan', 'update_plan', 'evaluate_game_visuals', 'get_perception_result',
    'update_plan', 'update_plan', 'update_plan', 'update_plan', 'update_plan']);
  const transitions = p.freshness.transitions;
  assert.deepEqual(transitions.map((r: any) => r.name), ['initial-gate', 'same-original-failed',
    'same-original-below-gate', 'same-original-new-output', 'same-original-unchanged-output']);
  const scores = [62, 62, 40, 62, 62];
  for (const [i, transition] of transitions.entries()) {
    const call = t.calls.find(c => c.id === 'phase-' + transition.turn); assert(call);
    assert.deepEqual(call.args, transition.args);
    const returned = t.returned.get(call.id); assert(returned);
    const originals = p.effects.slice(transition.effectStart, transition.effectEnd)
      .filter((r: any) => r.method === 'GET' && r.status === 200 &&
        r.url === '/api/perception/' + transition.original.id).map((r: any) => JSON.parse(r.response));
    assert.equal(originals.length, 1, 'every completed submission must GET its same original task');
    const job = originals[0]; originalFields(transition.original, job);
    assert.equal(job.id, p.freshness.original.id); assert.equal(job.visualScore, scores[i]);
    assert.equal(call.args.steps[0].expectedEvidence[0].minScore, 60);
    if (i === 1 || i === 2) {
      assert.equal(returned.raw.isError, true); assert.deepEqual(transition.beforePlan, transition.afterPlan);
      assert.equal(definition(transition.beforePlan.steps[0]), definition(call.args.steps[0]));
      assert.equal(job.sourceVersion, transition.beforePlan.steps[0].completion.sourceVersion);
      assert.match(returned.output.error, i === 1 ? /未完成|不符/ : /范围、参考、评分/);
    } else {
      assert.equal(returned.raw.isError, false); assert.deepEqual(returned.output, transition.afterPlan);
      receipt(p, transition.afterPlan, job);
    }
  }
  assert.deepEqual(transitions[1].afterPlan, p.gatePlan);
  assert.deepEqual(transitions[2].afterPlan, p.gatePlan);
  assert.deepEqual(transitions[3].afterPlan, p.changedPlan);
  assert.equal(definition(p.gatePlan.steps[0]), definition(p.changedPlan.steps[0]));
  assert.equal(p.gatePlan.steps[0].completion.sourceVersion, p.changedPlan.steps[0].completion.sourceVersion);
  assert.equal(p.gatePlan.steps[0].completion.environmentVersion, p.changedPlan.steps[0].completion.environmentVersion);
  assert.notEqual(p.gatePlan.steps[0].completion.evidence[0].assessment.receiptSha256,
    p.changedPlan.steps[0].completion.evidence[0].assessment.receiptSha256);
  assert.deepEqual(transitions[4].afterPlan.steps[0].completion, p.changedPlan.steps[0].completion);
  assert.deepEqual(p.records['agent-plan'][0], transitions[4].afterPlan);
  assert(p.perceptions.some((wire: any) => sha(JSON.parse(wire.reply).choices[0].message.content) ===
    p.freshness.original.outputSha256), 'initial output must bind the original upstream body');
  assert.equal(p.freshness.changed.outputSha256, digest(p.freshness.changed.result));
  assert.deepEqual(p.apiRecords['perception-job'].find((r: any) => r.id === p.freshness.changed.id), p.freshness.changed);
  assert.deepEqual((await readdir(p.project.root)).sort(), ['README.md', 'index.html']);
  const manifest = [];
  for (const path of ['README.md', 'index.html']) {
    const bytes = await pin(join(p.project.root, path)); manifest.push({ path, bytes: bytes.length, sha256: sha(bytes) });
  }
  assert.equal(digest(manifest), p.records.playtest[0].sourceSha256);
  assert.equal(p.records.playtest[0].status, 'passed'); assert.equal(p.records.playtest[0].inputActions, 2);
  assert.equal(p.apiRecords.generation.length, 0); assert.equal(p.apiRecords['perception-job'].length, 3);
  assert.equal(p.effects.filter((r: any) => r.method === 'POST').length, 3);
  assert.equal(p.records['goal-completion-candidate'].length, 0); assert.equal(p.records['agent-goal'][0].status, 'active');
  assert.deepEqual(p.records['agent-goal'][0].runtime.verifiedEvidence, p.baselineGlobalEvidence);
  assert(p.baselineGlobalEvidence.every((r: any) => r.kind !== 'visual-assessment'));
  results.push({ runtime: p.runtime, path: resolve(input), sha256: sha(await pin(input)), requests: 16,
    traceEvents: t.total, replayedDecisions: t.decisions, originalTaskReads: 5,
    sameRuntimeRefusals: 2, changedReceiptVerified: true, unchangedReceiptPreserved: true,
    nativeInputs: 2, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['dist', 'source']);
// Pre-fix proof authenticates the old failure using its own transport/SQLite.
// Its source pins are historical and intentionally not claimed as current.
const negative = JSON.parse((await pin(negativeInput)).toString());
assert.equal(negative.protocol, 'native-plan-original-freshness-v1'); assert.equal(negative.passed, false);
assert.equal(negative.fixtureAuthored, true); assert.equal(negative.realProviderCalls, 0);
assert.equal(negative.evaluatedCaseWrites, 0); assert.equal(negative.fullGoalComplete, false);
await database(negative, 'agent/local.sqlite', negative.records, true);
await database(negative, 'api/server.sqlite', negative.apiRecords);
assert.equal(negative.errors.length, 1); assert.match(negative.errors[0], /AssertionError.*regular expression/su);
const before = transport(negative, 13, true), transition = negative.freshness.transitions[1];
assert.equal(transition.original.status, 'failed');
const wronglyAccepted = before.returned.get('phase-12'); assert(wronglyAccepted);
assert.equal(wronglyAccepted.raw.isError, false);
assert.deepEqual(wronglyAccepted.output.steps[0].completion, negative.gatePlan.steps[0].completion);
assert.equal(negative.effects.slice(transition.effectStart).filter((r: any) =>
  r.method === 'GET' && r.url === '/api/perception/' + transition.original.id).length, 0);
assert.equal(negative.apiRecords['perception-job'].find((r: any) => r.id === transition.original.id).status, 'failed');
const reproduced = { path: resolve(negativeInput), sha256: sha(await pin(negativeInput)),
  requests: 13, traceEvents: before.total, failedOriginalAccepted: true, originalGETSkipped: true,
  historicalSourcePinsOnly: true, finalRequestResponseUnsealed: true, shutdownSuffixAuthenticated: true };
await pin(fileURLToPath(import.meta.url));
for (const original of originals.values()) assert.equal(sha(await readFile(original.path)), original.sha256);
await writeFile(output, JSON.stringify({ protocol: 'plan-original-freshness-audit-v1', at: new Date().toISOString(),
  results, reproduced, originals: [...originals.values()], fixtureAuthored: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false, passed: true }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output, results, reproduced, authenticatedOriginals: originals.size, passed: true }));
