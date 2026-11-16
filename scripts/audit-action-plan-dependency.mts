// Independent builtin-only audit; no production resolver/verifier imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 16, 'Usage: audit OUTPUT SIXTEEN_RUNNER_ROOTS');
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(input: string) {
  const path = resolve(input), bytes = await readFile(path), row = { path, sha256: sha(bytes), bytes: bytes.length };
  if (originals.has(path)) assert.deepEqual(originals.get(path), row);
  originals.set(path, row); return bytes;
}
function hashed(v: any) { const { sha256, ...body } = v; assert.equal(digest(body), sha256); return body; }
const definition = (s: any) => digest({ id: s.id, action: s.action, target: s.target,
  dependsOn: s.dependsOn || [], expectedEvidence: s.expectedEvidence });
const results: any[] = [];
for (const root of inputs) {
  const report = JSON.parse((await pin(join(root, 'result.private.json'))).toString());
  const recipe = JSON.parse((await pin(report.recipe)).toString());
  assert.equal(report.protocol, 'action-plan-dependency-run-v1'); assert.equal(report.exitCode, 0); assert(report.passed);
  assert.equal(recipe.protocol, 'action-plan-dependency-recipe-v1');
  assert.equal(report.recipeSha256, sha(await pin(report.recipe)));
  assert.equal(recipe.recipeSha256, sha(await pin(recipe.recipe)));
  let derived = (await pin(recipe.originalPath)).toString();
  assert.equal(sha(derived), recipe.originalSha256);
  for (const r of recipe.replacements) {
    assert.equal(derived.split(r.before).length - 1,
      r.before === 'assert.deepEqual(transition.afterPlan, gatePlan!);' ? 2 : 1);
    derived = derived.replaceAll(r.before, r.after);
  }
  const base = dirname(recipe.originalPath);
  derived = derived.replace(/from '(\.\.?\/[^']+)'/g, (_, p: string) => `from '${resolve(base, p)}'`);
  derived = derived.replace(/new URL\('(\.\.?\/[^']+)'/g,
    (_, p: string) => `new URL('${pathToFileURL(resolve(base, p)).href}'`);
  assert.equal(sha(derived), recipe.derivedSha256);
  assert.equal(sha(await pin(recipe.modulePath)), recipe.emittedSha256);
  await pin(join(root, 'stdout.log')); await pin(join(root, 'stderr.log'));
  const p = JSON.parse((await pin(report.evidence)).toString());
  assert.equal(sha(await pin(report.evidence)), report.evidenceSha256);
  assert.equal(p.protocol, 'native-action-plan-dependency-v1'); assert.equal(p.actionScenario, recipe.scenario);
  assert.equal(p.runtime, report.runtime); assert(p.passed); assert.deepEqual(p.errors, []);
  for (const v of [report, recipe, p]) {
    assert.equal(v.fixtureAuthored, true); assert.equal(v.realProviderCalls, 0);
    assert.equal(v.evaluatedCaseWrites, 0); assert.equal(v.fullGoalComplete, false);
  }
  assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
  for (const r of p.sourceAtEnd) assert.equal(sha(await pin(r.path)), r.sha256);
  const events = p.records['trace-event'], payloads = p.records['trace-payload'];
  const value = (e: any) => {
    assert(e); const r = payloads.find((r: any) => r.id === e.payloadRef); assert(r);
    assert.equal(sha(r.text), r.sha256); assert.equal(r.sha256, e.payloadSha256); return JSON.parse(r.text);
  };
  let authenticatedEvents = 0;
  for (const h of p.records['trace-head']) {
    const rows = events.filter((e: any) => e.traceId === h.id).sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    rows.forEach((e: any, i: number) => {
      const { hash, ...body } = e; assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; if (e.payloadRef) value(e); authenticatedEvents++;
    });
    assert.equal(h.sequence, rows.length); assert.equal(h.lastHash, previous);
  }
  assert.equal(authenticatedEvents, events.length);
  p.records['goal-checkpoint'].forEach(hashed);
  const preparations = events.filter((e: any) => e.kind === 'goal.request.prepared').map(value);
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(value);
  assert.equal(preparations.length, p.wires.length); assert.equal(decisions.length, p.wires.length);
  preparations.forEach(hashed);
  for (const d of decisions) {
    const { executesTool, grantsAcceptance, progressGranted, ...body } = d;
    for (const flag of [executesTool, grantsAcceptance, progressGranted]) assert.equal(flag, false);
    hashed(body); hashed(d.snapshot);
    assert(preparations.some((r: any) => r.sha256 === d.snapshot.preparation.sha256));
    const ordered = [...d.snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
    const first = ordered.find(c => !c.reasons.length);
    assert.deepEqual(d.selected, first && { kind: first.kind, key: first.key });
    assert.deepEqual(d.candidates, ordered.map(c => ({ ...c, status: c.reasons.length ? 'unavailable'
      : c === first ? 'selected' : 'deferred', reason: c.reasons.length ? c.reasons.join(',')
        : c === first ? 'highest-ready-priority' : `higher-priority:${first?.kind}:${first?.key}` })));
    if (d.snapshot.dependencyCalibration) hashed(d.snapshot.dependencyCalibration);
  }
  const http = events.filter((e: any) => e.kind === 'model.http_request'), remaining = [...p.gatewayWires];
  assert.equal(http.length, p.wires.length); assert.equal(remaining.length, p.wires.length);
  for (const e of http) {
    const r = value(e); assert.equal(new URL(r.endpoint.origin).hostname, '127.0.0.1');
    const index = remaining.findIndex((w: any) => w.sha256 === r.requestBody.sha256); assert(index >= 0);
    const w = remaining.splice(index, 1)[0]; assert.equal(sha(w.body), w.sha256);
    assert.equal(Buffer.byteLength(w.body), w.bytes);
    const request = value(events.find((r: any) => r.kind === 'model.request' && r.spanId === e.spanId));
    assert.deepEqual(request.messages, JSON.parse(w.body).messages); assert.deepEqual(request.tools, JSON.parse(w.body).tools);
  }
  assert.equal(remaining.length, 0);
  const calls: any[] = [], returned = new Map<string, any>();
  for (const w of p.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply), w.replySha256);
    for (const line of w.reply.split('\n').filter((s: string) => s.startsWith('data: {')))
      for (const c of JSON.parse(line.slice(6)).choices[0].delta.tool_calls || []) {
        assert(JSON.parse(w.body).tools.some((t: any) => t.function.name === c.function.name));
        calls.push({ id: c.id, name: c.function.name, args: JSON.parse(c.function.arguments) });
      }
  }
  for (const d of p.records['tool-detail']) {
    const payload = p.records['tool-payload'].find((r: any) => r.id === d.id); assert(payload);
    assert.equal(sha(payload.text), d.sha256); assert.equal(payload.text.length, d.payloadChars);
    assert.equal(d.id, sha(`${p.project.id}\0${d.runId}\0${d.toolCallId}`));
    const raw = JSON.parse(payload.text), c = calls.find(c => c.id === d.toolCallId); assert(c);
    assert.deepEqual(raw.receivedArguments || raw.arguments, c.args); assert.equal(d.isError, raw.isError);
    if (raw.receivedArguments) {
      assert.equal(raw.arguments.path, 'index.html'); assert.equal(raw.arguments.expectedSha256, sha(p.dependency.originalHtml));
      assert.equal(raw.arguments.oldText, c.args.oldText); assert.equal(raw.arguments.newText, c.args.newText);
    }
    const delivery = p.wires.find((w: any) => JSON.parse(w.body).messages.some((m: any) => m.tool_call_id === c.id)); assert(delivery);
    assert(JSON.stringify(JSON.parse(delivery.body).messages.find((m: any) => m.tool_call_id === c.id).content).includes(d.id));
    returned.set(c.id, raw);
  }
  assert.equal(returned.size, calls.length);
  for (const w of p.perceptions) { assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply), w.replySha256); }
  const scenario = p.actionScenario, reviewed = scenario.startsWith('reviewed'), unrelated = scenario === 'unrelated';
  const unchanged = scenario.endsWith('unchanged') || unrelated, ambiguous = scenario === 'ambiguous';
  const gate = p.gatePlan, next = gate.steps.find((s: any) => s.id === 'edit'), dep = gate.steps[0], c = dep.completion;
  assert.equal(dep.status, 'completed'); assert.equal(next.status, 'pending'); assert.equal(next.action, 'edit');
  assert.equal(next.target.path, 'index.html'); assert.equal(c.definitionHash, definition(dep));
  assert.equal(c.evidence[0].assessment.score, 62); assert.equal(c.evidence[0].assessment.wholeGameVerified, false);
  const original = p.dependency.original, transition = p.dependency.transitions[0];
  assert.equal(c.evidence[0].ref, original.id); assert.equal(original.status, 'completed');
  assert.equal(transition.original.status, unchanged && !unrelated ? 'completed' : 'failed');
  const record = p.records['visual-assessment'].find((r: any) => r.jobId === original.id);
  const intent = p.records['visual-assessment-intent'].find((r: any) => r.id === record.id); assert(intent);
  assert.equal(intent.inputSha256, original.inputSha256); assert.deepEqual(record.imageProvenance, intent.imageProvenance);
  for (const image of record.imageProvenance) {
    const input = original.inputManifest.find((r: any) => r.id === image.id); assert(input);
    assert.equal(input.kind, 'image'); assert.equal(input.sha256, image.encoded.sha256);
    assert.equal(input.bytes, image.encoded.bytes); assert.equal(input.seconds, image.seconds);
  }
  assert.equal(c.evidence[0].assessment.receiptSha256, digest({ baseline: digest({ record, intent }),
    inputSha256: original.inputSha256, outputSha256: original.outputSha256,
    result: original.result, inputManifest: original.inputManifest }));
  const observations = events.filter((e: any) => e.kind === 'goal.plan_dependencies.calibrated').map(value);
  observations.forEach((r: any) => hashed(r.observation));
  const atDispatch = observations.find((r: any) => r.callId === 'phase-13' && r.stage === 'execution');
  const edit = returned.get('phase-13'); assert(edit); assert.equal(edit.isError, !unchanged);
  const reads = p.effects.slice(transition.effectStart, transition.effectEnd)
    .filter((e: any) => e.method === 'GET' && e.url === '/api/perception/' + original.id);
  const projected = decisions[12], wire = JSON.parse(p.wires[12].body);
  assert.deepEqual(p.projection[0], { turn: 13, ...(reviewed ? { toolChoice: 'required' } : {}),
    tools: wire.tools.map((t: any) => t.function.name) });
  if (reviewed) {
    assert.equal(projected.selected.kind, 'execution'); assert.equal(wire.tool_choice, 'required');
    assert.equal(p.reviewSeed.length, 1);
    const seed = p.reviewSeed[0]; hashed(seed.intent); hashed(seed.proposal);
    assert(seed.nativeReaderDelegated); assert(seed.modelReviewAuthored);
    assert.deepEqual(p.records['goal-review-intent'][0], seed.intent);
    assert.deepEqual(p.records['goal-review-result'][0], seed.proposal);
    assert.equal(seed.proposal.intentHash, seed.intent.sha256); assert.equal(seed.proposal.applied, true);
    assert.equal(projected.snapshot.goal.reviewId, seed.intent.id);
    assert.equal(projected.snapshot.planIntent.stepId, 'edit');
    assert.deepEqual(projected.snapshot.planIntent.expectedEvidence, next.expectedEvidence);
    assert.equal(projected.snapshot.dependencyCalibration.stepId, 'edit');
    assert.equal(projected.snapshot.dependencyCalibration.allowed, true);
    assert(preparations[12].records.some((r: any) => r.facts.operation === 'reviewed-execution' &&
      r.status === 'ready' && r.facts.disposition === 'selected'));
  } else { assert.deepEqual(projected.selected, { kind: 'continue', key: 'continue' }); assert.equal(wire.tool_choice, undefined); }
  if (!unrelated) {
    assert(atDispatch); const o = atDispatch.observation;
    assert.equal(o.stepId, ambiguous ? undefined : 'edit'); assert.equal(o.allowed, unchanged);
    assert.equal(o.action.name, 'edit_file'); assert.deepEqual(o.action.args, { path: 'index.html' });
    assert.equal(o.planRevision, gate.revision);
    const expectedBinding = digest({
      goal: { goalId: gate.goalId, contractHash: gate.contractHash, sourceVersion: c.sourceVersion,
        environmentVersion: c.environmentVersion, status: 'active', runId: p.run.id, projectId: p.project.id, sessionId: p.sessionId },
      plan: { revision: gate.revision, goalId: gate.goalId, contractHash: gate.contractHash,
        projectId: p.project.id, sessionId: p.sessionId,
        steps: gate.steps.map((s: any) => ({ definitionHash: definition(s), status: s.status, completion: s.completion })) },
      ...(ambiguous ? {} : { stepId: 'edit' }), action: o.action,
    });
    assert.equal(o.bindingSha256, expectedBinding);
    if (ambiguous) {
      assert.deepEqual(o.problems, [{ dependencyId: '', reason: 'plan-action-target-ambiguous' }]);
      assert.equal(reads.length, 0); assert.deepEqual(o.dependencies, []);
    } else {
      assert(reads.length >= 1); assert.deepEqual(o.originals, [{ kind: 'visual-assessment', ref: original.id }]);
      const ancestors = scenario === 'transitive-failed' ? [gate.steps[1], dep] : [dep];
      assert.deepEqual(o.dependencies, ancestors.map((s: any) =>
        ({ id: s.id, definitionHash: definition(s), receiptSha256: digest(s.completion) })));
      if (unchanged) assert.deepEqual(o.problems, []);
      else assert.deepEqual(o.problems.filter((r: any) => r.reason !== 'dependency-state-changed-during-read'),
        ancestors.map((s: any) => ({ dependencyId: s.id, reason: 'dependency-original-unavailable' })));
      if (scenario === 'plan-race') {
        assert(o.problems.some((r: any) => r.reason === 'dependency-state-changed-during-read'));
        assert.equal(p.dependency.racePlan.revision, gate.revision + 1);
      }
    }
  } else {
    // Independent no-dependency action has no dependency trace. Its real tool
    // and file mutation prove that unrelated failed ancestry did not block it.
    assert.equal(atDispatch, undefined); assert.equal(reads.length, 0); assert.equal(edit.arguments.path, 'README.md');
  }
  const originalHtml = p.dependency.originalHtml, actualHtml = (await pin(join(p.project.root, 'index.html'))).toString();
  const readme = (await pin(join(p.project.root, 'README.md'))).toString();
  assert.deepEqual((await readdir(p.project.root)).sort(), ['README.md', 'index.html']);
  assert.equal(actualHtml, unchanged && !unrelated
    ? originalHtml.replace('Unbilled phase evidence fixture', 'Dependency released incorrectly') : originalHtml);
  if (unrelated) assert(readme.includes('Independent target actually edited'));
  else assert.equal(c.sourceVersion, digest([{ path: 'README.md', bytes: Buffer.byteLength(readme), sha256: sha(readme) },
    { path: 'index.html', bytes: Buffer.byteLength(originalHtml), sha256: sha(originalHtml) }]));
  if (!unchanged) {
    const broad = returned.get('phase-14'); assert(broad.isError);
    assert.equal(broad.arguments.path, 'index.html');
    assert.equal(p.records['goal-execution-focus'].some((r: any) => r.dispatched), false);
  }
  assert.deepEqual(p.records['agent-plan'][0], scenario === 'plan-race' ? p.dependency.racePlan : gate);
  assert.equal(p.records['agent-goal'][0].status, 'active'); assert.equal(p.records['goal-completion-candidate'].length, 0);
  assert.equal(p.apiRecords.generation.length, 0); assert.equal(p.effects.filter((r: any) => r.method === 'POST').length, 3);
  assert.equal(p.records.playtest[0].status, 'passed'); assert.equal(p.records.playtest[0].inputActions, 2);
  for (const [name, expected] of [['agent/local.sqlite', p.records], ['api/server.sqlite', p.apiRecords]] as const) {
    const path = join(p.root, name), db = new DatabaseSync(path, { readOnly: true });
    try {
      for (const [kind, rows] of Object.entries(expected)) assert.deepEqual(
        db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, p.owner)
          .map(r => JSON.parse(String(r.data))), rows, kind);
    } finally { db.close(); }
    await pin(path);
  }
  results.push({ runtime: p.runtime, scenario, evidence: report.evidence, evidenceSha256: report.evidenceSha256,
    requests: p.wires.length, traceEvents: events.length, replayedDecisions: decisions.length,
    candidateSelected: reviewed, fixtureAuthoredReview: reviewed, ordinaryTargetBound: !reviewed,
    originalGETsAfterProjection: reads.length, originalChangeRefused: !unchanged,
    independentTargetExecuted: unrelated, transitiveOriginalsChecked: scenario === 'transitive-failed',
    planRaceRefused: scenario === 'plan-race', fullGoalComplete: false });
}
const scenarios = ['ordinary-failed', 'ordinary-unchanged', 'reviewed-failed', 'reviewed-unchanged',
  'unrelated', 'ambiguous', 'transitive-failed', 'plan-race'];
assert.deepEqual(results.map(r => `${r.runtime}:${r.scenario}`).sort(),
  ['source', 'dist'].flatMap(runtime => scenarios.map(s => `${runtime}:${s}`)).sort());
await pin(fileURLToPath(import.meta.url));
for (const r of originals.values()) assert.equal(sha(await readFile(r.path)), r.sha256);
await writeFile(output, JSON.stringify({ protocol: 'action-plan-dependency-audit-v1', at: new Date().toISOString(),
  results, originals: [...originals.values()], passed: true, fixtureAuthored: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output, authenticatedOriginals: originals.size, results, passed: true }));
