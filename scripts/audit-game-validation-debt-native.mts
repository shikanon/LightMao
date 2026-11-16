// Read-only independent audit. Builtins and immutable closed SQLite only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [indexPath, output] = process.argv.slice(2); assert(indexPath && output);
const workspace = resolve(import.meta.dirname, '..'), sha = (v: string | Uint8Array) =>
  createHash('sha256').update(v).digest('hex'), hash = (v: unknown) => sha(JSON.stringify(v));
const indexBytes = await readFile(indexPath), index = JSON.parse(indexBytes.toString());
assert.equal(index.final.length, 4);
const seen = new Set<string>(), captures: any[] = [];
let requests = 0, checkpoints = 0, traceEvents = 0, nativeWrites = 0, confirmedInputs = 0;
const db = async (path: string) => {
  const stat = await lstat(path); assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const result = spawnSync('python3', ['-c',
    'import sqlite3,json,pathlib,sys\n' +
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)\n' +
    'db.row_factory=sqlite3.Row\n' +
    'print(json.dumps([dict(r) for r in db.execute("SELECT kind,id,owner,data FROM records ORDER BY kind,id")]))\n' +
    'db.close()', path], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return { rows: JSON.parse(result.stdout), sha256: sha(await readFile(path)) };
};
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : '';
for (const path of index.final) {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString()), key = e.runtime + ':' + e.scenario;
  assert(['source', 'dist'].includes(e.runtime) && ['ready', 'blocked-dependency'].includes(e.scenario));
  assert(!seen.has(key)); seen.add(key);
  assert.equal(e.protocol, 'game-validation-debt-native-v1'); assert.equal(e.passed, true);
  assert.equal(e.failure, undefined); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.wholeGameAcceptance, false);
  assert.equal(e.fixtureAuthoredModelAndSource, true); assert.equal(e.directFixtureBaseline, true);
  assert.equal(e.actualMainSdk, true); assert.equal(e.actualBrowserInput, true);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const original of e.sourceAtStart) {
    const bytes = await readFile(join(workspace, original.path));
    assert.equal(bytes.length, original.bytes); assert.equal(sha(bytes), original.sha256);
  }
  const host = await db(join(e.root, 'agent/local.sqlite')), cloud = await db(join(e.root, 'api/server.sqlite'));
  assert.deepEqual(host.rows, e.rows.filter((r: any) => !(r.kind === 'runtime-lease' && r.id === 'agent')));
  assert.deepEqual(cloud.rows, e.apiRows);
  const rows = (kind: string) => host.rows.filter((r: any) => r.kind === kind).map((r: any) => JSON.parse(r.data));
  const record = (kind: string, id: string) => {
    const matches = rows(kind).filter((r: any) => r.id === id); assert.equal(matches.length, 1); return matches[0];
  };
  const payload = (ev: any) => {
    const p = record('trace-payload', ev.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, ev.payloadSha256); return JSON.parse(p.text);
  };
  const allEvents = rows('trace-event');
  let authenticatedEvents = 0;
  for (const head of rows('trace-head')) {
    let previous = ''; const events = allEvents.filter((ev: any) => ev.traceId === head.id).sort((a: any, b: any) => a.sequence - b.sequence);
    for (const [i, ev] of events.entries()) {
      const { hash: evHash, ...body } = ev; assert.equal(hash(body), evHash);
      assert.equal(ev.sequence, i + 1); assert.equal(ev.previousHash, previous);
      if (ev.payloadRef) payload(ev); previous = evHash; traceEvents++; authenticatedEvents++;
    }
    assert.equal(head.sequence, events.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(authenticatedEvents, allEvents.length, 'Every original event must belong to an authenticated chain');
  const events = allEvents.filter((ev: any) => ev.traceId === e.run.id).sort((a: any, b: any) => a.sequence - b.sequence);
  const ofKind = (kind: string) => events.filter((ev: any) => ev.kind === kind).map(payload);
  for (const cp of rows('goal-checkpoint')) {
    const { sha256, ...body } = cp; assert.equal(hash(body), sha256); checkpoints++;
  }
  const archives = rows('tool-detail').map((d: any) => {
    const p = record('tool-payload', d.id);
    assert.equal(d.id, sha(d.projectId + '\0' + d.runId + '\0' + d.toolCallId));
    assert.equal(sha(p.text), d.sha256); return { detail: d, body: JSON.parse(p.text) };
  });
  for (const call of e.calls) {
    const found = archives.filter((a: any) => a.detail.toolCallId === call.id); assert.equal(found.length, 1);
    const a = found[0]; assert.equal(a.detail.name, call.name); assert.deepEqual(a.body.arguments, call.args);
    const rejectedPhase = e.scenario === 'blocked-dependency' && call.id === 'validation-debt-6';
    assert.equal(a.detail.isError, rejectedPhase);
    if (rejectedPhase) {
      assert.equal(a.body.result.details.failed, true);
      assert(text(a.body.result.content).includes('前置阶段尚未完成'));
      assert.equal(call.args.steps[0].status, 'pending');
      assert.deepEqual(call.args.steps[1].dependsOn, [call.args.steps[0].id]);
      assert.deepEqual(e.proposed, e.transitions.find((t: any) => t.stage === 'before-native-turn-6').plan);
    }
    assert(ofKind('model.attempt.finished').some((p: any) => p.content?.some((c: any) => c.id === call.id &&
      c.name === call.name && JSON.stringify(c.arguments) === JSON.stringify(call.args))));
  }
  for (const wire of e.wires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    assert.equal(sha(wire.reply), wire.replySha256); requests++;
  }
  const transport = (body: any) => JSON.stringify([body.messages, body.tools, body.tool_choice,
    body.max_tokens, body.max_completion_tokens, body.parallel_tool_calls]);
  const upstreams = new Set<any>(e.wires), modelRequests = new Set<any>(ofKind('model.request'));
  for (const wire of e.gatewayWires) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes);
    assert(ofKind('model.http_request').some((p: any) => p.requestBody.sha256 === wire.sha256 &&
      p.requestBody.bytes === wire.bytes));
    const actual = transport(JSON.parse(wire.body)), original = [...upstreams].find(w => transport(JSON.parse(w.body)) === actual),
      modelRequest = [...modelRequests].find(p => transport(p) === actual);
    assert(original && modelRequest, 'Actual transport must match both native Trace and received loopback provider request');
    upstreams.delete(original); modelRequests.delete(modelRequest);
  }
  assert.equal(upstreams.size, 0); assert.equal(modelRequests.size, 0);
  assert.equal(e.gatewayWires.length, e.wires.length);
  const before = e.transitions.find((t: any) => t.stage === 'before-native-turn-6');
  assert.equal(before.goal.runtime.validationDebt, 4);
  assert.equal(before.goal.runtime.activity.sourceChanges, 4);
  const beforeCp = record('goal-checkpoint', before.goal.runtime.checkpointId);
  assert.deepEqual(beforeCp.runtime, before.goal.runtime);
  assert.equal(before.goal.runtime.sourceVersion, e.sourceBeforePlay);
  const writes = e.calls.filter((c: any) => c.name === 'write_file'); assert.equal(writes.length, e.scenario === 'ready' ? 5 : 4);
  for (const [i, call] of writes.entries()) {
    assert.equal(call.args.path, 'native-progress.js');
    assert.equal(call.args.content, 'export const fixtureRevision = ' + (i + 1) + ';\n');
    assert(rows('goal-checkpoint').some((cp: any) => cp.input.operation?.name === 'write_file' &&
      cp.input.operation.argsSha256 === hash(call.args) && cp.input.operation.succeeded &&
      cp.runtime.validationDebt === (i < 4 ? i + 1 : 1)));
    nativeWrites++;
  }
  const preparations = ofKind('goal.request.prepared'), decisions = ofKind('goal.action.arbitrated');
  for (const p of preparations) {
    const { sha256, ...body } = p; assert.equal(hash(body), sha256);
    assert.equal(p.executesTool, false); assert.equal(p.grantsAcceptance, false);
  }
  for (const d of decisions) {
    const { sha256, progressGranted: _, executesTool: __, grantsAcceptance: ___, ...body } = d;
    assert.equal(hash(body), sha256);
    const { sha256: ssha, ...snapshot } = d.snapshot; assert.equal(hash(snapshot), ssha);
    assert(preparations.some((p: any) => p.sha256 === d.snapshot.preparation.sha256));
    const ordered = [...d.snapshot.candidates].sort((a: any, b: any) => b.priority - a.priority || a.key.localeCompare(b.key));
    const first = ordered.find((c: any) => !c.reasons.length);
    assert.deepEqual(d.selected, first && { kind: first.kind, key: first.key });
    for (const c of d.candidates) assert.equal(c.status, c.reasons.length ? 'unavailable' :
      c.key === first.key && c.kind === first.kind ? 'selected' : 'deferred');
  }
  const gate = e.scenario === 'ready'
    ? decisions.find((d: any) => d.snapshot.planIntent?.action === 'playtest' && d.snapshot.gameStage?.validationDebt === 4)
    : decisions.at(-1);
  assert(gate); assert.equal(gate.snapshot.gameStage.input.status, 'unknown');
  assert.equal(gate.snapshot.gameStage.wholeGameVerified, false);
  const scheduling = gate.snapshot.preparation.records.find((r: any) => r.facts.operation === 'verification-scheduling');
  assert(scheduling); assert.equal(scheduling.facts.validationDebt, 4); assert.equal(scheduling.facts.acceptanceGranted, false);
  const plays = rows('playtest'); assert.equal(plays.length, e.scenario === 'ready' ? 2 : 1);
  for (const play of plays) {
    assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1); assert.equal(play.rendering, 'browser-window');
    const folder = join(e.root, 'agent/playtests', e.owner, play.id),
      recipeBytes = await readFile(join(folder, 'browser-recipe.json')), recipe = JSON.parse(recipeBytes.toString()),
      inputBytes = await readFile(join(folder, 'browser-inputs.json')), inputs = JSON.parse(inputBytes.toString()),
      traceBytes = await readFile(join(folder, 'trace.json')), trace = JSON.parse(traceBytes.toString());
    assert.equal(sha(recipeBytes), play.browserInputRecipe.sha256);
    assert.equal(sha(inputBytes), play.browserInputLog.sha256); assert.equal(inputs.receipts.length, 1);
    const receipt = inputs.receipts[0]; assert.equal(receipt.provenance, 'host-browser-rpc');
    assert.equal(receipt.protocol, 'browser-input-receipt-v1'); assert.equal(receipt.command.operation, 'PRESS_KEY');
    assert.equal(receipt.command.key, 'Space'); assert(receipt.sourceWebContentsId > 0);
    assert(BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs));
    assert.equal(inputs.playtestId, play.id); assert.equal(inputs.sourceSha256, play.sourceSha256);
    assert.equal(inputs.runId, play.runId); assert.equal(recipe.receiptsSha256, sha(inputBytes));
    assert.equal(recipe.traceSha256, sha(traceBytes)); assert.deepEqual(recipe.commands, [receipt.command]);
    const transition = trace.find((t: any) => t.receipt?.rpcCommandId === receipt.rpcCommandId);
    const before = trace.flatMap((t: any) => [t.observation, t.after, t.observedState])
      .find((o: any) => o?.id === receipt.observationId);
    assert(transition && before); assert.deepEqual(transition.receipt, receipt);
    assert.equal(before.gameState.presses, 0); assert.equal(transition.after.gameState.presses, 1);
    assert.equal(transition.after.id, receipt.afterObservationId); assert.equal(play.lastObservedState.phase, 'done');
    assert.equal(sha(await readFile(join(folder, 'screenshot.png'))), play.screenshotSha256);
    const preview = record('game-preview', play.previewId); assert.equal(hash(preview.snapshot.files), play.sourceSha256);
    for (const f of preview.snapshot.files) {
      const bytes = await readFile(join(preview.folder, 'project', f.path));
      assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256);
    }
    confirmedInputs++;
  }
  if (e.scenario === 'ready') {
    assert.equal(gate.selected.kind, 'execution');
    assert.equal(gate.candidates.find((c: any) => c.kind === 'execution').priority, 95);
    assert.equal(scheduling.status, 'ready'); assert.equal(scheduling.facts.disposition, 'selected');
    const call = e.calls.find((c: any) => c.name === 'run_browser_playtest'), body = JSON.parse(e.wires[call.wireIndex].body);
    assert.deepEqual(body.tools.map((t: any) => t.function.name), ['run_browser_playtest']);
    assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'run_browser_playtest' } });
    assert(ofKind('goal.action.executed').some((p: any) => p.decisionSha256 === gate.sha256 &&
      p.toolCallId === call.id && p.executesTool === true && p.progressGranted === false));
    const play = record('playtest', e.replayed.id), cp = e.transitions.find((t: any) => t.stage === 'current-input-receipt');
    assert.equal(cp.goal.runtime.validationDebt, 0);
    assert(cp.goal.runtime.verifiedEvidence.some((v: any) => v.kind === 'playtest' && v.ref === play.id &&
      v.sourceVersion === e.sourceBeforePlay));
    const changed = e.transitions.find((t: any) => t.stage === 'input-receipt-invalidated-by-edit');
    assert.equal(changed.goal.runtime.validationDebt, 1); assert.equal(changed.goal.runtime.activity.sourceChanges, 5);
    assert.equal(changed.goal.runtime.sourceVersion, e.sourceAfterEdit); assert.notEqual(e.sourceAfterEdit, e.sourceBeforePlay);
    assert(!changed.goal.runtime.verifiedEvidence.some((v: any) => v.kind === 'playtest' && v.sourceVersion === e.sourceAfterEdit));
    const completion = e.finalPlan.steps[0].completion;
    assert.equal(completion.sourceVersion, e.sourceBeforePlay); assert.equal(completion.evidence[0].ref, play.id);
    assert.equal(completion.evidence[0].replay.mediaFidelityVerified, false);
    assert(decisions.some((d: any) => d.snapshot.gameStage?.sourceVersion === e.sourceAfterEdit &&
      d.snapshot.gameStage.input.status === 'unknown' && d.snapshot.gameStage.wholeGameVerified === false));
  } else {
    assert.equal(scheduling.status, 'blocked'); assert.equal(scheduling.facts.disposition, 'deferred');
    assert(scheduling.reasons.includes('verification-deferred'));
    assert(scheduling.reasons.some((r: string) => r.includes('active-structured-step-missing')));
    assert(!e.calls.some((c: any) => c.name === 'run_browser_playtest'));
    assert.equal(ofKind('goal.action.executed').length, 0);
  }
  assert.equal(record('agent-goal', e.goal.id).status, 'active');
  for (const kind of ['goal-completion-candidate', 'subagent-task']) assert.equal(rows(kind).length, 0);
  for (const kind of ['generation', 'perception-job']) assert.equal(cloud.rows.filter((r: any) => r.kind === kind).length, 0);
  assert(e.http.every((r: any) => r.method === 'GET' && r.status === 200 &&
    r.url === '/api/generations/history?projectId=' + e.project.id + '&limit=100'));
  captures.push({ key, path, sha256: sha(bytes), databaseSha256: host.sha256, apiDatabaseSha256: cloud.sha256,
    mainRequests: e.turn, nativeWrites: writes.length, actualInputs: plays.length, passed: true });
}
for (const runtime of ['source', 'dist']) for (const scenario of ['ready', 'blocked-dependency']) assert(seen.has(runtime + ':' + scenario));
const historical = await Promise.all(index.historical.map(async (path: string) => {
  const bytes = await readFile(path), e = JSON.parse(bytes.toString());
  return { path, sha256: sha(bytes), passedAtCapture: e.passed, failure: e.failure, usedForCurrentPass: false };
}));
const result = { protocol: 'game-validation-debt-native-audit-v1', passed: true, indexSha256: sha(indexBytes),
  captures, historical, totals: { captures: captures.length, requests, checkpoints, traceEvents, nativeWrites, confirmedInputs },
  fixtureAuthoredModelAndSource: true, realProviderCalls: 0, evaluatedCaseWrites: 0, wholeGameAcceptance: false,
  limitations: ['direct free baseline and deterministic model replies', 'asset competitor is not ready in these native cases',
    'blocked dependency case proves native schema refusal with unchanged plan; scheduling retains unavailable prerequisite diagnostics',
    'one supplied input assertion does not prove core-loop, motion or audiovisual fidelity'] };
await writeFile(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, sha256: sha(await readFile(output)), ...result.totals, passed: true }));
