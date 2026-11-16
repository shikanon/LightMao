import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent builtin-only audit: no Store, production selectors, migrations,
// sandbox, provider, credentials, frozen runtime or evaluated-case writes.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
  original: { type: 'string', multiple: true }, terminal: { type: 'string' }, recording: { type: 'string' },
} });
assert(values.before && values.after && values.output && values.original?.length === 2 &&
  values.terminal && values.recording);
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
  assert.equal(e.protocol, 'native-source-mutation-main-v1'); assert.equal(e.passed, repaired);
  assert.deepEqual(e.errors, []); assert.equal(e.fixtureAuthored, true);
  assert.equal(e.grantsAcceptance, false); assert.equal(e.productionBudgetsChanged, false);
  for (const k of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites']) assert.equal(e[k], 0);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (repaired) for (const f of e.sourceAtStart) assert.equal(sha(await immutable(f.path)), f.sha256);
  const upstream = wires(e.wires), gateway = wires(e.gatewayWires);
  assert.equal(upstream.length, 15); assert.equal(gateway.length, 15);
  for (const [i, body] of upstream.entries()) {
    assert.deepEqual(body.messages, gateway[i].messages); assert.deepEqual(body.tools, gateway[i].tools);
    assert.deepEqual(body.tool_choice, gateway[i].tool_choice);
  }
  const mains = upstream.filter((_, i) => !e.wires[i].child), children = upstream.filter((_, i) => e.wires[i].child);
  assert.equal(mains.length, 12); assert.equal(children.length, 3);
  const dbPath = join(dirname(resolve(path)), 'local.sqlite'), cloudPath = join(dirname(resolve(path)), 'server.sqlite');
  await immutable(dbPath); await immutable(cloudPath);
  const db = new DatabaseSync(dbPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN'); const n = authenticate(db, e.owner);
    assert.equal(n.heads.length, 2); assert.equal(n.details.length, 18);
    const model = n.events.filter(v => v.kind === 'model.request'), http = n.events.filter(v => v.kind === 'model.http_request');
    assert.equal(model.length, 15); assert.equal(http.length, 15);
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
    const message = (i: number, id: string) => mains[i].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
    for (const id of ['old-missing', 'old-list', 'old-module', 'old-json']) {
      assert(message(4, id), 'private-source writes must leave Main observations available');
      assert.equal(!!message(7, id), !repaired);
    }
    assert.equal(!!message(8, 'source-main-7'), !repaired);
    assert(text(message(9, 'fresh-list')?.content).includes('index.js'));
    assert(text(message(9, 'fresh-json')?.content).includes('after'));
    for (const id of ['fresh-list', 'fresh-json']) assert.equal(!!message(10, id), !repaired);
    assert(text(message(11, 'source-main-10')?.content).includes('before'));
    assert.equal(e.violations.length, repaired ? 0 : 7);
    const negative = n.tool('old-missing');
    assert.equal(negative.d.id, e.missingRef); assert.equal(negative.d.state, 'failed');
    assert.equal(negative.p.result.details.outcome, 'failed');
    const archived = n.tool('source-main-7');
    assert(text(archived.p.result.content).endsWith('\n' + text(negative.p.result.content)));
    assert.equal(archived.p.result.details.inspection.archiveRef, negative.d.id);
    const merge = n.tool('source-main-6'), rollback = n.tool('source-main-9');
    const mergeValue = JSON.parse(text(merge.p.result.content)), rollbackValue = JSON.parse(text(rollback.p.result.content));
    assert.equal(mergeValue.status, 'merged'); assert.equal(mergeValue.checkpointId, e.checkpointId);
    assert.equal(rollbackValue.status, 'rolled_back'); assert.equal(rollbackValue.id, e.checkpointId);
    const point = rows(db, e.owner, 'shared-checkpoint').find(p => p.id === e.checkpointId); assert(point);
    assert.equal(point.status, 'rolled_back'); assert.equal(point.files.length, 2);
    const expectedPaths = ['gameplay/state.json', 'gameplay/units/index.js'];
    assert.deepEqual(point.files.map((f: any) => f.path), expectedPaths);
    const afterSource = new Map([['gameplay/state.json', e.configAfter], ['gameplay/units/index.js', e.moduleText]]);
    for (const f of point.files) {
      assert.equal(f.beforeSha256, f.before === null ? null : sha(f.before));
      assert.equal(f.afterSha256, sha(afterSource.get(f.path)!));
    }
    if (repaired) for (const [tool, undo] of [[merge, false], [rollback, true]] as const) {
      const effect = tool.d.sourceMutation.effects[0];
      assert.equal(effect.operation, 'apply_changes'); assert.equal(effect.outcome, 'completed');
      assert.deepEqual(effect.paths, expectedPaths);
      const changes = point.files.map((f: any) => ({ path: f.path,
        ...(undo ? { expected: f.afterSha256, content: f.before }
          : { content: afterSource.get(f.path), expected: f.beforeSha256 }) }));
      assert.equal(effect.argumentsSha256, digest({ changes }));
      assert.equal(effect.resultSha256, digest({ ok: true, value: {
        applied: point.files.map((f: any) => ({ path: f.path, sha256: undo ? f.beforeSha256 : f.afterSha256 })),
      } }));
    }
    const task = rows(db, e.owner, 'subagent-task').find(t => t.id === e.taskId); assert(task);
    const branch = rows(db, e.owner, 'project').find(p => p.id === e.taskId); assert(branch);
    for (const [id, path] of [['source-child-0', 'gameplay/units/index.js'], ['source-child-1', 'gameplay/state.json']]) {
      const child = n.tool(id);
      assert.equal(child.d.projectId, task.id); assert.equal(child.d.sessionId, task.id);
      assert.equal(child.d.runId, task.runtimeAttempt.id);
      assert.equal(await immutable(join(branch.root, path)).then(b => b.toString()), afterSource.get(path));
      if (repaired) {
        assert.deepEqual(child.d.sourceMutation.effects[0].paths, [path]);
        assert.equal(child.d.sourceMutation.effects[0].argumentsSha256, digest(child.p.arguments));
        assert.equal(child.d.sourceMutation.effects[0].resultSha256,
          digest({ ok: true, value: { path, bytes: Buffer.byteLength(afterSource.get(path)!) } }));
      }
    }
    assert.equal(await immutable(join(e.project.root, 'gameplay/state.json')).then(b => b.toString()), e.configBefore);
    await assert.rejects(readFile(join(e.project.root, 'gameplay/units/index.js')), { code: 'ENOENT' });
    const run = rows(db, e.owner, 'run').find(r => r.id === e.run.id);
    assert.equal(run.goalId, undefined); assert.equal(run.workMode, 'act'); assert.equal(run.status, 'completed');
    assert.equal(run.toolCount, 16); assert.equal(run.toolErrorCount, 1);
    for (const [database, kind] of [[db, 'agent-goal'], [db, 'playtest'], [cloud, 'generation'], [cloud, 'perception-job']] as const)
      assert.equal(rows(database, e.owner, kind).length, 0);
    cases.push({ evidence: resolve(path), sha256: sha(bytes), repaired,
      verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length, mainRequests: 12, childRequests: 3,
      exactTwoLayerWireEquality: true, realPrivateBranchSourceVerified: true,
      realCASAndRollbackVerified: true, originalFailedArchivePreserved: true,
      staleSourceObservationsRetired: repaired, sourceMutationReceipts: n.details.filter(d => d.sourceMutation).length,
      ordinaryActWithoutGoal: true, fixtureAuthored: true, grantsAcceptance: false });
  } finally { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close(); }
}
const terminalBytes = await immutable(values.terminal!), terminal = JSON.parse(terminalBytes.toString());
assert.equal(terminal.verified, true);
const recording = await immutable(values.recording!), originals: any[] = [];
for (const root of values.original!) {
  const bytes = await immutable(join(root, 'receipt.json')), r = JSON.parse(bytes.toString());
  const prior = terminal.cases.find((c: any) => c.engine === r.engine); assert(prior);
  assert.equal(sha(bytes), prior.receiptSha256); assert.equal(digest(r.finalSource.files), r.finalSource.sha256);
  assert.equal(r.finalSource.sha256, prior.source.sha256);
  assert.equal(sha(recording), r.reference.sha256); assert.equal(recording.length, r.reference.bytes);
  for (const f of r.finalSource.files) {
    const bytes = await immutable(join(r.project.root, f.path));
    assert.equal(sha(bytes), f.sha256); assert.equal(bytes.length, f.bytes);
  }
  const path = join(root, 'agent/local.sqlite'); await immutable(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN'); const n = authenticate(db, r.owner);
    assert.equal(n.heads.length, prior.chains.length);
    for (const c of prior.chains) {
      const h = n.heads.find(h => h.id === c.id); assert(h);
      assert.equal(h.sequence, c.events); assert.equal(h.lastHash, c.lastHash);
    }
    const goal = rows(db, r.owner, 'agent-goal').find(g => g.id === r.initialAdmission.goalId); assert(goal);
    assert.equal(goal.status, prior.goalStatus); assert.notEqual(goal.status, 'completed');
    originals.push({ engine: r.engine, receiptSha256: sha(bytes), sourceSha256: r.finalSource.sha256,
      verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length, finalFilesVerified: r.finalSource.files.length,
      recordingSha256: sha(recording), originalGoalStatus: goal.status });
  } finally { db.exec('ROLLBACK'); db.close(); }
}
for (const [path, hash] of monitored) assert.equal(sha(await readFile(path)), hash, path + ' changed');
await writeFile(resolve(values.output!), JSON.stringify({
  protocol: 'independent-source-mutation-main-audit-v1', cases, originals,
  auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  monitoredFiles: [...monitored].map(([path, sha256]) => ({ path, sha256 })),
  builtinOnly: true, readOnlyDatabases: true, monitoredFilesUnchanged: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored provider responses prove native tools and context transport, not model autonomy.',
    'Unknown effects only retire freshness; they never prove file creation, successful merge or quality.',
    'Full playable gameplay, same-stage visuals, continuous actions and complete synchronized audio remain unproved.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), nativeEvents: cases.reduce((s, c) => s + c.verifiedEvents, 0),
  nativeArchives: cases.reduce((s, c) => s + c.verifiedArchives, 0),
  originalEvents: originals.reduce((s, c) => s + c.verifiedEvents, 0), fullGoalComplete: false }));
