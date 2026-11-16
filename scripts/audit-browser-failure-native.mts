import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { playtestBrowserFailureSchema } from '../packages/shared/system-one.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { readPlaytestTrace, playtestTraceContext } from '../apps/agent/playtest-trace.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
/** Independently inspect originals, without Store migration, input replay or evaluated project writes. */
export async function auditBrowserFailureNative(path: string) {
  path = resolve(path);
  const bytes = await readFile(path), e = JSON.parse(bytes.toString()), root = dirname(path);
  assert.equal(e.dir, root);
  assert.equal(e.paidCalls, 0); assert.equal(e.providerRequests, 0);
  assert.equal(e.fidelityAcceptance, false); assert.equal(e.fullGoalComplete, false);
  const expected: Record<string, string[]> = {
    'observer-exception': ['init', 'observer-observe', 'observer-exception', 'not_executed'],
    'capture-failure': ['screenshot', 'capture-page', 'capture-failed', 'not_executed'],
    'input-unknown': ['act', 'action-settle', 'renderer-evaluation-failed', 'unknown'],
    'input-disconnected': ['act', 'rpc-response', 'worker-ended', 'unknown'],
    'viewport-failure': ['init', 'viewport-readback', 'viewport-size-mismatch', 'not_executed'],
  };
  assert(expected[e.boundary]);
  const runtime = e.runtime.mode === 'frozen-release'
    ? await authenticateReferenceRuntime(e.runtime.root, e.runtime.sha256) : undefined;
  if (runtime) assert.equal(e.exitAuthentication.sha256, runtime.sha256);
  const paths = [join(root, 'agent/local.sqlite'), join(root, 'api/server.sqlite')];
  const before = await Promise.all(paths.map(async p => hash(await readFile(p))));
  const agent = new DatabaseSync(paths[0], { readOnly: true });
  const api = new DatabaseSync(paths[1], { readOnly: true });
  agent.exec('BEGIN'); api.exec('BEGIN');
  let result;
  try {
    const rows = (kind: string, db = agent) => (db.prepare(
      'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
    ).all(kind, e.owner) as { data: string }[]).map(row => JSON.parse(row.data));
    const get = (kind: string, id: string) => {
      const row = agent.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, id, e.owner) as { data: string } | undefined;
      assert(row, kind + ':' + id); return JSON.parse(row.data);
    };
    const job = get('playtest', e.playtest.id);
    const { ownerId, ...publicJob } = job;
    assert.equal(ownerId, e.owner); assert.deepEqual(publicJob, e.playtest);
    assert.equal(rows('playtest').length, 1);
    assert.equal(job.projectId, e.projectId); assert.equal(job.sessionId, e.sessionId);
    assert.equal(job.status, expected[e.boundary][3] === 'unknown' ? 'interrupted' : 'failed');
    assert.equal(job.inputActions, 0);
    assert.deepEqual(job.requestIds, []);
    assert.equal(rows('usage', api).length, 0);
    const project = get('project', e.projectId);
    assert.equal(hash(await readFile(join(project.root, 'index.html'))), e.sourceSha256);
    assert.equal((await snapshotEngineProject(project.root, false, false)).sha256, job.sourceSha256);
    const tracePath = join(root, 'agent/playtests', e.owner, job.id, 'trace.json');
    assert.equal(e.tracePath, tracePath);
    const traceBytes = await readFile(tracePath), trace = JSON.parse(traceBytes.toString());
    assert.equal(hash(traceBytes), e.traceSha256); assert.deepEqual(trace, e.trace);
    assert.equal(trace.filter((v: any) => v.executed).length, 0);
    const failures = trace.filter((v: any) => v.browserFailure).map((v: any) =>
      playtestBrowserFailureSchema.parse(v.browserFailure));
    assert.equal(failures.length, job.browserFailureCount);
    assert.deepEqual(failures.slice(-6), job.browserFailures);
    const first = failures[0]; assert(first);
    assert.deepEqual([first.operation, first.stage, first.reason, first.outcome], expected[e.boundary]);
    assert.equal(first.disposition, 'stopped');
    for (const failure of failures) {
      assert.equal(failure.sourceSha256, job.sourceSha256);
      assert.equal(failure.playtestId, job.id); assert.equal(failure.acceptance, false);
    }
    const keyReports = job.resourceLoads.entries.filter((v: any) => v.path === 'key-report.png');
    assert.deepEqual(keyReports, e.keyReports);
    for (const row of keyReports) {
      const media = await readFile(join(project.root, row.path));
      assert.equal(row.sha256, hash(media)); assert.equal(row.bytes, media.length);
    }
    const inputs = keyReports.reduce((n: number, v: any) => {
      assert.equal(v.httpStatus, 200);
      return n + v.requests;
    }, 0);
    assert.equal(inputs, expected[e.boundary][3] === 'unknown' ? 1 : 0);
    assert.equal(inputs, e.inputRequests);
    if (job.screenshotSha256)
      assert.equal(hash(await readFile(join(dirname(tracePath), 'screenshot.png'))), job.screenshotSha256);
    const events = rows('trace-event'), heads = rows('trace-head');
    let payloads = 0;
    const failureEvents: unknown[] = [];
    for (const head of heads) {
      let previous = '';
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      for (const [i, event] of chain.entries()) {
        const { hash: seal, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(hash(JSON.stringify(body)), seal); previous = seal;
        if (event.payloadRef) {
          const p = get('trace-payload', event.payloadRef);
          assert.equal(hash(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256); payloads++;
          const value = JSON.parse(p.text);
          if (event.name === 'playtest.browser_failure') failureEvents.push(value.browserFailure);
          if (event.name === 'playtest.finished') assert.deepEqual(value.playtest, publicJob);
        }
        assert.notEqual(event.name, 'model.decision.request');
      }
      assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    }
    assert.deepEqual(failureEvents, failures);
    const page = await readPlaytestTrace(tracePath);
    assert.equal(page.snapshot, e.traceSha256);
    const projection = JSON.parse(playtestTraceContext({
      playtestId: job.id, sourceSha256: job.sourceSha256, status: job.status, diagnostic: page.diagnostic,
    })!);
    assert.equal(projection.recentBrowserFailures[0].failure.reason, first.reason);
    result = { evidence: path, evidenceSha256: hash(bytes), boundary: e.boundary, runtime,
      traceSha256: e.traceSha256, events: events.length, payloads, failureRecords: failures.length,
      nativeInputReportRequests: inputs, confirmedInputActions: 0,
      originalDatabasesUnchanged: true, sourceBoundFailure: true, unknownInputNotReplayed: true,
      paidCalls: 0, fidelityAcceptance: false, fullGoalComplete: false };
    agent.exec('COMMIT'); api.exec('COMMIT');
  } catch (error) {
    agent.exec('ROLLBACK'); api.exec('ROLLBACK'); throw error;
  } finally { agent.close(); api.close(); }
  assert.deepEqual(await Promise.all(paths.map(async p => hash(await readFile(p)))), before);
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    evidence: { type: 'string', multiple: true }, output: { type: 'string' },
  } });
  assert(values.output && values.evidence?.length);
  const cases = [];
  for (const path of values.evidence) cases.push(await auditBrowserFailureNative(path));
  await writeFile(resolve(values.output), JSON.stringify({
    protocol: 'lightmao-browser-failure-native-audit-v1', cases,
    readOnlyOriginalDatabasesAuthenticated: true, paidCalls: 0, fidelityAcceptance: false, fullGoalComplete: false,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ output: resolve(values.output), cases: cases.length,
    events: cases.reduce((n, c) => n + c.events, 0), paidCalls: 0, fullGoalComplete: false }));
}
