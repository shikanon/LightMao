// Independent auditor: builtins only; no production verifier/helpers imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const [output, ...arguments_] = process.argv.slice(2);
const inputBytes = arguments_[0] === '--capture-list' ? await readFile(arguments_[1]) : undefined;
const inputs = inputBytes ? JSON.parse(inputBytes.toString()) : undefined;
const paths: string[] = inputs?.final ?? arguments_;
assert(output && paths.length === 28, 'Need 26 scope/owner captures and 2 native summary captures');
const workspace = resolve(import.meta.dirname, '..');
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const canonical = (v: any): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' :
  v && typeof v === 'object' ? '{' + Object.entries(v).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(v);
const sealed = (v: any, sorted = false) => {
  const { sha256, ...body } = v;
  assert.equal(sorted ? sha(canonical(body)) : hash(body), sha256);
};
const matrix = new Set<string>(), captures: any[] = [];
let originals = 0, assessmentGets = 0, nativeRequests = 0, apiResponses = 0, sourceReadbacks = 0;
for (const path of paths) {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  assert.equal(e.passed, true); assert.equal(e.realProviderCalls, 0);
  assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  const rows = (kind: string) => e.rows.filter((r: any) => r.kind === kind).map((r: any) => JSON.parse(r.data));
  const record = (kind: string, id: string) => {
    const found = rows(kind).filter((r: any) => r.id === id);
    assert.equal(found.length, 1, `${kind}:${id}`); return found[0];
  };
  for (const original of e.originals) {
    assert.equal(sha(await readFile(join(workspace, original.path))), original.sha256, original.path); originals++;
  }
  if (e.facadeReceipt) {
    const f = e.facadeReceipt, copy = await readFile(f.copy);
    assert.equal(sha(copy), f.copiedSha256);
    assert.equal(sha(copy.subarray(0, f.originalBytes)), f.originalSha256);
    assert.equal(copy.subarray(f.originalBytes).toString(), f.appendedExports);
    assert.equal(sha(await readFile(join(workspace, 'dist/agent/server.js'))), f.originalSha256);
  }
  let key: string;
  if (e.protocol === 'native-reference-scope-ownership-v1') {
    key = e.runtime + ':' + e.scenario;
    assert.equal(e.childModelStub, true); assert.equal(e.assessmentFixture, true);
    const s = e.stages, goal = record('agent-goal', s.goal.id);
    assert.deepEqual(goal, s.goal); assert.equal(goal.completion, undefined);
    assert.deepEqual(record('run', s.parent.id), s.parent);
    for (const request of e.http) {
      assert.equal(request.method, 'GET'); assert.equal(request.status, 200);
      assert.equal(sha(request.body), request.sha256); assessmentGets++;
    }
    const scopes = rows('game-collaboration-dispatch').concat(rows('game-collaboration-remaining-dispatch'))
      .flatMap((r: any) => r.mainWriteScope ? [r.mainWriteScope] : []);
    scopes.forEach((scope: any) => sealed(scope));
    if (['ref-a', 'ref-b'].includes(e.scenario)) {
      const selected = s.refs[e.scenario === 'ref-a' ? 0 : 1], evidence = e.observations[0];
      assert.deepEqual(evidence.referenceSources, [{ id: selected.id, sha256: selected.sha256 }]);
      assert.equal(evidence.goalId, goal.id); assert.equal(evidence.goalContractHash, goal.contractHash);
      assert.equal(evidence.projectId, s.input.project); assert.equal(evidence.sessionId, s.input.session);
      const intents = rows('game-collaboration-remaining-dispatch'); assert.equal(intents.length, 1);
      const intent = intents[0]; assert.equal(intent.status, 'started');
      assert.deepEqual(intent.evidence, evidence);
      assert.equal(intent.sourceSha256, s.source.sha256);
      assert.equal(intent.goalContractHash, goal.contractHash);
      assert.deepEqual(intent.referenceScope, {
        assessedSources: [{ id: selected.id, sha256: selected.sha256 }],
        pendingAssessmentReferenceIds: s.refs.filter((r: any) => r.id !== selected.id).map((r: any) => r.id).sort(),
        status: 'subset', grantsCompletion: false,
      });
      assert.deepEqual(s.remaining.remainingWork.referenceScope, intent.referenceScope);
      const assessment = rows('visual-assessment').find((a: any) => a.jobId === evidence.assessmentId);
      assert(assessment); assert.equal(assessment.referenceId, selected.id);
      assert.equal(assessment.referenceSha256, selected.sha256);
      assert.equal(assessment.sourceSha256, s.source.sha256);
      const job = JSON.parse(e.http.find((r: any) => r.url.endsWith('/' + evidence.assessmentId)).body);
      assert.equal(job.sourceVersion, s.source.sha256); assert.equal(job.referenceVersion, selected.sha256);
      assert.deepEqual(Object.keys(job.result).sort(), ['observations', 'scores', 'summary', 'unknowns']);
      assert.equal(evidence.resultSha256, hash({
        summary: job.result.summary, observations: job.result.observations,
        unknowns: job.result.unknowns, scores: job.result.scores,
      }));
      assert.equal(evidence.originalOutputSha256, job.outputSha256);
      assert.equal(evidence.score, job.visualScore);
      assert.deepEqual(evidence.inputImages, job.inputManifest.map((f: any) => ({
        id: f.id, sha256: f.sha256, kind: f.id.startsWith('actual-') ? 'actual' : 'reference',
      })).sort((a: any, b: any) => a.id.localeCompare(b.id)));
      const currentRef = record('reference-media', selected.id);
      assert.equal(currentRef.projectId, s.input.project); assert.equal(currentRef.sha256, selected.sha256);
      assert.equal(currentRef.status, 'ready');
      const tasks = rows('subagent-task').filter((t: any) => t.orchestrationId === intent.id);
      assert.equal(tasks.length, 3); assert.equal(new Set(tasks.map((t: any) => t.id)).size, 3);
      assert.deepEqual(tasks.map((t: any) => t.role.id).sort(), ['assets', 'framework', 'gameplay']);
      const deliveries = tasks.map((t: any) => ({ role: t.role.id, paths: [...t.writePaths].sort() }))
        .sort((a: any, b: any) => a.role.localeCompare(b.role));
      assert.equal(intent.workKey, hash({ references: evidence.referenceSources, criteria: intent.criteria, deliveries }));
      assert.equal(intent.deliveryKey, hash({ sourceSha256: s.source.sha256, workKey: intent.workKey }));
      for (const task of tasks) {
        assert.equal(task.goalBinding.contractHash, goal.contractHash);
        assert.equal(task.sourceBinding.sourceSha256, s.source.sha256);
        assert(task.objective.includes(selected.id)); assert(task.objective.includes(selected.sha256));
      }
      assert.equal(e.starts.filter((t: any) => t.window === 2).length, 2);
      for (const file of s.source.files) {
        const bytes = await readFile(join(intent.baselineRoot, file.path));
        assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
      }
      assert.equal(s.source.totalBytes, s.source.files.reduce((sum: number, f: any) => sum + f.bytes, 0));
      assert.equal(s.source.sha256, hash(s.source.files));
      assert.deepEqual(s.originalTasks.toSorted((a: any, b: any) => a.id.localeCompare(b.id)),
        rows('subagent-task').filter((t: any) => t.window === 1).sort((a: any, b: any) => a.id.localeCompare(b.id)));
    } else if (['stale', 'foreign', 'reference-race'].includes(e.scenario)) {
      assert.equal(rows('game-collaboration-remaining-dispatch').length, 0);
      assert.equal(rows('subagent-task').length, 3);
      assert.deepEqual(s.originalTasks.toSorted((a: any, b: any) => a.id.localeCompare(b.id)),
        rows('subagent-task').sort((a: any, b: any) => a.id.localeCompare(b.id)));
      assert.notEqual(s.remaining.status, 'started');
      if (e.scenario === 'reference-race') {
        assert(e.observations[0]);
        assert.notEqual(record('reference-media', s.refs[0].id).sha256, s.refs[0].sha256);
        assert.equal(s.remaining.reason, 'remaining_assessment_references_changed_before_claim');
      } else assert.deepEqual(e.observations, [null]);
    } else if (['global-owner', 'engine-owner', 'unknown-owner', 'duplicate-owner'].includes(e.scenario)) {
      assert.equal(s.initial.status, 'waiting_contract');
      assert(s.initial.contractValidation.issues.length > 0);
      assert.equal(rows('subagent-task').length, 0); assert.equal(e.starts.length, 0);
    } else {
      assert.equal(s.initial.status, 'started');
      const ext = e.scenario === 'nested-ts' ? 'ts' : e.scenario === 'nested-godot' ? 'gd' : 'js';
      const expected = e.scenario === 'legacy'
        ? { gameplay: 'gameplay/engine.js', framework: 'runtime/render.js' }
        : { gameplay: 'gameplay/index.' + ext, framework: 'runtime/boot.' + ext };
      for (const [role, path] of Object.entries(expected)) {
        const task = rows('subagent-task').find((t: any) => t.role.id === role); assert(task);
        assert.deepEqual(task.writePaths, [path]);
        assert(!s.initial.mainWriteScope.mainPaths.includes(path));
      }
      assert(s.initial.mainWriteScope.mainPaths.includes(s.contract.entry));
      assert.equal(rows('subagent-task').length, 3); assert.equal(e.starts.length, 2);
    }
  } else {
    assert.equal(e.protocol, 'native-summary-provenance-v1'); key = e.runtime + ':summary';
    assert.equal(e.unchangedConfiguredBudgets, true); assert.equal(e.summaryModelFixture, true);
    assert.equal(e.memory.items.length, 19); sealed(e.memory);
    assert.deepEqual(e.after.memory, e.before.memory);
    assert.deepEqual(e.after.summaries, e.before.summaries);
    assert.deepEqual(e.after.citations, e.before.citations);
    for (const summary of e.before.summaries) {
      sealed(summary); assert.equal(summary.textHash, hash(summary.text));
      assert.equal(summary.bytes, Buffer.byteLength(summary.text));
      assert.equal(JSON.parse(summary.text).items.length, 19);
      assert.deepEqual(record('conversation-summary-response', summary.id), summary);
    }
    for (const r of e.http) { assert.equal(r.statusCode, 200); apiResponses++; }
    for (const r of e.requests) {
      assert.equal(r.path, '/chat/completions'); assert(r.body.messages.length > 0); nativeRequests++;
    }
    assert.deepEqual(e.outcomes.map((v: any) => v.index), [16, 18, -1, 19]);
    for (const outcome of e.outcomes) {
      assert.equal(outcome.run.status, 'completed'); assert.equal(outcome.run.toolCount, 1);
      const schema = outcome.requests[0].body.tools.find((t: any) =>
        t.function.name === 'read_session_history').function.parameters.properties.item;
      assert.equal(schema.minimum, 0); assert.equal(schema.type, 'integer'); assert.equal(schema.maximum, undefined);
      const tool = outcome.requests.flatMap((r: any) => r.body.messages).find((m: any) => m.role === 'tool' &&
        m.tool_call_id === 'native-source-' + outcome.index); assert(tool);
      assert.equal(tool.content, outcome.result);
      if ([16, 18].includes(outcome.index)) {
        assert.equal(outcome.run.toolErrorCount, 0);
        const json = outcome.result.slice(outcome.result.indexOf('{\n')).split('\n详情引用 ')[0].trimEnd();
        const provenance = JSON.parse(json);
        assert.equal(provenance.item, outcome.index); assert.equal(provenance.summaryRef, e.memory.id);
        assert.equal(provenance.referenceOnly, true);
        const ids = e.before.view.items[outcome.index].sourceIds;
        assert.deepEqual(provenance.messages.map((m: any) => m.id), ids);
        const expected = e.before.view.sources.filter((m: any) => ids.includes(m.id));
        assert.deepEqual(provenance.messages, expected);
        const reportedHash = outcome.result.match(/SHA-256 ([a-f0-9]{64})/)[1];
        assert.equal(sha(json), reportedHash); sourceReadbacks++;
      } else {
        assert.equal(outcome.run.toolErrorCount, 1);
        assert.match(outcome.result, outcome.index === -1 ? /must be >= 0/ : /摘要条目不存在/u);
      }
    }
  }
  assert(!matrix.has(key)); matrix.add(key);
  captures.push({ key, path, sha256: sha(bytes), originalCount: e.originals.length });
}
for (const runtime of ['source', 'dist'])
  for (const scenario of ['ref-a', 'ref-b', 'stale', 'foreign', 'reference-race', 'nested-web', 'nested-ts',
    'nested-godot', 'global-owner', 'engine-owner', 'unknown-owner', 'duplicate-owner', 'legacy', 'summary'])
    assert(matrix.has(runtime + ':' + scenario));
const report = { protocol: 'reference-scope-ownership-audit-v1', passed: true, captures, originals,
  assessmentGets, nativeRequests, apiResponses, sourceReadbacks,
  auditorSha256: sha(await readFile(import.meta.filename)), realProviderCalls: 0,
  evaluatedCaseWrites: 0, fullGoalComplete: false,
  limits: ['Assessment responses/reviews and child code are local fixtures.',
    'Bundled scope/owner service is exported from a byte-identical server copy.',
    'Native summary tools run through actual source/dist host APIs; summary context producer is source.',
    'This proves host boundary behavior, not whole-game fidelity or autonomous model quality.'],
  ...(inputBytes ? { captureListSha256: sha(inputBytes) } : {}) };
if (inputs) {
  for (const original of [...inputs.originalCounterexamples, inputs.intermediateFixtureFailure]) {
    const bytes = await readFile(original.path);
    assert.equal(sha(bytes), original.sha256); assert.equal(JSON.parse(bytes.toString()).passed, false);
  }
  Object.assign(report, { originalCounterexamples: inputs.originalCounterexamples,
    intermediateFixtureFailure: inputs.intermediateFixtureFailure });
}
const bytes = JSON.stringify(report, null, 2) + '\n';
await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(bytes), originals, assessmentGets, nativeRequests,
  apiResponses, sourceReadbacks, passed: true }));
