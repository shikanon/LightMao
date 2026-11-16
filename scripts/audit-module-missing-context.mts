import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Builtin-only authentication. No Store, migration, formatter, worker,
// provider, evaluated-game writer or resume.
const { values } = parseArgs({ options: {
  native: { type: 'string' }, original: { type: 'string' },
  'terminal-audit': { type: 'string' }, output: { type: 'string' },
} });
assert(values.native && values.original && values['terminal-audit'] && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const rows = (db: DatabaseSync, owner: string, kind: string): any[] => db.prepare(
  'SELECT id,owner,data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
).all(kind, owner).map(r => {
  const data = JSON.parse(String(r.data)); assert.equal(data.id, r.id); return data;
});
function authenticate(db: DatabaseSync, owner: string) {
  const events = rows(db, owner, 'trace-event'), heads = rows(db, owner, 'trace-head');
  const payloads = new Map(rows(db, owner, 'trace-payload').map(p => [p.id, p]));
  let verifiedEvents = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; verifiedEvents++;
      if (event.payloadRef) {
        const payload = payloads.get(event.payloadRef); assert(payload);
        assert.equal(sha(payload.text), payload.sha256); assert.equal(event.payloadSha256, payload.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(verifiedEvents, events.length);
  const details = rows(db, owner, 'tool-detail'), archives = new Map(rows(db, owner, 'tool-payload').map(p => [p.id, p]));
  for (const detail of details) {
    const payload = archives.get(detail.id); assert(payload);
    assert.equal(sha(payload.text), detail.sha256);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(detail.ownerId, owner);
  }
  return { events, heads, payloads, details, archives, verifiedEvents, verifiedArchives: details.length };
}
const evidencePath = resolve(values.native), evidenceBytes = await readFile(evidencePath),
  e = JSON.parse(evidenceBytes.toString()), nativeRoot = dirname(evidencePath);
assert.equal(e.protocol, 'native-missing-module-context-v1'); assert.equal(e.passed, true);
assert.deepEqual(e.errors, []); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
for (const f of e.sourceAtStart) assert.equal(sha(await readFile(f.path)), f.sha256);
for (const key of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
  assert.equal(e[key], 0);
assert.equal(e.grantsAcceptance, false); assert.equal(e.productionBudgetsChanged, false);
const wires = (list: any[]) => list.map(w => {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes); return JSON.parse(w.body);
});
const upstream = wires(e.wires), gateway = wires(e.gatewayWires);
assert.equal(upstream.length, 5);
for (const body of upstream) {
  assert.equal(body.stream, true);
  const original = gateway.find(g => digest(g.messages) === digest(body.messages)); assert(original);
  assert.deepEqual(original.tools, body.tools); assert.deepEqual(original.tool_choice, body.tool_choice);
}
const dbPaths = [join(nativeRoot, 'local.sqlite'), join(nativeRoot, 'server.sqlite'),
  join(resolve(values.original), 'agent/local.sqlite')];
const databaseBefore = await Promise.all(dbPaths.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const nativeDB = new DatabaseSync(dbPaths[0], { readOnly: true }),
  nativeCloud = new DatabaseSync(dbPaths[1], { readOnly: true }),
  originalDB = new DatabaseSync(dbPaths[2], { readOnly: true });
let native: any, original: any;
try {
  const n = authenticate(nativeDB, e.owner), tool = (callId: string) => {
    const detail = n.details.find(d => d.toolCallId === callId); assert(detail);
    assert.equal(detail.state, 'completed'); assert.equal(detail.isError, false);
    assert.equal(detail.projectId, e.project.id); assert.equal(detail.sessionId, e.sessionId);
    assert.equal(detail.runId, e.run.id);
    const archive = JSON.parse(n.archives.get(detail.id).text);
    return { detail, archive, result: JSON.parse(archive.result.content[0].text) };
  };
  const initial = tool('missing-native-1'), before = tool('missing-native-2'),
    written = tool('missing-native-3'), fresh = tool('missing-native-4');
  assert.deepEqual(n.details.map(d => d.name), ['write_file', 'inspect_module_links', 'write_file', 'inspect_module_links']);
  const main = await readFile(join(e.project.root, 'main.js')), dependency = await readFile(join(e.project.root, 'dependency.js'));
  assert.equal(initial.archive.arguments.content, main.toString());
  assert.equal(written.archive.arguments.content, dependency.toString());
  assert.equal(initial.result.moduleLinks.files[0].sha256, sha(main));
  assert.equal(initial.result.moduleLinks.status, 'unknown'); assert.equal(initial.result.moduleLinks.complete, false);
  assert.deepEqual(initial.result.moduleLinks.issues, [
    { path: 'dependency.js', reason: 'missing_relative_file' },
    { path: 'main.js', reason: 'unresolved_relative_file', specifier: './dependency.js' },
  ]);
  for (const [index, checked] of [[1, initial], [2, before], [4, fresh]] as const) {
    const message = upstream[index].messages.findLast((m: any) => m.role === 'tool' &&
      m.tool_call_id === checked.detail.toolCallId); assert(message);
    assert(message.content.includes(checked.detail.id));
    const shown = JSON.parse(message.content.slice(message.content.indexOf('{'), message.content.lastIndexOf('\n详情引用 ')));
    const full = checked.detail.name === 'write_file' ? checked.result.moduleLinks : checked.result;
    assert.equal(shown.moduleLinks.status, full.status); assert.equal(shown.moduleLinks.complete, full.complete);
    assert.deepEqual(shown.moduleLinks.scopeIssues, full.issues);
    assert.equal(shown.moduleLinks.scopeIssuesInArchive, 0);
    assert.equal(shown.moduleLinks.sourceSnapshotSha256, full.sourceSnapshotSha256);
    assert(JSON.stringify(shown).length <= 1580, 'Original result budget must not increase');
  }
  assert(!upstream[3].messages.some((m: any) => m.role === 'tool' && m.content.includes('"missing_relative_file"')));
  assert.equal(fresh.result.status, 'no_confirmed_fault'); assert.equal(fresh.result.complete, true);
  assert.equal(fresh.result.checkedBindings, 1); assert.deepEqual(fresh.result.issues, []);
  for (const f of fresh.result.files)
    assert.equal(sha(await readFile(join(e.project.root, f.path))), f.sha256);
  const run = rows(nativeDB, e.owner, 'run').find(r => r.id === e.run.id); assert(run);
  assert.equal(run.status, 'completed'); assert.equal(run.projectId, e.project.id);
  assert.equal(run.sessionId, e.sessionId); assert.equal(run.workMode, 'act');
  assert.equal(rows(nativeDB, e.owner, 'playtest').length, 0);
  assert.equal(rows(nativeCloud, e.owner, 'generation').length, 0);
  assert.equal(rows(nativeCloud, e.owner, 'perception-job').length, 0);
  native = { verifiedEvents: n.verifiedEvents, verifiedArchives: n.verifiedArchives,
    upstreamRequests: upstream.length, gatewayRequests: gateway.length,
    runId: run.id, toolRefs: n.details.map(d => ({ id: d.id, sha256: d.sha256, name: d.name })),
    source: [{ path: 'main.js', sha256: sha(main) }, { path: 'dependency.js', sha256: sha(dependency) }],
    archivedMissingPaths: initial.result.moduleLinks.issues, originalMissingObservationsRetired: true };

  const originalRoot = resolve(values.original), receiptBytes = await readFile(join(originalRoot, 'receipt.json')),
    r = JSON.parse(receiptBytes.toString()), terminalBytes = await readFile(resolve(values['terminal-audit'])),
    terminal = JSON.parse(terminalBytes.toString()), prior = terminal.cases.find((c: any) => c.engine === 'Three.js');
  assert(terminal.verified && prior); assert.equal(sha(receiptBytes), prior.receiptSha256);
  assert.equal(r.engine, 'Three.js'); assert.equal(r.finalSource.sha256, prior.source.sha256);
  assert.equal(digest(r.finalSource.files), r.finalSource.sha256);
  for (const f of r.finalSource.files) {
    const bytes = await readFile(join(r.project.root, f.path));
    assert.equal(sha(bytes), f.sha256); assert.equal(bytes.length, f.bytes);
  }
  const o = authenticate(originalDB, r.owner);
  for (const chain of prior.chains) {
    const head = o.heads.find(h => h.id === chain.id); assert(head);
    assert.equal(head.lastHash, chain.lastHash); assert.equal(head.sequence, chain.events);
  }
  const detail = o.details.find(d => d.id === '480b9081980c50d0be1e08fd2e0f6421797a710f993e5ae7abe86f7241c35137');
  assert(detail); assert.equal(detail.sha256, '2a6bb78597ae45614f5dc1b25478dcfebd4206e995e0fe75745ce702ef42e938');
  assert.equal(detail.projectId, r.project.id); assert.equal(detail.sessionId, r.sessionId);
  assert.equal(detail.name, 'write_file'); assert.equal(detail.state, 'completed'); assert.equal(detail.isError, false);
  const payload = JSON.parse(o.archives.get(detail.id).text), report = JSON.parse(payload.result.content[0].text).moduleLinks,
    summary = JSON.parse(detail.summary);
  assert.equal(payload.arguments.path, 'src/main.js');
  assert.equal(sha(payload.arguments.content), r.finalSource.files.find((f: any) => f.path === 'src/main.js').sha256);
  const missing = report.issues.filter((i: any) => i.reason === 'missing_relative_file');
  assert.equal(missing.length, 6); assert.equal(report.status, 'unknown'); assert.equal(summary.moduleLinks.status, 'unknown');
  assert.equal(summary.moduleLinks.scopeIssues, undefined);
  assert(missing.every((i: any) => !r.finalSource.files.some((f: any) => f.path === i.path)));
  const tasks = rows(originalDB, r.owner, 'subagent-task').filter(t => t.projectId === r.project.id);
  const responsibility = missing.map((i: any) => {
    const task = tasks.find(t => t.writePaths.includes(i.path)); assert(task);
    return { path: i.path, taskId: task.id, role: task.role.id, status: task.status,
      runtimeAttemptId: task.runtimeAttempt?.id ?? null };
  });
  const requestsContainingSummary = o.events.filter(ev => ev.kind === 'model.request' &&
    JSON.parse(o.payloads.get(ev.payloadRef).text).messages.some((m: any) =>
      m.role === 'tool' && typeof m.content === 'string' && m.content.includes(detail.summary)));
  original = { receiptSha256: sha(receiptBytes), terminalAuditSha256: sha(terminalBytes),
    sourceSha256: r.finalSource.sha256, verifiedEvents: o.verifiedEvents, verifiedArchives: o.verifiedArchives,
    originalWrite: { ref: detail.id, payloadSha256: detail.sha256, runId: detail.runId,
      originalSummary: detail.summary, concreteScopeRowsOmitted: true },
    responsibility, originalModelRequestsContainingThisSummary: requestsContainingSummary.map(e => e.id),
    summaryDeliveryToOriginalNextRequest: requestsContainingSummary.length ? 'located' : 'unproved',
    originalPlays: prior.plays.length };
} finally { nativeDB.close(); nativeCloud.close(); originalDB.close(); }
for (const d of databaseBefore) assert.equal(sha(await readFile(d.path)), d.sha256);
const output = { protocol: 'independent-module-missing-context-audit-v1',
  evidence: { path: evidencePath, sha256: sha(evidenceBytes) }, native, original,
  sources: e.sourceAtStart, auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  databasesUnchanged: true, realProviderCalls: 0, evaluatedCaseWrites: 0, capsChanged: false, grantsAcceptance: false,
  limitations: [
    'Authored HTTP responses prove context transmission and finite source checks, not real-model autonomous game quality.',
    'Original persisted-summary path omission is not proof it reached the original next request or caused the whole-game failure.',
    'Full reference gameplay, visual identities, continuous actions and synchronized full audio remain unproved.',
  ] };
await writeFile(resolve(values.output), JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(await readFile(values.output)),
  nativeEvents: native.verifiedEvents, originalEvents: original.verifiedEvents, grantsAcceptance: false }));
