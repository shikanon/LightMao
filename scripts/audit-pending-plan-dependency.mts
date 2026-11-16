// Independent builtin-only audit of the pending ordinary-tool regression.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length === 2, 'Usage: audit OUTPUT SOURCE_RUNNER_ROOT BUILT_RUNNER_ROOT');
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function pin(input: string) {
  const path = resolve(input), bytes = await readFile(path), row = { path, sha256: sha(bytes), bytes: bytes.length };
  if (originals.has(path)) assert.deepEqual(originals.get(path), row);
  originals.set(path, row); return bytes;
}
function hashed(v: any) {
  const { sha256, ...body } = v; assert.equal(digest(body), sha256); return body;
}
const results: any[] = [];
for (const input of inputs) {
  const report = JSON.parse((await pin(join(input, 'result.private.json'))).toString());
  const recipe = JSON.parse((await pin(report.recipe)).toString());
  assert.equal(report.protocol, 'pending-dependency-native-reproduction-v1');
  assert.equal(report.exitCode, 1); assert.equal(report.fixtureAssertionPassed, false);
  assert.equal(sha(await pin(report.recipe)), report.recipeSha256);
  assert.equal(sha(await pin(recipe.recipe)), recipe.recipeSha256);
  const original = (await pin(recipe.originalPath)).toString();
  assert.equal(sha(original), recipe.originalSha256);
  assert.equal(sha(await pin(recipe.modulePath)), recipe.emittedSha256);
  let derived = original;
  for (const r of recipe.replacements) {
    assert.equal(derived.split(r.before).length, 2); derived = derived.replace(r.before, r.after);
  }
  const base = dirname(recipe.originalPath);
  derived = derived.replace(/from '(\.\.?\/[^']+)'/g, (_, path: string) => `from '${resolve(base, path)}'`);
  derived = derived.replace(/new URL\('(\.\.?\/[^']+)'/g,
    (_, path: string) => `new URL('${pathToFileURL(resolve(base, path)).href}'`);
  assert.equal(sha(derived), recipe.derivedSha256);
  assert.equal(recipe.replacements[0].before,
    "status: 'in_progress', target: { path: 'index.html' }, dependsOn: ['observe'],");
  assert.equal(recipe.replacements[0].after,
    "status: 'pending', target: { path: 'index.html' }, dependsOn: ['observe'],");
  await pin(join(input, 'stdout.log')); await pin(join(input, 'stderr.log'));
  const p = JSON.parse((await pin(report.evidence)).toString());
  assert.equal(sha(await pin(report.evidence)), report.evidenceSha256);
  assert.equal(p.protocol, 'native-plan-pending-dependency-v1'); assert.equal(p.passed, false);
  for (const v of [report, recipe, p]) {
    assert.equal(v.fixtureAuthored, true); assert.equal(v.realProviderCalls, 0);
    assert.equal(v.evaluatedCaseWrites, 0); assert.equal(v.fullGoalComplete, false);
  }
  assert.equal(p.errors.length, 1); assert.match(p.errors[0], /regular expression/);
  assert.equal(p.wires.length, 14); assert.deepEqual(p.sourceAtStart, p.sourceAtEnd);
  for (const s of p.sourceAtEnd) assert.equal(sha(await pin(s.path)), s.sha256);
  assert(p.sourceAtEnd.some((s: any) => s.path === recipe.modulePath && s.sha256 === recipe.emittedSha256));
  const events = p.records['trace-event'], payloads = p.records['trace-payload'];
  const value = (e: any) => {
    assert(e); const p = payloads.find((r: any) => r.id === e.payloadRef); assert(p);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, e.payloadSha256);
    return JSON.parse(p.text);
  };
  for (const h of p.records['trace-head']) {
    const rows = events.filter((e: any) => e.traceId === h.id).sort((a: any, b: any) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of rows.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; if (e.payloadRef) value(e);
    }
    assert.equal(h.sequence, rows.length); assert.equal(h.lastHash, previous);
  }
  const preparations = events.filter((e: any) => e.kind === 'goal.request.prepared').map(value);
  const decisions = events.filter((e: any) => e.kind === 'goal.action.arbitrated').map(value);
  assert.equal(preparations.length, 14); assert.equal(decisions.length, 14);
  preparations.forEach(hashed); p.records['goal-checkpoint'].forEach(hashed);
  for (const d of decisions) {
    const { executesTool, grantsAcceptance, progressGranted, ...body } = d;
    assert.equal(executesTool, false); assert.equal(grantsAcceptance, false); assert.equal(progressGranted, false);
    hashed(body); hashed(d.snapshot);
    assert(preparations.some((r: any) => r.sha256 === d.snapshot.preparation.sha256));
    const ordered = [...d.snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
    const first = ordered.find(c => !c.reasons.length);
    assert.deepEqual(d.selected, first && { kind: first.kind, key: first.key });
    assert.deepEqual(d.candidates, ordered.map(c => ({ ...c,
      status: c.reasons.length ? 'unavailable' : c === first ? 'selected' : 'deferred',
      reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
        : `higher-priority:${first?.kind}:${first?.key}` })));
  }
  const http = events.filter((e: any) => e.kind === 'model.http_request'), remaining = [...p.gatewayWires];
  assert.equal(http.length, 14); assert.equal(remaining.length, 14);
  for (const e of http) {
    const r = value(e); assert.equal(new URL(r.endpoint.origin).hostname, '127.0.0.1');
    const index = remaining.findIndex((w: any) => w.sha256 === r.requestBody.sha256); assert(index >= 0);
    const w = remaining.splice(index, 1)[0];
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    const request = value(events.find((r: any) => r.kind === 'model.request' && r.spanId === e.spanId));
    assert.deepEqual(request.messages, JSON.parse(w.body).messages); assert.deepEqual(request.tools, JSON.parse(w.body).tools);
  }
  assert.equal(remaining.length, 0);
  const calls: any[] = [], returned = new Map<string, any>();
  for (const [i, w] of p.wires.entries()) {
    assert.equal(sha(w.body), w.sha256);
    if (w.reply === undefined) { assert.equal(i, 13); continue; }
    assert.equal(sha(w.reply), w.replySha256);
    for (const line of w.reply.split('\n').filter((s: string) => s.startsWith('data: {')))
      for (const c of JSON.parse(line.slice(6)).choices[0].delta.tool_calls || []) {
        assert(JSON.parse(w.body).tools.some((t: any) => t.function.name === c.function.name));
        calls.push({ id: c.id, name: c.function.name, args: JSON.parse(c.function.arguments) });
      }
  }
  for (const d of p.records['tool-detail']) {
    const raw = p.records['tool-payload'].find((r: any) => r.id === d.id); assert(raw);
    assert.equal(sha(raw.text), d.sha256); assert.equal(raw.text.length, d.payloadChars);
    assert.equal(d.id, sha(`${p.project.id}\0${d.runId}\0${d.toolCallId}`));
    const r = JSON.parse(raw.text), c = calls.find(c => c.id === d.toolCallId); assert(c);
    assert.deepEqual(r.arguments, c.args); assert.equal(d.name, c.name); assert.equal(d.isError, r.isError);
    const delivery = p.wires.find((w: any) => JSON.parse(w.body).messages.some((m: any) => m.tool_call_id === c.id)); assert(delivery);
    assert(JSON.stringify(JSON.parse(delivery.body).messages.find((m: any) => m.tool_call_id === c.id).content).includes(d.id));
    returned.set(c.id, r);
  }
  assert.equal(calls.length, 13); assert.equal(returned.size, 13);
  for (const w of p.perceptions) { assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply), w.replySha256); }
  const gate = p.gatePlan, dep = gate.steps[0], next = gate.steps[1], c = dep.completion;
  assert.equal(dep.status, 'completed'); assert.equal(next.status, 'pending'); assert.equal(next.action, 'edit');
  assert.equal(next.target.path, 'index.html'); assert.deepEqual(next.dependsOn, ['observe']);
  assert.equal(c.definitionHash, digest({ id: dep.id, action: dep.action, target: dep.target,
    dependsOn: dep.dependsOn || [], expectedEvidence: dep.expectedEvidence }));
  assert.equal(dep.expectedEvidence[0].minScore, 60); assert.equal(c.evidence[0].assessment.score, 62);
  assert.equal(c.evidence[0].assessment.wholeGameVerified, false); assert.deepEqual(p.records['agent-plan'][0], gate);
  const projected = decisions[12]; assert.deepEqual(projected.selected, { kind: 'continue', key: 'continue' });
  assert.equal(projected.snapshot.planIntent, undefined);
  const calibration = projected.snapshot.dependencyCalibration; hashed(calibration);
  assert.equal(calibration.allowed, true); assert.equal(calibration.stepId, undefined);
  assert.deepEqual(calibration.dependencies, []); assert.deepEqual(calibration.originals, []);
  assert.deepEqual(calibration.problems, []);
  assert.equal(events.filter((e: any) => e.kind === 'goal.plan_dependencies.calibrated').length, 0);
  const wire = JSON.parse(p.wires[12].body); assert.equal(wire.tool_choice, undefined);
  assert.deepEqual(p.pendingProjection[0], { turn: 13, tools: wire.tools.map((t: any) => t.function.name) });
  const transition = p.dependency.transitions[0], originalJob = p.dependency.original;
  assert.equal(originalJob.status, 'completed'); assert.equal(transition.original.status, 'failed');
  for (const key of ['id', 'inputSha256', 'outputSha256', 'sourceVersion', 'referenceVersion', 'inputManifest', 'result'])
    assert.deepEqual(transition.original[key], originalJob[key]);
  assert.equal(c.evidence[0].ref, originalJob.id);
  assert.equal(p.effects.slice(transition.effectStart).filter((r: any) =>
    r.method === 'GET' && r.url === '/api/perception/' + originalJob.id).length, 0);
  const edit = returned.get('phase-13'); assert.equal(edit.isError, false);
  assert.equal(edit.arguments.path, 'index.html'); assert.equal(edit.arguments.expectedSha256, sha(p.dependency.originalHtml));
  assert.deepEqual((await readdir(p.project.root)).sort(), ['README.md', 'index.html']);
  const actual = (await pin(join(p.project.root, 'index.html'))).toString();
  assert.equal(actual, p.dependency.originalHtml.replace(edit.arguments.oldText, edit.arguments.newText));
  const readme = await pin(join(p.project.root, 'README.md'));
  assert.equal(c.sourceVersion, digest([{ path: 'README.md', bytes: readme.length, sha256: sha(readme) },
    { path: 'index.html', bytes: Buffer.byteLength(p.dependency.originalHtml), sha256: sha(p.dependency.originalHtml) }]));
  const editText = edit.result.content.filter((r: any) => r.type === 'text').map((r: any) => r.text).join('\n');
  assert.equal(JSON.parse(editText).previousSha256, sha(p.dependency.originalHtml));
  assert.equal(JSON.parse(editText).sha256, sha(actual));
  for (const [name, expected] of [['agent/local.sqlite', p.records], ['api/server.sqlite', p.apiRecords]] as const) {
    const dbPath = join(p.root, name), db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = Object.fromEntries(Object.keys(expected).map(kind => [kind,
        db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
          .all(kind, p.owner).map(r => JSON.parse(String(r.data)))]));
      for (const [kind, records] of Object.entries(expected))
        if (!name.startsWith('agent') || !['run', 'agent-goal', 'trace-event', 'trace-head', 'trace-payload'].includes(kind))
          assert.deepEqual(rows[kind], records);
      if (name.startsWith('agent')) {
        assert.deepEqual(rows['trace-event'].slice(0, events.length), events);
        assert.equal(rows['trace-event'].length, events.length + 1);
        const end = rows['trace-event'].at(-1), { hash, ...body } = end;
        assert.equal(end.kind, 'run.finished'); assert.equal(end.status, 'interrupted');
        assert.equal(end.sequence, events.length + 1); assert.equal(end.previousHash, events.at(-1).hash);
        assert.equal(digest(body), hash);
        assert.deepEqual(rows['trace-payload'].slice(0, payloads.length), payloads);
        assert.equal(rows['trace-payload'].length, payloads.length + 1);
        const payload = rows['trace-payload'].at(-1); assert.equal(payload.id, end.payloadRef);
        assert.equal(sha(payload.text), end.payloadSha256); assert.equal(payload.sha256, end.payloadSha256);
        assert.equal(JSON.parse(payload.text).status, 'interrupted');
        assert.equal(rows['trace-head'][0].sequence, end.sequence); assert.equal(rows['trace-head'][0].lastHash, hash);
        assert.equal(rows.run[0].status, 'interrupted'); assert.equal(rows.run[0].toolCount, 13);
        assert.equal(rows['agent-goal'][0].status, 'interrupted');
        assert.equal(rows['agent-goal'][0].revision, expected['agent-goal'][0].revision + 1);
        for (const key of ['id', 'objective', 'contractHash', 'runtime', 'projectId', 'sessionId', 'acceptanceAnchors'])
          assert.deepEqual(rows['agent-goal'][0][key], expected['agent-goal'][0][key]);
      }
    } finally { db.close(); }
    await pin(dbPath);
  }
  assert.equal(p.apiRecords['perception-job'].find((r: any) => r.id === originalJob.id).status, 'failed');
  assert.equal(p.records['goal-completion-candidate'].length, 0); assert.equal(p.apiRecords.generation.length, 0);
  assert.equal(p.effects.filter((r: any) => r.method === 'POST').length, 3);
  assert.equal(p.records.playtest[0].status, 'passed'); assert.equal(p.records.playtest[0].inputActions, 2);
  results.push({ runtime: p.runtime, evidence: report.evidence, evidenceSha256: report.evidenceSha256,
    requests: 14, traceEvents: events.length, replayedDecisions: 14, pendingStep: next.id,
    selectedAction: 'continue', focusedCandidateSelected: false, failedOriginalReleasedOrdinaryEdit: true,
    originalGETSkipped: true, emittedFixturePinned: true, shutdownSuffixAuthenticated: true,
    finalResponseUnsealed: true, fullGoalComplete: false });
}
assert.deepEqual(results.map(r => r.runtime).sort(), ['dist', 'source']);
await pin(fileURLToPath(import.meta.url));
for (const p of originals.values()) assert.equal(sha(await readFile(p.path)), p.sha256);
await writeFile(output, JSON.stringify({ protocol: 'pending-plan-dependency-regression-audit-v1',
  at: new Date().toISOString(), results, originals: [...originals.values()], passed: true,
  fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output, results, authenticatedOriginals: originals.size, passed: true }));
