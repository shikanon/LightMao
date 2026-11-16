import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, lstat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent builtin-only auditor. No production archive/Store/protocol
// parser, migrations, sandbox, credential access or model runtime is imported.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
  originalAudit: { type: 'string' },
} });
assert(values.before && values.after && values.output && values.originalAudit);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = new Map<string, string>();
async function immutable(path: string) {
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
  const details = rows(db, owner, 'tool-detail');
  const archives = new Map(rows(db, owner, 'tool-payload').map(p => [p.id, p]));
  for (const d of details) {
    const p = archives.get(d.id); assert(p);
    assert.equal(d.ownerId, owner); assert.equal(sha(p.text), d.sha256);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError);
    if (d.sourceMutation) {
      const r = d.sourceMutation;
      assert.deepEqual(r, raw.result.details.sourceMutation);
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
        assert(effect.paths.every((p: string) => p.length <= 400 && !p.startsWith('/') &&
          p.split('/').every(part => part && part !== '..' && !part.startsWith('.'))));
        assert(/^[a-f0-9]{64}$/u.test(effect.argumentsSha256));
        assert(effect.resultSha256 === null ? effect.outcome === 'unknown' : /^[a-f0-9]{64}$/u.test(effect.resultSha256));
      }
    }
  }
  return { events, heads, details, archives, verifiedEvents,
    payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text),
    tool: (id: string) => {
      const d = details.find(d => d.toolCallId === id); assert(d);
      return { d, p: JSON.parse(archives.get(d.id).text) };
    } };
}
function wires(list: any[]) {
  return list.map(w => {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    return JSON.parse(w.body);
  });
}
const cases: any[] = [];
for (const [path, repaired] of [[values.before!, false], [values.after!, true]] as const) {
  const bytes = await immutable(path), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'native-directory-mutation-main-v1'); assert.equal(e.passed, repaired);
  assert.deepEqual(e.errors, []); assert.equal(e.fixtureAuthored, true);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.productionBudgetsChanged, false);
  for (const k of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[k], 0);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (repaired) for (const f of e.sourceAtStart) assert.equal(sha(await immutable(f.path)), f.sha256);
  const upstream = wires(e.wires), gateway = wires(e.gatewayWires);
  assert.equal(e.requests, repaired ? 6 : 5);
  assert.equal(upstream.length, e.requests); assert.equal(gateway.length, e.requests);
  for (const [i, body] of upstream.entries()) {
    assert.deepEqual(body.messages, gateway[i].messages); assert.deepEqual(body.tools, gateway[i].tools);
    assert.deepEqual(body.tool_choice, gateway[i].tool_choice);
  }
  const dbPath = join(dirname(resolve(path)), 'local.sqlite'), cloudPath = join(dirname(resolve(path)), 'server.sqlite');
  await immutable(dbPath); await immutable(cloudPath);
  const db = new DatabaseSync(dbPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN'); const n = authenticate(db, e.owner);
    assert.equal(n.heads.length, 1);
    const model = n.events.filter(v => v.kind === 'model.request'), http = n.events.filter(v => v.kind === 'model.http_request');
    assert.equal(model.length, e.requests); assert.equal(http.length, e.requests);
    const consumed = new Set<number>();
    for (const ev of http) {
      const sent = n.payload(ev).requestBody; assert.equal(sent.kind, 'utf8_string');
      const index = e.gatewayWires.findIndex((w: any) => w.sha256 === sent.sha256 && w.bytes === sent.bytes);
      assert(index >= 0 && !consumed.has(index)); consumed.add(index);
      const request = model.filter(v => v.traceId === ev.traceId && v.sequence < ev.sequence).at(-1); assert(request);
      const body = n.payload(request);
      assert.deepEqual(body.messages, gateway[index].messages); assert.deepEqual(body.tools, gateway[index].tools);
      assert.deepEqual(body.tool_choice, gateway[index].tool_choice);
    }
    const message = (i: number, id: string) => upstream[i].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
    for (const id of ['missing-parent', 'root-before']) assert.equal(!!message(2, id), !repaired);
    assert.equal(!!message(3, 'archive-missing'), !repaired);
    const old = n.tool('missing-parent'), reread = n.tool('archive-missing'), failed = n.tool('failed-write');
    assert.equal(old.d.state, 'failed'); assert.equal(old.d.id, e.missingRef);
    assert.equal(old.p.result.details.directoryObservation.status, 'missing');
    assert.equal(reread.p.result.details.inspection.archiveRef, old.d.id);
    assert(text(reread.p.result.content).endsWith('\n' + text(old.p.result.content)));
    assert.equal(failed.d.state, 'failed'); assert.equal(failed.p.result.details.outcome, 'failed');
    assert.equal(failed.p.arguments.path, e.failedPath);
    assert(text(failed.p.result.content).startsWith('ENAMETOOLONG: name too long, lstat '));
    if (repaired) {
      assert.equal(e.violations.length, 0);
      assert.equal(failed.d.sourceMutation.effects.length, 1);
      const effect = failed.d.sourceMutation.effects[0];
      assert.equal(effect.protocol, 'project-directory-effects-v1'); assert.equal(effect.operation, 'write_file');
      assert.equal(effect.outcome, 'unknown'); assert.deepEqual(effect.paths, ['scratch/nested']);
      assert.equal(effect.argumentsSha256, digest(failed.p.arguments));
      assert.equal(effect.resultSha256,
        digest({ ok: false, error: text(failed.p.result.content), code: 'ENAMETOOLONG' }));
      for (const [id, ref] of Object.entries(e.preservedRefs)) {
        assert(message(4, 'archive-' + id), 'Unrelated/file archive must survive directory-only effects');
        const original = n.tool(id), page = n.tool('archive-' + id);
        assert.equal(original.d.id, ref); assert.equal(page.p.result.details.inspection.archiveRef, ref);
        assert(text(page.p.result.content).endsWith('\n' + text(original.p.result.content)));
      }
    } else {
      assert.equal(e.violations.length, 3); assert.equal(failed.d.sourceMutation, undefined);
    }
    const freshIndex = repaired ? 5 : 4;
    assert(text(message(freshIndex, 'fresh-directory')?.content).includes('[]'));
    assert(text(message(freshIndex, 'fresh-root')?.content).includes('scratch'));
    const module = n.tool('fresh-module');
    assert(text(module.p.result.content).includes('scratch/nested/unit.js') &&
      text(module.p.result.content).includes('unresolved'));
    for (const dir of ['scratch', 'scratch/nested']) {
      const info = await lstat(join(e.project.root, dir));
      assert(info.isDirectory() && !info.isSymbolicLink());
    }
    assert.deepEqual(await readdir(join(e.project.root, 'scratch/nested')), []);
    assert.equal((await immutable(join(e.project.root, 'index.js'))).toString(),
      'import { unit } from "./scratch/nested/unit.js";\n');
    const run = rows(db, e.owner, 'run').find(r => r.id === e.run.id); assert(run);
    assert.equal(run.goalId, undefined); assert.equal(run.workMode, 'act'); assert.equal(run.status, 'completed');
    for (const [database, kind] of [[db, 'agent-goal'], [db, 'playtest'], [cloud, 'generation'], [cloud, 'perception-job']] as const)
      assert.equal(rows(database, e.owner, kind).length, 0);
    cases.push({ evidence: resolve(path), sha256: sha(bytes), repaired,
      verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length, requests: e.requests,
      exactTwoLayerWireEquality: true, actualEmptyDirectoriesVerified: true, fileWriteFailed: true,
      originalFailedArchivePreserved: true, directoryObservationsRetired: repaired,
      directoryOnlyReceiptVerified: repaired, nativeResponseShaReconstructed: repaired,
      unrelatedFileArchivesVerified: repaired, ordinaryActWithoutGoal: true,
      fixtureAuthored: true, grantsAcceptance: false });
  } finally { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close(); }
}
const priorBytes = await immutable(values.originalAudit!), prior = JSON.parse(priorBytes.toString());
assert.equal(prior.builtinOnly, true); assert.equal(prior.monitoredFilesUnchanged, true);
const originalFiles = prior.monitoredFiles.filter((f: any) =>
  f.path.includes('/lightmao-engine-evaluation-tools/') || f.path.endsWith('/examples/游戏录屏.mp4'));
for (const f of originalFiles) assert.equal(sha(await immutable(f.path)), f.sha256);
const originals: any[] = [];
for (const f of originalFiles.filter((f: any) => f.path.endsWith('/receipt.json'))) {
  const r = JSON.parse((await immutable(f.path)).toString());
  const db = new DatabaseSync(join(dirname(f.path), 'agent/local.sqlite'), { readOnly: true });
  try {
    db.exec('BEGIN'); const n = authenticate(db, r.owner);
    const expected = prior.originals.find((v: any) => v.engine === r.engine); assert(expected);
    assert.equal(n.verifiedEvents, expected.verifiedEvents); assert.equal(n.details.length, expected.verifiedArchives);
    for (const source of r.finalSource.files) assert.equal(sha(await immutable(join(r.project.root, source.path))), source.sha256);
    const goal = rows(db, r.owner, 'agent-goal').find(g => g.id === r.initialAdmission.goalId); assert(goal);
    assert.equal(goal.status, expected.originalGoalStatus); assert.notEqual(goal.status, 'completed');
    originals.push({ engine: r.engine, verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length,
      finalFilesVerified: r.finalSource.files.length, sourceSha256: r.finalSource.sha256,
      originalGoalStatus: goal.status });
  } finally { db.exec('ROLLBACK'); db.close(); }
}
assert.equal(originals.length, 2);
for (const [path, hash] of monitored) assert.equal(sha(await readFile(path)), hash, path + ' changed');
await writeFile(resolve(values.output!), JSON.stringify({
  protocol: 'independent-directory-mutation-main-audit-v1', cases, originals,
  auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  monitoredFiles: [...monitored].map(([path, sha256]) => ({ path, sha256 })),
  builtinOnly: true, readOnlyDatabases: true, monitoredFilesUnchanged: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored responses prove native directory effects and transport, not autonomous model development.',
    'Mixed SDK tool/result groups remain atomic; unaffected originals are verified through separate archive rereads.',
    'Unknown directory effects retire listings only; file creation and complete game fidelity remain unproved.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), nativeEvents: cases.reduce((s, c) => s + c.verifiedEvents, 0),
  nativeArchives: cases.reduce((s, c) => s + c.verifiedArchives, 0),
  originalEvents: originals.reduce((s, c) => s + c.verifiedEvents, 0), fullGoalComplete: false }));
