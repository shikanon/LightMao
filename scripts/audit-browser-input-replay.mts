import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const operations = ['TYPE_TEXT', 'SELECT', 'CLICK', 'PRESS_KEY', 'SCROLL_DOWN', 'SCROLL_UP', 'WAIT'];
const keys: Record<string, string> = { UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right',
  SPACE: 'Space', ENTER: 'Return', ESCAPE: 'Escape', SHIFT: 'Shift' };
const inputCount = (commands: any[]) => commands.filter(c => !['WAIT', 'SCROLL_DOWN', 'SCROLL_UP'].includes(c.operation)).length;
const core = ({ requestId: _, maxDurationSeconds: __, captureTargets: ___, audioSampleSeconds: ____,
  audioSampleWhen: _____, videoSample: ______, motionProbe: _______, ...rest }: any) => rest;
const matches = (c: any, state: any) => {
  const v = c.field.split('.').reduce((s: any, key: string) => s?.[key], state);
  return v !== undefined && (c.op === 'eq' ? v === c.value : c.op === 'ne' ? v !== c.value :
    c.op === 'truthy' ? !!v : c.op === 'gte' ? v >= c.value : c.op === 'lte' && v <= c.value);
};

/** Builtins only. Read original databases and byte archives; no application
 * verifiers, migrations, inputs, model calls, project writes or goal changes. */
export async function auditBrowserInputReplay(path: string) {
  path = resolve(path);
  const inventory = new Map<string, { path: string; bytes: number; sha256: string }>();
  const read = async (p: string) => {
    const s = await lstat(p); assert(s.isFile() && !s.isSymbolicLink(), p);
    const bytes = await readFile(p), row = { path: p, bytes: bytes.length, sha256: sha(bytes) };
    const previous = inventory.get(p); if (previous) assert.deepEqual(previous, row, p);
    inventory.set(p, row); return bytes;
  };
  const originalEvidence = await read(path), e = JSON.parse(originalEvidence.toString()), root = dirname(path);
  assert.equal(e.root, root); assert.equal(e.protocol, 'browser-input-replay-native-v1');
  assert.equal(e.passed, true); assert.equal(e.fixtureAuthored, true);
  assert.equal(e.paidCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const pin of e.sourceAtStart) assert.equal(sha(await read(resolve(pin.path))), pin.sha256);
  const dbPath = join(root, 'agent/local.sqlite'), beforeDatabase = sha(await read(dbPath));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = (kind: string) => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, e.owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const r = db.prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
      .get(kind, e.owner, id) as { data: string } | undefined;
    assert(r, kind + ':' + id); return JSON.parse(r.data);
  };
  db.exec('BEGIN');
  const originals = new Map<string, any>();
  const cases: any[] = [];
  let events = 0, payloads = 0;
  try {
    for (const [kind, expected] of Object.entries(e.records)) {
      const actual = rows(kind); assert.deepEqual(actual, expected, kind);
    }
    const jobs = rows('playtest'); assert.equal(jobs.length, 9);
    for (const job of jobs) {
      assert.equal(job.projectId, e.project.id); assert.equal(job.sessionId, e.session.id);
      assert.equal(job.runId, e.run); assert.equal(job.rendering, 'browser-window'); assert(!job.engineJobId);
      const preview = get('game-preview', job.previewId);
      assert.equal(preview.ownerId, e.owner); assert.equal(preview.projectId, job.projectId);
      assert.equal(preview.sessionId, job.sessionId); assert.equal(preview.runId, job.runId);
      assert.equal(preview.sourceSha256, job.sourceSha256);
      assert.equal(preview.snapshot.sha256, job.sourceSha256);
      assert.equal(digest(preview.snapshot.files), job.sourceSha256);
      assert.equal(preview.folder, join(root, 'agent/playtests', e.owner, job.previewId));
      let totalBytes = 0;
      for (const file of preview.snapshot.files) {
        assert(!file.path.split('/').some((s: string) => !s || s === '..' || s === '.'));
        const bytes = await read(join(preview.folder, 'project', file.path));
        assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes); totalBytes += bytes.length;
      }
      assert.equal(totalBytes, preview.snapshot.totalBytes);
      const directory = join(root, 'agent/playtests', e.owner, job.id);
      const inputBytes = await read(join(directory, 'browser-inputs.json'));
      assert.equal(sha(inputBytes), job.browserInputLog.sha256);
      assert.equal(inputBytes.length, job.browserInputLog.bytes);
      const input = JSON.parse(inputBytes.toString());
      assert.equal(input.version, 'browser-input-archive-v1');
      for (const key of ['playtestId', 'projectId', 'sessionId', 'runId', 'sourceSha256'])
        assert.equal(input[key], key === 'playtestId' ? job.id : job[key]);
      const traceBytes = await read(join(directory, 'trace.json')), trace = JSON.parse(traceBytes.toString());
      const executed = trace.filter((r: any) => r.executed);
      assert.equal(executed.length, input.receipts.length);
      const observations = new Map<string, any>();
      for (const r of trace) for (const k of ['observedState', 'observation', 'after', 'stopMatch', 'stopHoldObservation', 'finalObservation']) {
        const o = r?.[k]; if (!o?.id) continue;
        const previous = observations.get(o.id);
        if (previous) assert.deepEqual(previous.gameState, o.gameState);
        observations.set(o.id, o);
      }
      let previous: any;
      for (const [i, receipt] of input.receipts.entries()) {
        assert.equal(receipt.protocol, 'browser-input-receipt-v1'); assert.equal(receipt.provenance, 'host-browser-rpc');
        assert.equal(receipt.commandIndex, i + 1); assert(receipt.rpcCommandId > 0 && receipt.sourceWebContentsId > 0);
        assert(BigInt(receipt.endedMonotonicNs) >= BigInt(receipt.startedMonotonicNs));
        if (previous) {
          assert.equal(receipt.sourceWebContentsId, previous.sourceWebContentsId);
          assert(receipt.rpcCommandId > previous.rpcCommandId);
          assert(BigInt(receipt.startedMonotonicNs) >= BigInt(previous.endedMonotonicNs));
        }
        const before = observations.get(receipt.observationId), after = observations.get(receipt.afterObservationId);
        assert(before && after); assert.notEqual(receipt.observationId, receipt.afterObservationId);
        assert.deepEqual(executed[i].receipt, receipt); assert.equal(executed[i].after.id, after.id);
        const command = receipt.command, action = before.actions.find((a: any) => a.id === command.actionId);
        assert(action); assert.equal(action.operation, command.operation);
        assert.equal(executed[i].executed, command.operation);
        const decision = trace.slice(0, trace.indexOf(executed[i])).findLast((r: any) => r.decision);
        assert.equal(decision.observation.id, before.id); assert.equal(decision.decision.action.id, command.actionId);
        assert.equal(decision.decision.operation, command.operation);
        if (command.target) assert.deepEqual(command.target, { node: action.node, label: action.label });
        if (command.operation === 'PRESS_KEY') {
          assert.equal(command.key, keys[action.key] || action.key); assert.equal(command.holdMs, action.holdMs);
          assert(BigInt(receipt.endedMonotonicNs) - BigInt(receipt.startedMonotonicNs) >= BigInt(command.holdMs - 5) * 1000000n);
        }
        if (command.operation === 'WAIT') {
          assert.equal(command.actionId, 'wait'); assert.equal(command.waitMs, 1000);
          assert(BigInt(receipt.endedMonotonicNs) - BigInt(receipt.startedMonotonicNs) >= 950000000n);
        }
        if (command.operation.startsWith('SCROLL_')) {
          assert.equal(command.x, 500); assert.equal(command.y, 350); assert.equal(command.deltaX, 0);
          assert.equal(command.deltaY, command.operation === 'SCROLL_DOWN' ? -500 : 500);
        }
        if (command.operation === 'SELECT') assert.equal(command.value, action.value);
        previous = receipt;
      }
      const commands = input.receipts.map((r: any) => r.command);
      assert.equal(inputCount(commands), job.inputActions);
      assert.deepEqual(observations.get(job.lastObservation.id)?.gameState, job.lastObservedState);
      const saved = get('browser-playtest-request', job.id);
      assert.equal(digest(saved.request), saved.sha256); assert.equal(saved.sha256, job.browserRequestSha256);
      for (const key of ['projectId', 'sessionId', 'runId']) assert.equal(saved[key], job[key]);
      assert.equal(saved.request.requestId, job.requestId); assert.equal(saved.request.goal, job.goal);
      assert.deepEqual(saved.request.stopWhen, job.stopWhen);
      assert.deepEqual(saved.request.assertions, job.assertions.map((a: any) => ({
        field: a.field, op: a.op, ...(a.value === undefined ? {} : { value: a.value }),
        ...(a.timing === undefined ? {} : { timing: a.timing }),
      })));
      const sealedObservation = async (evidence: any, conditions: any[]) => {
        assert(evidence && evidence.evidenceRef && !evidence.evidenceRef.includes('/'));
        const bytes = await read(join(directory, evidence.evidenceRef));
        assert.equal(sha(bytes), evidence.evidenceSha256); assert.equal(bytes.length, evidence.evidenceBytes);
        const observed = JSON.parse(bytes.toString());
        for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256']) assert.equal(observed[key], job[key]);
        assert.equal(observed.playtestId, job.id); assert.equal(observed.observationId, evidence.observationId);
        assert.equal(observed.step, evidence.step); assert.deepEqual(observed.state, observations.get(observed.observationId)?.gameState);
        assert(conditions.every(c => matches(c, observed.state))); return observed;
      };
      if (job.stopAfterEvidence) await sealedObservation(job.stopAfterEvidence, job.stopWhen.after);
      if (job.stopEvidence) await sealedObservation(job.stopEvidence.match, job.stopWhen.all);
      for (const a of job.assertions) if (a.evidence) await sealedObservation(a.evidence, [a]);
      for (const target of job.captureTargets || []) {
        const observed = await sealedObservation(target.evidence, target.all);
        assert.equal(observed.captureTarget.id, target.id);
        assert(observed.captureTarget.observedForMs >= target.afterMs);
        const capture = job.captures.find((c: any) => c.id === target.evidence.captureId);
        assert(capture); assert.equal(capture.sourceSha256, job.sourceSha256);
        assert.equal(capture.observationId, observed.observationId);
        assert.equal(capture.sha256, target.evidence.captureSha256);
        assert.equal(sha(await read(join(directory, capture.id + '.jpg'))), capture.sha256);
        const receipt = input.receipts.find((r: any) => r.command.actionId === target.beforeActionId);
        assert(receipt && Date.parse(capture.capturedAt) <= Date.parse(receipt.startedAt));
      }
      if (job.screenshotSha256) assert.equal(sha(await read(join(directory, 'screenshot.png'))), job.screenshotSha256);
      if (job.status === 'passed') {
        assert.equal(job.completionReason, 'stop-when'); assert.equal(job.stopEvidence.satisfied, true);
        assert.notEqual(job.stopAfterEvidence.observationId, job.stopEvidence.match.observationId);
        assert(job.stopAfterEvidence.step <= job.stopEvidence.match.step);
        assert(job.stopWhen.all.every((c: any) => matches(c, job.lastObservedState)));
        assert(job.assertions.every((a: any) => a.passed));
        for (const a of job.assertions) if (a.timing !== 'ever') assert(matches(a, job.lastObservedState));
        const recipeBytes = await read(join(directory, 'browser-recipe.json'));
        assert.equal(sha(recipeBytes), job.browserInputRecipe.sha256); assert.equal(recipeBytes.length, job.browserInputRecipe.bytes);
        const recipe = JSON.parse(recipeBytes.toString());
        assert.equal(recipe.version, 'browser-input-recipe-v1'); assert.equal(recipe.timing, 'host-command-durations-only');
        assert.equal(recipe.playtestId, job.id);
        for (const key of ['projectId', 'sessionId', 'runId', 'sourceSha256']) assert.equal(recipe[key], job[key]);
        assert.equal(recipe.requestSha256, saved.sha256); assert.equal(recipe.receiptsSha256, sha(inputBytes));
        assert.equal(recipe.traceSha256, sha(traceBytes)); assert.equal(recipe.commandsSha256, digest(commands));
        assert.deepEqual(recipe.commands, commands); assert.deepEqual(recipe.request, saved.request);
        originals.set(job.id, recipe);
      } else assert.equal(job.browserInputRecipe, undefined);
      if (job.inputReplay) {
        assert.equal(job.inputReplay.baselinePlaytestId, e.baseline.id);
        assert.equal(job.inputReplay.recipeSha256, e.recipe.recipeSha256);
        assert.equal(job.inputReplay.confirmedCommands, commands.length);
        assert.equal(job.inputReplay.totalCommands, 7);
        assert.equal(job.inputReplay.scope, 'same-browser-input-commands');
        assert.equal(job.inputReplay.timing, 'host-command-durations-only'); assert.equal(job.inputReplay.acceptance, false);
        assert.deepEqual(job.requestIds, []);
        assert.deepEqual(commands, e.recipe.commands.slice(0, commands.length));
        assert.deepEqual(core(saved.request), core(get('browser-playtest-request', e.baseline.id).request));
      }
      const reports = Object.fromEntries(job.resourceLoads.entries.filter((r: any) => r.path.startsWith('report-'))
        .map((r: any) => [r.path, r.requests]));
      const reportFor: Record<string, string> = { TYPE_TEXT: 'type', SELECT: 'select', CLICK: 'click',
        PRESS_KEY: 'key', SCROLL_DOWN: 'down', SCROLL_UP: 'up' };
      const expectedReports: Record<string, number> = {};
      for (const c of commands) if (reportFor[c.operation]) expectedReports['report-' + reportFor[c.operation] + '.png'] = 1;
      if (job.status === 'interrupted') expectedReports['report-key.png'] = 1;
      assert.deepEqual(reports, expectedReports);
      for (const r of job.resourceLoads.entries) {
        const file = preview.snapshot.files.find((f: any) => f.path === r.path);
        assert(file); assert.equal(r.sha256, file.sha256); assert.equal(r.bytes, file.bytes); assert.equal(r.httpStatus, 200);
      }
      cases.push({ playtestId: job.id, status: job.status, commands: commands.length,
        confirmedInputs: job.inputActions, reports, sealedRecipe: !!job.browserInputRecipe });
    }
    assert.deepEqual(originals.get(e.baseline.id).commands.map((c: any) => c.operation), operations);
    assert.deepEqual(originals.get(e.replayed.id).commands, originals.get(e.baseline.id).commands);
    assert.notEqual(originals.get(e.replayed.id).sourceSha256, originals.get(e.baseline.id).sourceSha256);
    assert.equal(e.recipe.recipeSha256, get('playtest', e.baseline.id).browserInputRecipe.sha256);
    for (const c of e.cases) {
      if (c.snapshot) assert.equal(digest(c.snapshot.files), c.snapshot.sha256);
      if (c.result.id) {
        const { runtimeSummary: _, priorRulePass: __, source: ___, logRef: ____, ...publicResult } = c.result;
        const { ownerId: _____, ...stored } = get('playtest', c.result.id); assert.deepEqual(publicResult, stored);
      } else assert(c.result.error);
    }
    const expected = new Map([
      ['key-drift', ['failed', 3]], ['hold-drift', ['failed', 3]], ['coordinate-drift', ['failed', 2]],
      ['early-stop', ['failed', 3]], ['exhausted', ['failed', 7]], ['assertion-drift', ['failed', 7]],
      ['unknown-input', ['interrupted', 3]],
    ]);
    for (const [name, [status, commands]] of expected) {
      const c = e.cases.find((v: any) => v.name === name); assert(c);
      assert.equal(c.result.status, status); assert.equal(c.result.inputReplay.confirmedCommands, commands);
    }
    const unknown = e.cases.find((c: any) => c.name === 'unknown-input').result;
    assert.equal(unknown.browserFailures[0].outcome, 'unknown'); assert.equal(unknown.browserFailures[0].disposition, 'stopped');
    const coordinate = e.cases.find((c: any) => c.name === 'coordinate-drift').result;
    assert.equal(coordinate.browserFailures[0].reason, 'browser-replay-command-mismatch');
    assert.equal(coordinate.browserFailures[0].outcome, 'not_executed');
    for (const t of e.tampering) {
      assert.equal(sha(await read(t.path)), t.originalSha256);
      assert.equal(sha(await read(t.retained)), t.changedSha256);
      assert.notEqual(t.changedSha256, t.originalSha256); assert(t.result.error && !t.result.id);
    }
    assert.equal(e.tampering.length, 5);
    const decisions = e.requests.filter((r: any) => r.path === '/api/v1/systemone');
    assert.equal(decisions.length, 7); assert.equal(e.requests.length, 8);
    assert.equal(e.requests.filter((r: any) => r.path === '/chat/completions').length, 1);
    for (const [i, r] of decisions.entries()) assert.equal(JSON.parse(r.reply).answers.operation.choice, operations[i]);
    for (const r of e.requests) { assert.equal(sha(r.raw), r.sha256); assert.equal(sha(r.reply), r.replySha256); }
    const heads = rows('trace-head'), allEvents = rows('trace-event');
    for (const head of heads) {
      let previous = '';
      const chain = allEvents.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      for (const [i, event] of chain.entries()) {
        const { hash: seal, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(digest(body), seal); previous = seal; events++;
        if (event.payloadRef) {
          const p = get('trace-payload', event.payloadRef); assert.equal(sha(p.text), p.sha256);
          assert.equal(p.sha256, event.payloadSha256); payloads++;
        }
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    assert.equal(events, allEvents.length);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
  assert.equal(sha(await read(dbPath)), beforeDatabase);
  return { evidence: path, evidenceSha256: sha(originalEvidence), runtime: e.runtime, cases,
    originalFiles: [...inventory.values()], originalDatabasesUnchanged: true,
    sourceAndDispatchBytesAuthenticated: true, events, payloads,
    originalDecisionCalls: 7, originalTextCalls: 1, replayDecisionCalls: 0,
    recipeScope: 'same-browser-input-commands', timing: 'host-command-durations-only',
    wallClockGapsVerified: false, mediaFidelityVerified: false, fixtureAuthored: true,
    paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false };
}
const { values } = parseArgs({ options: { evidence: { type: 'string', multiple: true }, output: { type: 'string' } } });
assert(values.evidence?.length && values.output);
const audits = []; for (const path of values.evidence) audits.push(await auditBrowserInputReplay(path));
await writeFile(resolve(values.output), JSON.stringify({ protocol: 'browser-input-replay-independent-audit-v1',
  auditorSha256: sha(await readFile(new URL(import.meta.url))), audits,
  paidCalls: 0, fullGoalComplete: false }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output: resolve(values.output), audits: audits.length,
  originalFiles: audits.reduce((n, a) => n + a.originalFiles.length, 0), passed: true }));
