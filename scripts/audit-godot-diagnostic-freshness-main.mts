import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, lstat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Builtin-only auditor: no production parsers, Store, migrations, runtime,
// model calls, sandbox operations or credential reads.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string', multiple: true },
  output: { type: 'string' }, originalAudit: { type: 'string' },
} });
assert(values.before && values.after?.length === 4 && values.output && values.originalAudit);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const bad = 'extends RefCounted\nvar value: int = "broken"\n', good = 'extends RefCounted\nvar value: int = 2\n';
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
        assert(effect.paths.every((p: string) => p.length <= 400 && !p.startsWith('/') &&
          p.split('/').every(part => part && part !== '..' && !part.startsWith('.'))));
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
for (const [path, repaired] of [[values.before, false],
  ...values.after.map(path => [path, true] as const)] as const) {
  const bytes = await immutable(String(path)), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'native-godot-diagnostic-freshness-main-v1'); assert.equal(e.passed, repaired);
  assert.deepEqual(e.errors, []); assert.equal(e.requests, 11);
  assert.equal(e.fixtureAuthored, true); assert.equal(e.grantsAcceptance, false);
  for (const k of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[k], 0);
  assert.equal(e.productionBudgetsChanged, false); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (repaired) for (const f of e.sourceAtStart) assert.equal(sha(await immutable(f.path)), f.sha256);
  const upstream = wires(e.wires, true), gateway = wires(e.gatewayWires);
  assert.equal(upstream.length, 11); assert.equal(gateway.length, 11);
  for (const [i, body] of upstream.entries()) {
    assert.deepEqual(body.messages, gateway[i].messages); assert.deepEqual(body.tools, gateway[i].tools);
    assert.deepEqual(body.tool_choice, gateway[i].tool_choice);
  }
  const base = dirname(resolve(String(path))), dbPath = join(base, 'local.sqlite'), cloudPath = join(base, 'server.sqlite');
  await immutable(dbPath); await immutable(cloudPath);
  const db = new DatabaseSync(dbPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN'); const n = authenticate(db, e.owner);
    assert.equal(n.heads.length, 1);
    const model = n.events.filter(v => v.kind === 'model.request'), http = n.events.filter(v => v.kind === 'model.http_request');
    assert.equal(model.length, 11); assert.equal(http.length, 11);
    const consumed = new Set<number>();
    for (const ev of http) {
      const sent = n.payload(ev).requestBody; assert.equal(sent.kind, 'utf8_string');
      const index = e.gatewayWires.findIndex((w: any) => w.sha256 === sent.sha256 && w.bytes === sent.bytes);
      assert(index >= 0 && !consumed.has(index)); consumed.add(index);
      const request = model.filter(v => v.traceId === ev.traceId && v.sequence < ev.sequence).at(-1); assert(request);
      const body = n.payload(request);
      assert.deepEqual(body.messages, gateway[index].messages); assert.deepEqual(body.tools, gateway[index].tools);
    }
    const message = (i: number, id: string) => upstream[i].messages.find((m: any) =>
      m.role === 'tool' && m.tool_call_id === id);
    for (const id of ['failed-original', 'failed-log', 'failed-archive-before']) {
      assert(message(2, id)); assert.equal(!!message(3, id), !repaired);
    }
    for (const id of ['failed-archive-after', 'failed-log-after']) assert.equal(!!message(4, id), !repaired);
    for (const id of ['successful-current', 'success-log', 'success-archive-after'])
      assert.equal(!!message(9, id), !repaired);
    for (const i of [6, 7]) assert(message(i, 'successful-current'));
    assert(message(8, 'success-log')); assert(message(10, 'failed-current'));
    assert.equal(e.violations.length, repaired ? 0 : 8);
    const jobs = rows(db, e.owner, 'engine-job'), inputs = rows(db, e.owner, 'engine-input');
    const logs = rows(db, e.owner, 'engine-log'), requests = rows(db, e.owner, 'engine-request');
    const action = e.action ?? 'check_script';
    assert.deepEqual(jobs.map(j => j.status), ['failed', 'completed', 'failed']);
    const names = ['failed-original', 'successful-current', 'failed-current'];
    for (const [i, job] of jobs.entries()) {
      const { d, p } = n.tool(names[i]), result = JSON.parse(text(p.result.content));
      assert.equal(job.action, action); assert.equal(job.runId, e.run.id); assert.equal(job.projectId, e.project.id);
      assert.equal(job.requestId, e.run.id + ':' + d.toolCallId);
      assert.equal(result.id, job.id); assert.equal(result.source, 'godot-engine'); assert.equal(result.logRef, job.id);
      const { inputHash, connectionRevision: _r, enginePid: _e, workerPid: _w, ...view } = job;
      assert.deepEqual(result, { ...view, source: 'godot-engine', logRef: job.id });
      const inputArgs = { action: job.action, ...(job.script ? { script: job.script } : {}),
        frames: job.frames, timeoutSeconds: job.timeoutSeconds, requestId: job.requestId, visible: job.visible };
      assert.equal(inputHash, digest(inputArgs));
      const request = requests.find(r => r.jobId === job.id); assert(request);
      assert.equal(request.inputHash, inputHash);
      assert.equal(request.id, sha(`${job.projectId}\0${job.runId}\0${job.requestId}`));
      const input = inputs.find(s => s.id === job.id); assert(input);
      assert.equal(input.sha256, digest(input.files)); assert.equal(input.sha256, job.snapshot.sha256);
      assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
      assert.equal(input.files.length, job.snapshot.fileCount); assert.equal(input.totalBytes, job.snapshot.totalBytes);
      const module = input.files.find((f: any) => f.path === 'module.gd'); assert(module);
      assert.equal(module.sha256, sha(i === 1 ? good : bad)); assert.equal(module.bytes, Buffer.byteLength(i === 1 ? good : bad));
      const log = logs.find(l => l.id === job.id); assert(log);
      assert(log.text.includes('Godot Engine v4.7.2')); assert(log.text.includes('completionReceived=true'));
      assert.equal(log.text.includes('Parse Error'), i !== 1);
      assert.equal(d.state, i === 1 ? 'completed' : 'failed'); assert.equal(d.isError, i !== 1);
      assert(job.phases.length > 0); assert.equal(job.phases[0].name, action === 'check_script' ? 'check_script' : 'import');
      assert.equal(job.phases.some((p: any) => p.errorCount > 0), i !== 1);
    }
    assert.equal(jobs[0].snapshot.sha256, jobs[2].snapshot.sha256);
    assert.notEqual(jobs[0].snapshot.sha256, jobs[1].snapshot.sha256);
    for (const [id, ref] of [['failed-archive-before', e.refs.failed], ['failed-archive-after', e.refs.failed],
      ['success-archive-after', e.refs.success]]) {
      const page = n.tool(id), original = n.details.find(d => d.id === ref); assert(original);
      assert.equal(page.p.arguments.ref, ref); assert.equal(page.p.result.details.inspection.archiveRef, ref);
      assert(text(page.p.result.content).endsWith('\n' + text(JSON.parse(n.archives.get(ref).text).result.content)));
    }
    for (const [id, jobId] of [['failed-log', jobs[0].id], ['failed-log-after', jobs[0].id], ['success-log', jobs[1].id]]) {
      const p = n.tool(id).p; assert.equal(p.arguments.jobId, jobId);
      const page = JSON.parse(text(p.result.content)); assert.equal(page.jobId, jobId);
      assert.equal(page.text, logs.find(l => l.id === jobId).text.slice(0, 4000));
    }
    for (const [id, expected] of [['repair', sha(bad)], ['break-again', sha(good)]]) {
      const m = n.tool(id); assert.equal(m.d.state, 'completed'); assert.equal(m.p.arguments.expectedSha256, expected);
      assert(m.d.sourceMutation.effects.some((r: any) =>
        r.protocol === 'project-file-effects-v1' && r.outcome === 'completed' && r.paths.includes('module.gd')));
    }
    const rejected = n.tool('rejected-write'), directory = n.tool('directory-only');
    assert.equal(rejected.d.state, 'failed'); assert.equal(rejected.d.sourceMutation, undefined);
    assert.equal(directory.d.state, 'failed');
    assert.deepEqual(directory.d.sourceMutation.effects.map((r: any) => [r.protocol, r.outcome, r.paths]),
      [['project-directory-effects-v1', 'unknown', ['scratch/nested']]]);
    assert.deepEqual(await readdir(join(e.project.root, 'scratch/nested')), []);
    assert((await lstat(join(e.project.root, 'scratch/nested'))).isDirectory());
    assert.equal((await immutable(join(e.project.root, 'module.gd'))).toString(), bad);
    for (const f of inputs[2].files) assert.equal(sha(await immutable(join(e.project.root, f.path))), f.sha256);
    const run = rows(db, e.owner, 'run').find(r => r.id === e.run.id); assert(run);
    assert.equal(run.goalId, undefined); assert.equal(run.workMode, 'act'); assert.equal(run.status, 'completed');
    for (const [database, kind] of [[db, 'agent-goal'], [db, 'playtest'], [cloud, 'generation'], [cloud, 'perception-job']] as const)
      assert.equal(rows(database, e.owner, kind).length, 0);
    cases.push({ evidence: resolve(String(path)), sha256: sha(bytes), repaired, action,
      verifiedEvents: n.verifiedEvents, verifiedArchives: n.details.length, requests: 11, nativeJobs: jobs.length,
      exactTwoLayerWireEquality: true, originalFailedAndSuccessfulArchivesPreserved: true,
      nativeInputAndRequestHashesVerified: true, actualSourceChangesVerified: true,
      directoryAndRejectedWriteBoundariesVerified: true, oldSourceDiagnosticsRetired: repaired,
      ordinaryActWithoutGoal: true, fixtureAuthored: true, grantsAcceptance: false });
  } finally { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close(); }
}
assert.deepEqual(cases.filter(c => c.repaired).map(c => c.action).sort(), ['check_script', 'run', 'script', 'validate']);
const prior = JSON.parse((await immutable(values.originalAudit)).toString());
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
      finalFilesVerified: r.finalSource.files.length, sourceSha256: r.finalSource.sha256, originalGoalStatus: goal.status });
  } finally { db.exec('ROLLBACK'); db.close(); }
}
assert.equal(originals.length, 2);
for (const [path, hash] of monitored) assert.equal(sha(await readFile(path)), hash, path + ' changed');
await writeFile(resolve(values.output), JSON.stringify({
  protocol: 'independent-godot-diagnostic-freshness-main-audit-v1', cases, originals,
  auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  monitoredFiles: [...monitored].map(([path, sha256]) => ({ path, sha256 })),
  builtinOnly: true, readOnlyDatabases: true, monitoredFilesUnchanged: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored responses verify native tools and transport, not autonomous model development.',
    'The pre-repair red case used check_script; final fixtures add a native project and cover all four actions.',
    'startedAt conservatively bounds snapshot capture; a mutation before capture can also retire freshness.',
    'No current engine diagnostic proves complete player input, visual fidelity, motion or synchronized audio.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), nativeEvents: cases.reduce((s, c) => s + c.verifiedEvents, 0),
  nativeArchives: cases.reduce((s, c) => s + c.verifiedArchives, 0),
  originalEvents: originals.reduce((s, c) => s + c.verifiedEvents, 0), fullGoalComplete: false }));
