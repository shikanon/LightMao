import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent builtin-only verifier. Never load production selectors, Store,
// migrations, workers, credentials or providers; all databases are read-only.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, original: { type: 'string', multiple: true },
  terminal: { type: 'string' }, recording: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.original?.length === 2 &&
  values.terminal && values.recording && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = new Map<string, string>();
async function immutable(path: string) {
  path = resolve(path);
  const bytes = await readFile(path), hash = sha(bytes);
  if (monitored.has(path)) assert.equal(hash, monitored.get(path));
  else monitored.set(path, hash);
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
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; verifiedEvents++;
      if (e.payloadRef) {
        const p = payloads.get(e.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(e.payloadSha256, p.sha256);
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
  }
  return { events, heads, details, archives, verifiedEvents,
    payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text) };
}
function wires(list: any[]) {
  return list.map(w => {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    return JSON.parse(w.body);
  });
}
const nativeCases: any[] = [];
for (const [path, repaired] of [[values.before!, false], [values.after!, true]] as const) {
  const bytes = await immutable(path), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'native-missing-directory-main-v1');
  assert.equal(e.passed, repaired); assert.deepEqual(e.errors, []);
  assert.equal(e.fixtureAuthored, true); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.productionBudgetsChanged, false);
  for (const key of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[key], 0);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (repaired) for (const f of e.sourceAtStart) assert.equal(sha(await immutable(f.path)), f.sha256);
  const upstream = wires(e.wires), gateway = wires(e.gatewayWires);
  assert.equal(upstream.length, 7); assert.equal(gateway.length, 7);
  for (const [i, body] of upstream.entries()) {
    assert.deepEqual(body.messages, gateway[i].messages);
    assert.deepEqual(body.tools, gateway[i].tools);
    assert.deepEqual(body.tool_choice, gateway[i].tool_choice);
    assert(body.tools.some((t: any) => t.function.name === 'list_files'));
  }
  const localPath = join(dirname(resolve(path)), 'local.sqlite');
  const cloudPath = join(dirname(resolve(path)), 'server.sqlite');
  await immutable(localPath); await immutable(cloudPath);
  const db = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN');
    const n = authenticate(db, e.owner);
    assert.equal(n.heads.length, 1); assert.equal(n.heads[0].id, e.run.id);
    assert.equal(n.heads[0].status, 'completed');
    const model = n.events.filter(v => v.kind === 'model.request'), http = n.events.filter(v => v.kind === 'model.http_request');
    assert.equal(model.length, 7); assert.equal(http.length, 7);
    for (const [i, ev] of model.entries()) {
      const body = n.payload(ev);
      assert.deepEqual(body.messages, gateway[i].messages); assert.deepEqual(body.tools, gateway[i].tools);
      const sent = n.payload(http[i]).requestBody;
      assert.equal(sent.kind, 'utf8_string');
      assert.equal(sent.sha256, e.gatewayWires[i].sha256); assert.equal(sent.bytes, e.gatewayWires[i].bytes);
      assert(http[i].sequence > ev.sequence && (i === 6 || http[i].sequence < model[i + 1].sequence));
    }
    assert.deepEqual(n.details.map(d => d.name),
      ['load_capabilities', 'list_files', 'read_tool_result', 'write_file', 'read_tool_result', 'list_files']);
    const tools = n.details.map((d, i) => {
      assert.equal(d.toolCallId, 'missing-main-' + i);
      assert.equal(d.projectId, e.project.id); assert.equal(d.sessionId, e.sessionId);
      assert.equal(d.runId, e.run.id); assert.equal(d.state, i === 1 ? 'failed' : 'completed');
      assert.equal(d.isError, i === 1);
      const p = JSON.parse(n.archives.get(d.id).text);
      assert.equal(p.isError, d.isError);
      assert.equal(n.events.filter(ev => ev.kind === 'tool.finished' && ev.toolDetailRef === d.id).length, 1);
      return { d, p };
    });
    const negative = tools[1], oldText = text(negative.p.result.content);
    assert.equal(e.originalRef, negative.d.id); assert.equal(negative.p.arguments.path, './gameplay//units');
    assert.equal(negative.p.result.details.failed, true); assert.equal(negative.p.result.details.outcome, 'failed');
    if (repaired) {
      const body = JSON.parse(oldText), expected = {
        protocol: 'project-directory-observation-v1', path: 'gameplay/units', status: 'missing',
      };
      assert.equal(body.code, 'PROJECT_DIRECTORY_MISSING');
      assert.equal(body.error, '项目目录尚不存在：gameplay/units');
      assert.deepEqual(body.observation, expected);
      assert.deepEqual(negative.p.result.details.directoryObservation, expected);
      assert.deepEqual(e.violations, []);
    } else {
      assert(oldText.startsWith('ENOENT: '));
      assert.equal(negative.p.result.details.directoryObservation, undefined);
      assert.equal(e.violations.length, 5);
    }
    const message = (i: number, id: string) => upstream[i].messages.find((m: any) =>
      m.role === 'tool' && m.tool_call_id === id);
    assert(text(message(2, negative.d.toolCallId)?.content).includes(oldText));
    assert(text(message(3, tools[2].d.toolCallId)?.content).includes('原始状态：失败'));
    for (const i of [2, 4]) {
      const { d, p } = tools[i], content = text(p.result.content), inspection = p.result.details.inspection;
      assert.equal(p.arguments.ref, negative.d.id); assert.equal(p.arguments.view, 'result');
      assert(content.endsWith('\n' + oldText));
      assert(content.includes('原始状态：失败'));
      assert.equal(inspection.origin, 'tool-archive'); assert.equal(inspection.archiveRef, negative.d.id);
      assert.equal(inspection.fileSha256, sha(oldText)); assert.equal(inspection.offset, 0);
      assert.equal(inspection.end, oldText.length); assert.equal(inspection.totalChars, oldText.length);
      assert.equal(d.exactPage, true);
    }
    for (const [i, id] of [[4, 'missing-main-1'], [4, 'missing-main-2'],
      [5, 'missing-main-4'], [5, 'missing-main-1']] as const) assert.equal(!!message(i, id), !repaired);
    const loader = tools[0], loaded = JSON.parse(text(loader.p.result.content));
    assert.deepEqual(loader.p.arguments.groups, ['project']); assert(loaded.loaded.includes('project'));
    assert(loaded.available.includes('write_file'));
    assert(upstream[0].tools.find((t: any) => t.function.name === 'load_capabilities')
      .function.description.includes('project (write/edit'));
    assert(upstream[3].tools.some((t: any) => t.function.name === 'write_file'));
    const write = tools[3], writeValue = JSON.parse(text(write.p.result.content));
    assert.equal(write.p.arguments.path, 'gameplay/units/index.js');
    assert.equal(write.p.arguments.content, e.moduleText); assert.equal(write.p.arguments.createOnly, true);
    assert.equal(writeValue.bytes, Buffer.byteLength(e.moduleText));
    assert.equal(await immutable(join(e.project.root, write.p.arguments.path)).then(b => b.toString()), e.moduleText);
    const fresh = tools[5];
    assert.deepEqual(JSON.parse(text(fresh.p.result.content)), [{ name: 'index.js', type: 'file' }]);
    assert(text(message(6, fresh.d.toolCallId)?.content).includes('index.js'));
    assert(Date.parse(fresh.d.at) > Date.parse(write.d.at) && Date.parse(write.d.at) > Date.parse(negative.d.at));
    const run = rows(db, e.owner, 'run').find(r => r.id === e.run.id); assert(run);
    assert.equal(run.goalId, undefined); assert.equal(run.workMode, 'act');
    assert.equal(run.status, 'completed'); assert.equal(run.toolCount, 6); assert.equal(run.toolErrorCount, 1);
    for (const [database, kind] of [[db, 'playtest'], [cloud, 'generation'], [cloud, 'perception-job']] as const)
      assert.equal(rows(database, e.owner, kind).length, 0);
    nativeCases.push({
      evidence: resolve(path), evidenceSha256: sha(bytes), repaired,
      verifiedEvents: n.verifiedEvents, verifiedArchives: tools.length,
      upstreamRequests: upstream.length, gatewayRequests: gateway.length, ordinaryActWithoutGoal: true,
      originalFailureRef: negative.d.id, originalFailureSha256: negative.d.sha256,
      successfulCreateRef: write.d.id, actualFreshListingRef: fresh.d.id,
      previousFailureRemainsArchived: true, oldNegativeAndArchiveRetired: repaired,
      sourceDigestsStableDuringRun: true, currentSourceDigestsVerified: repaired,
      exactTwoLayerWireEquality: true,
      fixtureAuthored: true, realProviderCalls: 0, grantsAcceptance: false,
    });
  } finally { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close(); }
}
const terminalBytes = await immutable(values.terminal!), terminal = JSON.parse(terminalBytes.toString());
assert.equal(terminal.verified, true);
const recording = await immutable(values.recording!);
const originals: any[] = [];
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
    db.exec('BEGIN');
    const n = authenticate(db, r.owner);
    assert.equal(n.heads.length, prior.chains.length);
    for (const c of prior.chains) {
      const h = n.heads.find(h => h.id === c.id); assert(h);
      assert.equal(h.sequence, c.events); assert.equal(h.lastHash, c.lastHash);
    }
    const failures = n.details.filter(d => d.name === 'list_files' && d.state === 'failed' && d.isError)
      .map(d => ({ d, p: JSON.parse(n.archives.get(d.id).text) }))
      .filter(({ p }) => text(p.result.content).startsWith('ENOENT: '));
    assert.equal(failures.length, r.engine === 'Godot' ? 3 : 4);
    assert.deepEqual(failures.map(({ p }) => p.arguments.path),
      r.engine === 'Godot' ? ['handoffs/assets', 'handoffs/assets', 'gameplay']
        : ['gameplay', 'handoffs/assets', 'runtime', 'gameplay']);
    const identities = failures.map(({ d, p }) => {
      assert.equal(p.isError, true); assert.equal(p.result.details.failed, true);
      assert.equal(p.result.details.outcome, 'failed');
      assert.equal(p.result.details.directoryObservation, undefined, 'Do not reclassify original historical receipts');
      return { ref: d.id, sha256: d.sha256, path: p.arguments.path,
        runId: d.runId, sessionId: d.sessionId, at: d.at, main: d.sessionId === r.sessionId };
    });
    const goal = rows(db, r.owner, 'agent-goal').find(g => g.id === r.initialAdmission.goalId); assert(goal);
    assert.equal(goal.status, prior.goalStatus); assert.notEqual(goal.status, 'completed');
    assert.equal(goal.runtime.sourceVersion, r.finalSource.sha256);
    originals.push({ engine: r.engine, receiptSha256: sha(bytes), sourceSha256: r.finalSource.sha256,
      recordingSha256: sha(recording), verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length,
      finalFilesVerified: r.finalSource.files.length, missingDirectoryFailures: identities,
      originalGoalStatus: goal.status, failureCausedWholeGameFailure: 'unproved' });
  } finally { db.exec('ROLLBACK'); db.close(); }
}
for (const [path, before] of monitored) assert.equal(sha(await readFile(path)), before, path + ' changed');
await writeFile(resolve(values.output!), JSON.stringify({
  protocol: 'independent-missing-directory-main-audit-v1', nativeCases, originals,
  auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  monitoredFiles: [...monitored].map(([path, sha256]) => ({ path, sha256 })),
  builtinOnly: true, readOnlyDatabases: true, monitoredFilesUnchanged: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: [
    'Authored loopback responses prove tool/context transport and actual source creation, not model autonomy.',
    'Before-run source digests are historical SHA-only evidence; after-run source digests are checked against current bytes.',
    'An intermediate after-run fixture used separate TCP chunk decoding and failed exact wire equality; that artifact was excluded, capture was corrected, and both audited cases pass strict equality.',
    'Original seven ENOENT failures are observed facts, not proof of their causal role in whole-game failure.',
    'Retirement requires matching same-session visible write_file/edit_file success or unknown outcome; archive reads never refresh the observation.',
    'Full playable gameplay, same-stage visuals, continuous actions and complete synchronized audio remain unproved.',
  ],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), nativeCases: nativeCases.length,
  nativeEvents: nativeCases.reduce((sum, c) => sum + c.verifiedEvents, 0),
  originalEvents: originals.reduce((sum, c) => sum + c.verifiedEvents, 0), originalFailures: 7,
  fullGoalComplete: false }));
