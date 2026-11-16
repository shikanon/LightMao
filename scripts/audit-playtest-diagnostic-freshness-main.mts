import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, lstat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent, builtin-only, read-only verification of original artifacts.
// No Store, production projection/parser, migration, credentials or model calls.
const { values } = parseArgs({ options: {
  before: { type: 'string', multiple: true }, after: { type: 'string', multiple: true },
  output: { type: 'string' }, originalAudit: { type: 'string' },
} });
assert(values.before?.length === 2 && values.after?.length === 2 && values.output && values.originalAudit);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (monitored.has(path)) assert.equal(hash, monitored.get(path)); else monitored.set(path, hash);
  return bytes;
}
function rows(db: DatabaseSync, owner: string, kind: string): any[] {
  return db.prepare('SELECT id,data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, owner).map(r => { const v = JSON.parse(String(r.data)); assert.equal(v.id, r.id); return v; });
}
function authenticate(db: DatabaseSync, owner: string) {
  const events = rows(db, owner, 'trace-event'), heads = rows(db, owner, 'trace-head');
  const payloads = new Map(rows(db, owner, 'trace-payload').map(p => [p.id, p]));
  let verifiedEvents = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; verifiedEvents++;
      if (event.payloadRef) {
        const p = payloads.get(event.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(events.length, verifiedEvents);
  const details = rows(db, owner, 'tool-detail'), archives = new Map(rows(db, owner, 'tool-payload').map(p => [p.id, p]));
  for (const d of details) {
    const p = archives.get(d.id); assert(p);
    assert.equal(d.ownerId, owner); assert.equal(sha(p.text), d.sha256);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError);
    if (d.sourceMutation) {
      const r = d.sourceMutation; assert.deepEqual(r, raw.result.details.sourceMutation);
      assert.equal(r.protocol, 'project-source-mutation-v1');
      for (const k of ['ownerId', 'projectId', 'sessionId', 'runId']) assert.equal(r[k], d[k]);
      assert.equal(r.toolCallId, d.toolCallId); assert.equal(r.toolName, d.name);
      assert.equal(r.toolArgumentsSha256, digest(raw.arguments));
      assert(r.effects.length > 0 && r.effects.length <= 32);
      for (const effect of r.effects) {
        assert(['project-file-effects-v1', 'project-directory-effects-v1'].includes(effect.protocol));
        assert(['completed', 'unknown'].includes(effect.outcome));
        assert(effect.paths.length > 0 && effect.paths.length <= 270);
        assert.equal(new Set(effect.paths).size, effect.paths.length);
        assert(/^[a-f0-9]{64}$/u.test(effect.argumentsSha256));
        assert(effect.resultSha256 === null ? effect.outcome === 'unknown' : /^[a-f0-9]{64}$/u.test(effect.resultSha256));
      }
    }
  }
  return { events, heads, details, verifiedEvents, archives,
    payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text),
    tool: (id: string) => {
      const d = details.find(d => d.toolCallId === id); assert(d);
      return { d, p: JSON.parse(archives.get(d.id).text) };
    } };
}
function wires(list: any[], replies = false) {
  return list.map(w => {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    if (replies) {
      assert(w.reply); assert.equal(sha(w.reply.body), w.reply.sha256);
      assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    }
    return JSON.parse(w.body);
  });
}
const cases: any[] = [];
for (const [path, repaired] of [...values.before.map(p => [p, false] as const),
  ...values.after.map(p => [p, true] as const)]) {
  const bytes = await original(path), e = JSON.parse(bytes.toString()), owner = e.ownerId;
  assert.equal(e.protocol, 'playtest-diagnostic-freshness-main-v1'); assert.equal(e.passed, repaired);
  assert.deepEqual(e.errors, []); assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  assert.equal(e.grantsAcceptance, false); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (repaired) for (const f of e.sourceAtStart) assert.equal(sha(await original(f.path)), f.sha256);
  const upstream = wires(e.requests, true), gateway = wires(e.gatewayRequests), decisions = wires(e.decisions, true);
  assert.equal(upstream.length, 12); assert.equal(gateway.length, 12);
  assert.equal(decisions.length, e.engine === 'Godot' ? 3 : 0);
  for (const [i, body] of upstream.entries()) {
    assert.deepEqual(body.messages, gateway[i].messages); assert.deepEqual(body.tools, gateway[i].tools);
    assert.deepEqual(body.tool_choice, gateway[i].tool_choice);
  }
  const dbPath = join(e.root, 'local.sqlite'), cloudPath = join(e.root, 'server.sqlite');
  await original(dbPath); await original(cloudPath);
  const db = new DatabaseSync(dbPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN'); const n = authenticate(db, owner);
    const model = n.events.filter(v => v.kind === 'model.request'), http = n.events.filter(v => v.kind === 'model.http_request');
    assert.equal(model.length, 12); assert.equal(http.length, 12);
    const consumed = new Set<number>();
    for (const ev of model) {
      const boundary = http.filter(h => h.traceId === ev.traceId && h.spanId === ev.spanId);
      assert.equal(boundary.length, 1); const sent = n.payload(boundary[0]).requestBody;
      assert.equal(sent.kind, 'utf8_string');
      const index = e.gatewayRequests.findIndex((w: any) => w.sha256 === sent.sha256 && w.bytes === sent.bytes);
      assert(index >= 0 && !consumed.has(index)); consumed.add(index);
      const declared = n.payload(ev); assert.deepEqual(declared.messages, gateway[index].messages);
      assert.deepEqual(declared.tools, gateway[index].tools);
      const chunks = e.requests[index].reply.body.split('\n').filter((line: string) => line.startsWith('data: {'))
        .map((line: string) => JSON.parse(line.slice(6)));
      const delta = chunks[0].choices[0].delta;
      const attempt = n.events.find(v => v.kind === 'model.attempt.finished' &&
        v.traceId === ev.traceId && v.spanId === ev.spanId); assert(attempt);
      const parsed = n.payload(attempt);
      if (delta.tool_calls) {
        const calls = delta.tool_calls.map((t: any) => ({
          type: 'toolCall', id: t.id, name: t.function.name, arguments: JSON.parse(t.function.arguments),
        }));
        assert.deepEqual(parsed.content, calls);
        for (const c of calls) {
          const archived = n.tool(c.id); assert.equal(archived.d.name, c.name);
          assert.deepEqual(archived.p.arguments, c.arguments);
        }
      } else assert(parsed.content.some((v: any) => v.type === 'text' && v.text === delta.content));
    }
    const message = (i: number, id: string) => upstream[i].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
    for (const id of ['failed-original', 'failed-log', 'failed-archive-before']) {
      assert(message(2, id)); assert.equal(!!message(3, id), !repaired);
    }
    for (const id of ['failed-archive-after', 'failed-log-after']) assert.equal(!!message(4, id), !repaired);
    for (const id of ['success-log', 'success-archive-after']) assert.equal(!!message(10, id), !repaired);
    if (repaired) assert(!message(10, 'successful-current'));
    for (const i of [6, 7]) assert(message(i, 'successful-current'));
    assert(message(8, 'success-log')); assert(message(11, 'failed-current'));
    for (const i of [9, 10, 11]) assert(message(i, 'success-recipe'));
    assert.equal(e.violations.length, repaired ? 0 : 7);
    const plays = rows(db, owner, 'playtest'), previews = rows(db, owner, 'game-preview');
    const engines = rows(db, owner, 'engine-job'), inputs = rows(db, owner, 'engine-input');
    assert.equal(plays.length, 3); assert.equal(engines.length, e.engine === 'Godot' ? 3 : 0);
    const names = ['failed-original', 'successful-current', 'failed-current'], manifests: any[] = [];
    for (const [i, job] of plays.entries()) {
      const { d, p } = n.tool(names[i]), value = JSON.parse(text(p.result.content));
      const expected = i === 1 ? e.goodSource : e.badSource;
      assert.equal(job.ownerId, owner); assert.equal(job.projectId, e.project.id);
      assert.equal(job.sessionId, e.session.id); assert.equal(job.runId, e.run.id);
      assert.equal(job.requestId, e.run.id + ':' + d.toolCallId);
      const { ownerId: _owner, ...jobView } = job;
      const { runtimeSummary, source: _source, logRef, priorRulePass: _prior, ...result } = value;
      assert.deepEqual(result, jobView); assert.equal(logRef, job.id);
      assert.equal(job.status, i === 1 ? 'passed' : 'failed'); assert.equal(d.isError, i !== 1);
      assert.equal(job.inputActions, 1); assert.equal(job.lastObservedState.presses, 1);
      assert.equal(job.assertions.length, 1); assert.equal(job.assertions[0].field, 'score');
      assert.equal(job.assertions[0].value, 1); assert.equal(job.assertions[0].observed, i === 1 ? 1 : 0);
      assert.equal(job.assertions[0].passed, i === 1);
      assert.deepEqual(runtimeSummary.assertions, job.assertions);
      assert.equal(runtimeSummary.status, job.status); assert.equal(runtimeSummary.sourceSha256, job.sourceSha256);
      assert.equal(job.completionReason, 'stop-when'); assert.equal(job.stopEvidence.satisfied, true);
      assert.equal(job.stopEvidence.match.sourceSha256, job.sourceSha256);
      let snapshot: any, directory: string;
      if (e.engine === 'Web') {
        const preview = previews.find(v => v.id === job.previewId); assert(preview);
        assert.equal(preview.ownerId, owner); assert.equal(preview.projectId, job.projectId);
        assert.equal(preview.sessionId, job.sessionId); assert.equal(preview.sourceSha256, job.sourceSha256);
        snapshot = preview.snapshot; directory = join(preview.folder, 'project');
        if (repaired) {
          assert(Number.isFinite(Date.parse(job.sourceObservedAt)));
          assert(Date.parse(job.sourceObservedAt) <= Date.parse(job.startedAt));
        } else assert.equal(job.sourceObservedAt, undefined);
        assert.equal(sha(await original(join(e.root, 'playtests', owner, job.id, 'screenshot.png'))), job.screenshotSha256);
      } else {
        const engine = engines.find(v => v.id === job.engineJobId); assert(engine);
        snapshot = inputs.find(v => v.id === engine.id); assert(snapshot);
        assert.equal(engine.action, 'playtest'); assert.equal(engine.requestId, 'playtest:' + job.id);
        assert.equal(engine.runId, job.runId); assert.equal(engine.projectId, job.projectId);
        assert.equal(engine.status, 'completed'); assert.equal(engine.snapshot.sha256, snapshot.sha256);
        assert.equal(engine.snapshot.fileCount, snapshot.files.length);
        const request = rows(db, owner, 'engine-request').find(r => r.jobId === engine.id); assert(request);
        assert.equal(request.inputHash, engine.inputHash);
        assert.equal(request.id, sha(`${engine.projectId}\0${engine.runId}\0${engine.requestId}`));
        const nativeRequest = rows(db, owner, 'godot-playtest-request').find(r => r.id === job.id); assert(nativeRequest);
        assert.equal(digest(nativeRequest.request), nativeRequest.sha256);
        assert.equal(nativeRequest.sha256, job.nativeRequestSha256);
        // Godot deliberately removes its execution copy at settlement. The
        // original capture manifest, original CAS edit and final unchanged
        // files independently reconstruct this fixture's source versions.
        directory = e.project.root;
        const log = rows(db, owner, 'engine-log').find(l => l.id === engine.id); assert(log);
        assert(log.text.includes('Godot Engine v4.7.2')); assert(log.text.includes('completionReceived=true'));
        const recorded = engine.artifacts.find((a: any) => a.path === 'playtest-observations.json'); assert(recorded);
        const raw = await original(join(e.root, 'engine-jobs', sha(owner), engine.id, 'artifacts', recorded.sha256));
        assert.equal(sha(raw), recorded.sha256); assert.equal(raw.length, recorded.bytes);
        const observations = JSON.parse(raw.toString());
        assert.equal(observations.length, 2);
        const commands = rows(db, owner, 'godot-playtest-input').filter(c => c.jobId === engine.id);
        assert.equal(commands.length, 2);
        for (const [index, observation] of observations.entries()) {
          assert.equal(observation.id, String(index)); assert.equal(observation.state.driver_steps, index);
          assert.equal(observation.state.driver_inputs, index); assert.equal(observation.state.driver_waits, 0);
          const id = engine.id + ':' + observation.id;
          const stored = rows(db, owner, 'godot-playtest-observation').find(o => o.id === id); assert(stored);
          const { jobId: storedJob, ...storedObservation } = stored;
          assert.equal(storedJob, engine.id); assert.deepEqual(storedObservation, { ...observation, id });
          assert.equal(commands[index].id, engine.id + ':' + id);
          assert.equal(commands[index].observationId, id);
          assert.equal(commands[index].quit, index === 1);
        }
        assert.equal(commands[0].state, 'completed'); assert.equal(commands[0].actionId, 'start');
        assert(Date.parse(commands[0].observedAt) >= Date.parse(commands[0].at));
        assert.equal(commands[1].state, 'submitted');
        assert.equal(observations[0].actions[0].key, 'SPACE'); assert.equal(observations[0].actions[0].frames, 2);
        assert.equal(observations[1].engineFrame - observations[0].engineFrame, 3);
        assert.equal(observations[1].state.presses, 1); assert.equal(observations[1].state.score, i === 1 ? 1 : 0);
        assert.equal(decisions[i].state.game_state.presses, 0);
        assert.equal(JSON.parse(e.decisions[i].reply.body).answers.operation.choice, 'PRESS_KEY');
      }
      assert.equal(digest(snapshot.files), snapshot.sha256); assert.equal(snapshot.sha256, job.sourceSha256);
      assert.equal(snapshot.totalBytes, snapshot.files.reduce((s: number, f: any) => s + f.bytes, 0));
      manifests.push(snapshot);
      const entry = snapshot.files.find((f: any) => f.path === e.sourceEntry); assert(entry);
      assert.equal(entry.sha256, sha(expected)); assert.equal(entry.bytes, Buffer.byteLength(expected));
      for (const f of snapshot.files) {
        const final = await original(join(directory, f.path));
        let raw = final;
        if (e.engine === 'Godot' && i === 1 && f.path === e.sourceEntry) {
          const edit = n.tool('repair').p.arguments;
          assert.equal(edit.path, e.sourceEntry); assert.equal(edit.expectedSha256, sha(final));
          assert.equal(final.toString().split(edit.oldText).length, 2);
          raw = Buffer.from(final.toString().replace(edit.oldText, edit.newText));
        }
        assert.equal(sha(raw), f.sha256); assert.equal(raw.length, f.bytes);
      }
      const raw = await original(join(e.root, 'playtests', owner, job.id, 'trace.json')), trace = JSON.parse(raw.toString());
      if (e.engine === 'Godot') {
        const { nativeInputRecipe: _recipe, nativeInputRecipeUnavailable: _unavailable, ...preRecipeSummary } = runtimeSummary;
        assert.deepEqual(preRecipeSummary, trace.at(-1).result);
      } else assert.deepEqual(runtimeSummary, trace.at(-1).result);
      const actual = trace.filter((v: any) => v.executed === 'PRESS_KEY');
      assert.equal(actual.length, 1); assert.equal(actual[0].after.gameState.presses, 1);
      assert.equal(actual[0].after.gameState.score, i === 1 ? 1 : 0);
      const observe = await original(join(e.root, 'playtests', owner, job.id, job.stopEvidence.match.evidenceRef));
      assert.equal(sha(observe), job.stopEvidence.match.evidenceSha256);
      assert.equal(JSON.parse(observe.toString()).state.presses, 1);
    }
    assert.equal(manifests[0].sha256, manifests[2].sha256); assert.notEqual(manifests[0].sha256, manifests[1].sha256);
    for (const [id, ref] of [['failed-archive-before', e.refs.failed], ['failed-archive-after', e.refs.failed],
      ['success-archive-after', e.refs.success]]) {
      const page = n.tool(id), source = text(JSON.parse(n.archives.get(ref).text).result.content);
      const marker = page.p.result.details.inspection;
      assert.equal(marker.archiveRef, ref); assert.equal(marker.fileSha256, sha(source));
      assert.equal(marker.totalChars, source.length); assert.equal(marker.offset, 0);
      assert.equal(marker.end, Math.min(source.length, 4000));
      assert(text(page.p.result.content).endsWith('\n' + source.slice(0, 4000)));
    }
    for (const [id, job] of [['failed-log', plays[0]], ['failed-log-after', plays[0]], ['success-log', plays[1]]] as const) {
      const page = n.tool(id).p, value = JSON.parse(text(page.result.content));
      assert.equal(page.arguments.jobId, job.id); assert.equal(value.playtestId, job.id);
      assert.equal(value.sourceSha256, job.sourceSha256); assert.equal(value.status, job.status);
      const raw = (await original(join(e.root, 'playtests', owner, job.id, 'trace.json'))).toString();
      const trace = JSON.parse(raw), diagnostic = value.diagnostic;
      assert.equal(diagnostic.snapshot, sha(raw)); assert.equal(diagnostic.totalChars, raw.length);
      assert.equal(diagnostic.records, trace.length);
      for (const decision of diagnostic.recentDecisions) {
        const v = trace[decision.record.index]; assert(v);
        assert.deepEqual(JSON.parse(raw.slice(decision.record.offset, decision.record.end)), v);
        if (decision.state.complete) assert.deepEqual(decision.state.value, v.observation.gameState);
        if (decision.proposed.complete) assert.deepEqual(decision.proposed.value, v.decision);
        if (decision.execution) assert.equal(trace[decision.execution.recordIndex].executed, decision.execution.operation);
      }
    }
    const recipe = n.tool('success-recipe').p, recipeValue = JSON.parse(text(recipe.result.content));
    assert.equal(recipe.arguments.view, 'recipe'); assert.equal(recipeValue.view, 'recipe');
    assert.equal(recipeValue.sourceSha256, plays[1].sourceSha256); assert.equal(recipeValue.acceptance, false);
    if (e.engine === 'Godot') {
      const raw = await original(join(e.root, 'playtests', owner, plays[1].id, 'native-recipe.json'));
      assert.equal(sha(raw), plays[1].nativeInputRecipe.sha256);
      assert.equal(raw.length, plays[1].nativeInputRecipe.bytes);
    }
    for (const [id, before] of [['repair', e.badSource], ['break-again', e.goodSource]]) {
      const m = n.tool(id); assert.equal(m.d.state, 'completed');
      assert.equal(m.p.arguments.expectedSha256, sha(before));
      assert(m.d.sourceMutation.effects.some((r: any) => r.protocol === 'project-file-effects-v1' &&
        r.outcome === 'completed' && r.paths.includes(e.sourceEntry)));
    }
    const rejected = n.tool('rejected-write'), directory = n.tool('directory-only');
    assert.equal(rejected.d.state, 'failed'); assert.equal(rejected.d.sourceMutation, undefined);
    assert.equal(directory.d.state, 'failed');
    assert.deepEqual(directory.d.sourceMutation.effects.map((r: any) => [r.protocol, r.outcome, r.paths]),
      [['project-directory-effects-v1', 'unknown', ['scratch/nested']]]);
    assert.deepEqual(await readdir(join(e.project.root, 'scratch/nested')), []);
    assert((await lstat(join(e.project.root, 'scratch/nested'))).isDirectory());
    assert.equal((await original(join(e.project.root, e.sourceEntry))).toString(), e.badSource);
    for (const f of manifests[2].files) assert.equal(sha(await original(join(e.project.root, f.path))), f.sha256);
    const run = rows(db, owner, 'run').find(r => r.id === e.run.id); assert(run);
    assert.equal(run.goalId, undefined); assert.equal(run.workMode, 'act'); assert.equal(run.status, 'completed');
    assert.deepEqual(run, e.run);
    for (const [database, kind] of [[db, 'agent-goal'], [db, 'subagent-task'],
      [cloud, 'generation'], [cloud, 'perception-job']] as const) assert.equal(rows(database, owner, kind).length, 0);
    cases.push({ evidence: resolve(path), sha256: sha(bytes), repaired, engine: e.engine,
      verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length, mainRequests: 12,
      actualInputs: 3, nativeJobs: plays.length, exactTwoLayerWireAndOriginalResponseEquality: true,
      originalLogCaptureAndArchiveBytesVerified: true,
      sourceVerification: e.engine === 'Web' ? 'retained-native-snapshot-file-bytes'
        : 'native-manifest-final-bytes-and-original-CAS-reconstruction',
      historicalRecipeRetained: true,
      oldDiagnosticGroupsRetired: repaired, grantsAcceptance: false });
  } finally { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close(); }
}
for (const repaired of [false, true])
  assert.deepEqual(cases.filter(c => c.repaired === repaired).map(c => c.engine).sort(), ['Godot', 'Web']);
const prior = JSON.parse((await original(values.originalAudit)).toString());
assert.equal(prior.builtinOnly, true); assert.equal(prior.monitoredFilesUnchanged, true);
const originalFiles = prior.monitoredFiles.filter((f: any) =>
  f.path.includes('/lightmao-engine-evaluation-tools/') || f.path.endsWith('/examples/游戏录屏.mp4'));
for (const f of originalFiles) assert.equal(sha(await original(f.path)), f.sha256);
const originals: any[] = [];
for (const f of originalFiles.filter((f: any) => f.path.endsWith('/receipt.json'))) {
  const r = JSON.parse((await original(f.path)).toString());
  const db = new DatabaseSync(join(dirname(f.path), 'agent/local.sqlite'), { readOnly: true });
  try {
    db.exec('BEGIN'); const n = authenticate(db, r.owner);
    const expected = prior.originals.find((v: any) => v.engine === r.engine); assert(expected);
    assert.equal(n.verifiedEvents, expected.verifiedEvents); assert.equal(n.details.length, expected.verifiedArchives);
    for (const source of r.finalSource.files) assert.equal(sha(await original(join(r.project.root, source.path))), source.sha256);
    const goal = rows(db, r.owner, 'agent-goal').find(g => g.id === r.initialAdmission.goalId); assert(goal);
    assert.equal(goal.status, 'interrupted');
    originals.push({ engine: r.engine, verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length,
      finalFilesVerified: r.finalSource.files.length, sourceSha256: r.finalSource.sha256, originalGoalStatus: goal.status });
  } finally { db.exec('ROLLBACK'); db.close(); }
}
assert.equal(originals.length, 2);
for (const [path, hash] of monitored) assert.equal(sha(await readFile(path)), hash, path + ' changed');
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'independent-playtest-diagnostic-freshness-main-audit-v1', cases, originals,
  auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  monitoredFiles: [...monitored].map(([path, sha256]) => ({ path, sha256 })),
  builtinOnly: true, readOnlyDatabases: true, monitoredFilesUnchanged: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored loopback replies verify native tools and transport, not autonomous model development.',
    'Conservative source observation times can retire a result after a write before capture; retirement is not a new result.',
    'Historical browser jobs without the pre-capture host timestamp retain their original history.',
    'The original two-engine run still lacks full gameplay, visual, continuous-motion and synchronized-audio acceptance.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output),
  nativeEvents: cases.reduce((s, c) => s + c.verifiedEvents, 0),
  nativeArchives: cases.reduce((s, c) => s + c.verifiedArchives, 0),
  actualInputs: cases.reduce((s, c) => s + c.actualInputs, 0),
  originalEvents: originals.reduce((s, c) => s + c.verifiedEvents, 0), fullGoalComplete: false }));
