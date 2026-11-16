// Independent audit: builtin modules only, no production verifier/scheduler imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const [output, negativeInput, ...inputs] = process.argv.slice(2);
assert(output && negativeInput && inputs.length === 8,
  'Usage: audit OUTPUT PRE_FIX SOURCE_FAILED BUILT_FAILED SOURCE_LOW BUILT_LOW SOURCE_CHANGED BUILT_CHANGED SOURCE_UNCHANGED BUILT_UNCHANGED');
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(input: string) {
  const path = resolve(input), bytes = await readFile(path), record = { path, bytes: bytes.length, sha256: sha(bytes) };
  if (originals.has(path)) assert.deepEqual(originals.get(path), record);
  originals.set(path, record); return bytes;
}
function hashed(value: any) {
  const { sha256, ...body } = value; assert.equal(digest(body), sha256); return body;
}
const definition = (s: any) => digest({ id: s.id, action: s.action, target: s.target,
  dependsOn: s.dependsOn || [], expectedEvidence: s.expectedEvidence });
async function databases(p: any, negative: boolean) {
  for (const [name, expected] of [['agent/local.sqlite', p.records], ['api/server.sqlite', p.apiRecords]] as const) {
    const path = join(p.root, name), db = new DatabaseSync(path, { readOnly: true });
    try {
      const actual = Object.fromEntries(Object.keys(expected).map(kind => [kind,
        db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
          .all(kind, p.owner).map(r => JSON.parse(String(r.data)))]));
      for (const [kind, values] of Object.entries(expected)) {
        if (negative && name.startsWith('agent') && ['run', 'agent-goal', 'trace-event', 'trace-head', 'trace-payload'].includes(kind))
          continue;
        assert.deepEqual(actual[kind], values, kind);
      }
      if (negative && name.startsWith('agent')) {
        const oldEvents = expected['trace-event'], events = actual['trace-event'];
        assert.deepEqual(events.slice(0, oldEvents.length), oldEvents); assert.equal(events.length, oldEvents.length + 1);
        const end = events.at(-1), { hash, ...body } = end;
        assert.equal(end.kind, 'run.finished'); assert.equal(end.status, 'interrupted');
        assert.equal(end.previousHash, oldEvents.at(-1).hash); assert.equal(digest(body), hash);
        assert.equal(end.sequence, oldEvents.length + 1);
        assert.deepEqual(actual['trace-payload'].slice(0, expected['trace-payload'].length), expected['trace-payload']);
        assert.equal(actual['trace-payload'].length, expected['trace-payload'].length + 1);
        const payload = actual['trace-payload'].at(-1);
        assert.equal(payload.id, end.payloadRef); assert.equal(sha(payload.text), end.payloadSha256);
        assert.equal(payload.sha256, end.payloadSha256); assert.equal(JSON.parse(payload.text).status, 'interrupted');
        assert.equal(actual['trace-head'][0].sequence, end.sequence); assert.equal(actual['trace-head'][0].lastHash, hash);
        const goal = actual['agent-goal'][0], oldGoal = expected['agent-goal'][0];
        for (const key of ['id', 'objective', 'contractHash', 'runtime', 'projectId', 'sessionId', 'acceptanceAnchors'])
          assert.deepEqual(goal[key], oldGoal[key]);
        assert.equal(goal.status, 'interrupted'); assert.equal(goal.revision, oldGoal.revision + 1);
        assert.equal(actual.run[0].status, 'interrupted'); assert.equal(actual.run[0].toolCount, 13);
      }
    } finally { db.close(); }
    await pin(path);
  }
}
function transport(p: any, negative: boolean) {
  const events = p.records['trace-event'];
  const value = (e: any) => {
    const payload = p.records['trace-payload'].find((r: any) => r.id === e.payloadRef); assert(payload);
    assert.equal(sha(payload.text), payload.sha256); assert.equal(payload.sha256, e.payloadSha256);
    return JSON.parse(payload.text);
  };
  let total = 0;
  for (const head of p.records['trace-head']) {
    const rows = events.filter((e: any) => e.traceId === head.id).sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of rows.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous); assert.equal(digest(body), hash);
      previous = hash; if (e.payloadRef) value(e); total++;
    }
    assert.equal(head.sequence, rows.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(total, events.length);
  p.records['goal-checkpoint'].forEach(hashed);
  const preparations = events.filter((e: any) => e.kind === 'goal.request.prepared').map(value);
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(value);
  assert.equal(preparations.length, p.wires.length); assert.equal(decisions.length, p.wires.length);
  preparations.forEach(hashed);
  for (const d of decisions) {
    const { executesTool, grantsAcceptance, progressGranted, ...decision } = d;
    assert.equal(executesTool, false); assert.equal(grantsAcceptance, false); assert.equal(progressGranted, false);
    hashed(decision); hashed(decision.snapshot);
    assert(preparations.some((r: any) => r.sha256 === decision.snapshot.preparation.sha256));
    const ordered = [...decision.snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
    const first = ordered.find(c => !c.reasons.length);
    assert.deepEqual(decision.selected, first && { kind: first.kind, key: first.key });
    assert.deepEqual(decision.candidates, ordered.map(c => ({ ...c,
      status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
      reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
        : `higher-priority:${first?.kind}:${first?.key}` })));
  }
  const http = events.filter((e: any) => e.kind === 'model.http_request'), remaining = [...p.gatewayWires];
  assert.equal(http.length, p.wires.length); assert.equal(remaining.length, http.length);
  for (const e of http) {
    const observed = value(e); assert.equal(new URL(observed.endpoint.origin).hostname, '127.0.0.1');
    const index = remaining.findIndex((w: any) => w.sha256 === observed.requestBody.sha256); assert(index >= 0);
    const wire = remaining.splice(index, 1)[0]; assert.equal(sha(wire.body), wire.sha256);
    assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    const request = value(events.find((r: any) => r.kind === 'model.request' && r.spanId === e.spanId));
    assert.deepEqual(request.tools, JSON.parse(wire.body).tools); assert.deepEqual(request.messages, JSON.parse(wire.body).messages);
  }
  assert.equal(remaining.length, 0);
  const calls: any[] = [];
  for (const [i, wire] of p.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256);
    if (wire.reply === undefined) { assert(negative && i === p.wires.length - 1); continue; }
    assert.equal(sha(wire.reply), wire.replySha256);
    for (const line of wire.reply.split('\n').filter((s: string) => s.startsWith('data: {')))
      for (const c of JSON.parse(line.slice(6)).choices[0].delta.tool_calls || []) {
        assert(JSON.parse(wire.body).tools.some((t: any) => t.function.name === c.function.name));
        calls.push({ id: c.id, name: c.function.name, args: JSON.parse(c.function.arguments) });
      }
  }
  const returned = new Map<string, any>();
  for (const detail of p.records['tool-detail']) {
    const payload = p.records['tool-payload'].find((r: any) => r.id === detail.id); assert(payload);
    assert.equal(sha(payload.text), detail.sha256); assert.equal(payload.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${p.project.id}\0${detail.runId}\0${detail.toolCallId}`));
    const raw = JSON.parse(payload.text), call = calls.find(c => c.id === detail.toolCallId); assert(call);
    assert.equal(detail.name, call.name); assert.equal(raw.isError, detail.isError);
    assert.deepEqual(raw.receivedArguments || raw.arguments, call.args);
    if (raw.receivedArguments) {
      assert.equal(call.name, 'edit_file'); assert.equal(raw.arguments.path, 'index.html');
      assert.equal(raw.arguments.oldText, call.args.oldText); assert.equal(raw.arguments.newText, call.args.newText);
    }
    returned.set(call.id, { raw, text: raw.result.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n') });
  }
  assert.equal(returned.size, calls.length);
  for (const wire of p.perceptions) { assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256); }
  return { events, value, preparations, decisions, calls, returned, total };
}
async function audit(input: string, negative = false) {
  const p = JSON.parse((await pin(input)).toString()), t = transport(p, negative);
  assert.equal(p.protocol, 'native-plan-dependency-freshness-v1'); assert.equal(p.passed, !negative);
  assert.equal(p.fixtureAuthored, true); assert.equal(p.realProviderCalls, 0);
  assert.equal(p.evaluatedCaseWrites, 0); assert.equal(p.fullGoalComplete, false);
  assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
  if (!negative) for (const f of p.sourceAtEnd) assert.equal(sha(await pin(f.path)), f.sha256);
  await databases(p, negative);
  const gate = p.gatePlan, dep = gate.steps[0], completion = dep.completion, evidence = completion.evidence[0];
  assert.equal(completion.definitionHash, definition(dep));
  assert.deepEqual(gate.steps[1].dependsOn, ['observe']); assert.equal(gate.steps[1].action, 'edit');
  assert.equal(evidence.assessment.scope, 'sampled-reference-stages');
  assert.equal(evidence.assessment.wholeGameVerified, false); assert.equal(evidence.assessment.score, 62);
  const original = p.dependency.original, record = p.records['visual-assessment'].find((r: any) => r.jobId === original.id);
  const intent = p.records['visual-assessment-intent'].find((r: any) => r.id === record.id);
  assert.equal(original.status, 'completed'); assert.equal(original.visualScore, 62);
  assert.equal(original.requestId, record.id); assert.equal(original.id, evidence.ref);
  assert.equal(original.sourceVersion, completion.sourceVersion); assert.equal(original.referenceVersion, p.reference.sha256);
  assert.equal(original.sessionId, p.sessionId); assert.equal(original.runId, p.run.id); assert.equal(original.projectId, p.project.id);
  assert.equal(intent.inputSha256, original.inputSha256);
  assert.deepEqual(record.imageProvenance, intent.imageProvenance); assert.deepEqual(record.coverage, intent.coverage);
  for (const image of record.imageProvenance) {
    const actual = original.inputManifest.find((r: any) => r.id === image.id); assert(actual);
    assert.equal(actual.kind, 'image'); assert.equal(actual.sha256, image.encoded.sha256);
    assert.equal(actual.bytes, image.encoded.bytes); assert.equal(actual.seconds, image.seconds);
  }
  assert.equal(evidence.assessment.receiptSha256, digest({ baseline: digest({ record, intent }),
    inputSha256: original.inputSha256, outputSha256: original.outputSha256,
    result: original.result, inputManifest: original.inputManifest }));
  assert(p.perceptions.some((w: any) => sha(JSON.parse(w.reply).choices[0].message.content) === original.outputSha256));
  const transition = p.dependency.transitions[0], edit = t.returned.get('phase-13'); assert(edit);
  const reads = p.effects.slice(transition.effectStart, transition.effectEnd)
    .filter((r: any) => r.method === 'GET' && r.url === '/api/perception/' + original.id);
  const read = t.returned.get('phase-11'); assert(read && !read.raw.isError);
  const originalHtml = read.text.split('<file_contents untrusted="true">\n')[1].split('\n</file_contents>')[0];
  assert.equal(sha(originalHtml), read.raw.result.details.inspection.fileSha256);
  assert.equal(read.raw.result.details.inspection.end, originalHtml.length);
  assert.deepEqual((await readdir(p.project.root)).sort(), ['README.md', 'index.html']);
  const readme = await pin(join(p.project.root, 'README.md')), actualHtml = (await pin(join(p.project.root, 'index.html'))).toString();
  assert.equal(digest([{ path: 'README.md', bytes: readme.length, sha256: sha(readme) },
    { path: 'index.html', bytes: Buffer.byteLength(originalHtml), sha256: sha(originalHtml) }]), completion.sourceVersion);
  if (negative) {
    assert.equal(p.errors.length, 1); assert.match(p.errors[0], /regular expression/);
    assert.equal(transition.original.status, 'failed'); assert.equal(reads.length, 0);
    assert.equal(edit.raw.isError, false);
    assert.equal(actualHtml, originalHtml.replace(edit.raw.arguments.oldText, edit.raw.arguments.newText));
    assert.equal(JSON.parse(edit.text).previousSha256, sha(originalHtml)); assert.equal(JSON.parse(edit.text).sha256, sha(actualHtml));
    assert(t.events.some((e: any) => e.kind === 'goal.action.calibrated' && e.status === 'ready' && t.value(e).callId === 'phase-13'));
    assert.equal(p.apiRecords['perception-job'].find((r: any) => r.id === original.id).status, 'failed');
    return { path: resolve(input), sha256: sha(await pin(input)), requests: p.wires.length, traceEvents: t.total,
      failedOriginalReleasedEdit: true, originalGETSkipped: true, finalResponseUnsealed: true, shutdownSuffixAuthenticated: true };
  }
  const scenario = p.dependency.scenario, unchanged = scenario === 'unchanged';
  assert.deepEqual(p.errors, []);
  // The transition closes on the next wire: refusal preserves the source,
  // so that wire's preparation rereads the original too. A successful edit
  // invalidates the old source binding and its next preparation does no GET.
  assert.equal(reads.length, unchanged ? 1 : 2);
  const { ownerId: _owner, key: _lookup, ...publicOriginal } = transition.original;
  for (const read of reads) {
    assert.equal(read.status, 200); assert.deepEqual(JSON.parse(read.response), publicOriginal);
  }
  assert.deepEqual(p.records['agent-plan'][0], gate);
  const observations = t.events.filter((e: any) => e.kind === 'goal.plan_dependencies.calibrated').map(t.value);
  for (const row of observations) {
    const o = row.observation; hashed(o);
    assert.equal(o.runId, p.run.id); assert.equal(o.stepId, 'edit'); assert.equal(o.planRevision, gate.revision);
    assert.equal(o.grantsAcceptance, false); assert.equal(o.executesTool, false); assert.equal(o.progressGranted, false);
    assert.deepEqual(o.dependencies, [{ id: dep.id, definitionHash: definition(dep), receiptSha256: digest(completion) }]);
  }
  const atDispatch = observations.find((r: any) => r.stage === 'execution' && r.callId === 'phase-13'); assert(atDispatch);
  const expectedBinding = digest({
    goal: { goalId: gate.goalId, contractHash: gate.contractHash,
      sourceVersion: completion.sourceVersion, environmentVersion: completion.environmentVersion,
      status: 'active', runId: p.run.id, projectId: p.project.id, sessionId: p.sessionId },
    plan: { revision: gate.revision, goalId: gate.goalId, contractHash: gate.contractHash,
      projectId: p.project.id, sessionId: p.sessionId,
      steps: gate.steps.map((s: any) => ({ definitionHash: definition(s), status: s.status, completion: s.completion })) },
    stepId: 'edit',
  });
  assert.equal(atDispatch.observation.bindingSha256, expectedBinding);
  const projected = t.decisions[12].snapshot;
  assert.equal(projected.dependencyCalibration.bindingSha256, expectedBinding);
  assert.equal(projected.dependencyCalibration.allowed, true);
  assert.equal(projected.planIntent.stepId, 'edit'); assert.deepEqual(projected.planIntent.dependsOn, ['observe']);
  assert.equal(atDispatch.observation.allowed, unchanged); assert.equal(edit.raw.isError, !unchanged);
  assert.deepEqual(atDispatch.observation.originals, [{ kind: 'visual-assessment', ref: original.id }]);
  if (unchanged) {
    assert.deepEqual(atDispatch.observation.problems, []);
    assert.equal(actualHtml, originalHtml.replace(edit.raw.arguments.oldText, edit.raw.arguments.newText));
    assert.equal(JSON.parse(edit.text).previousSha256, sha(originalHtml)); assert.equal(JSON.parse(edit.text).sha256, sha(actualHtml));
  } else {
    const reason = scenario === 'failed' ? 'dependency-original-unavailable'
      : scenario === 'low-score' ? 'dependency-original-no-longer-satisfies-target' : 'dependency-original-changed';
    assert.equal(transition.original.sourceVersion, original.sourceVersion);
    assert.equal(transition.original.inputSha256, original.inputSha256);
    assert.deepEqual(transition.original.inputManifest, original.inputManifest);
    if (scenario === 'failed') assert.equal(transition.original.status, 'failed');
    else {
      assert.equal(transition.original.status, 'completed');
      assert.equal(transition.original.outputSha256, digest(transition.original.result));
      if (scenario === 'low-score') assert.equal(transition.original.visualScore, 40);
      else {
        assert.equal(transition.original.visualScore, 62);
        assert.notEqual(transition.original.outputSha256, original.outputSha256);
      }
    }
    assert.deepEqual(atDispatch.observation.problems, [{ dependencyId: 'observe', reason }]);
    assert.match(edit.text, /执行前依赖校准失败/); assert.equal(actualHtml, originalHtml);
    const broad = t.returned.get('phase-14'); assert(broad?.raw.isError); assert.match(broad.text, /执行前依赖校准失败/);
    assert(t.preparations.at(-1).records.some((r: any) => r.reasons.includes('dependency:observe:' + reason)));
    assert.equal(p.records['goal-execution-focus'][0].dispatched, undefined);
    assert.deepEqual(p.records['agent-goal'][0].runtime.verifiedEvidence, p.baselineGlobalEvidence);
  }
  assert.equal(p.records['agent-goal'][0].status, 'active'); assert.equal(p.records['goal-completion-candidate'].length, 0);
  assert.equal(p.records.playtest[0].status, 'passed'); assert.equal(p.records.playtest[0].inputActions, 2);
  assert.equal(p.apiRecords.generation.length, 0); assert.equal(p.effects.filter((r: any) => r.method === 'POST').length, 3);
  return { runtime: p.runtime, scenario, path: resolve(input), sha256: sha(await pin(input)), requests: p.wires.length,
    traceEvents: t.total, replayedDecisions: t.decisions.length, freshOriginalReadBeforeDispatch: true,
    originalReadsAcrossDispatchAndNextPreparation: reads.length, currentDispatchBindingVerified: true,
    refusedFocusedAndBroadEditing: !unchanged, originalUnchangedReleasesEditing: unchanged, fullGoalComplete: false };
}
const results: any[] = [];
for (const input of inputs) results.push(await audit(input));
assert.deepEqual(results.map(r => `${r.runtime}:${r.scenario}`).sort(), [
  'dist:failed', 'source:failed', 'dist:low-score', 'source:low-score',
  'dist:output-change', 'source:output-change', 'dist:unchanged', 'source:unchanged',
].sort());
const reproduced = await audit(negativeInput, true);
await pin(fileURLToPath(import.meta.url));
for (const p of originals.values()) assert.equal(sha(await readFile(p.path)), p.sha256);
await writeFile(output, JSON.stringify({ protocol: 'plan-dependency-freshness-audit-v1', at: new Date().toISOString(),
  results, reproduced, originals: [...originals.values()], passed: true, fixtureAuthored: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output, results, reproduced, authenticatedOriginals: originals.size, passed: true }));
