import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Builtins only: never import LightMao, execute a worker or reopen a live Store.
const { values } = parseArgs({ options: { before: { type: 'string' }, after: { type: 'string' },
  built: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' } } });
assert(values.before && values.after && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path);
  const stat = await lstat(path);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
async function records(path: string, owner: string) {
  await original(path);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const result = spawnSync('python3', ['-c', [
    'import sqlite3,json,sys,pathlib',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'kinds=("trace-event","trace-head","trace-payload","tool-detail","tool-payload","run","generation","perception-job","playtest","game-preview")',
    'q="SELECT kind,id,owner,data FROM records WHERE owner=? AND kind IN ("+",".join("?" for _ in kinds)+") ORDER BY rowid"',
    'print(json.dumps(db.execute(q,(sys.argv[2],*kinds)).fetchall(),ensure_ascii=False))',
    'db.close()',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const rows: Array<{ kind: string; id: string; owner: string; value: any }> =
    JSON.parse(result.stdout).map(([kind, id, owner, data]: string[]) =>
      ({ kind, id, owner, value: JSON.parse(data) }));
  for (const r of rows) assert.equal(r.value.id, r.id);
  return { list: (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value),
    get: (kind: string, id: string) => {
      const found = rows.filter(r => r.kind === kind && r.id === id);
      assert.equal(found.length, 1, kind + ':' + id); return found[0].value;
    } };
}
type Records = Awaited<ReturnType<typeof records>>;
function authenticate(r: Records) {
  const events = r.list('trace-event'), details = r.list('tool-detail');
  const payload = (ev: any) => {
    const p = r.get('trace-payload', ev.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, ev.payloadSha256);
    return JSON.parse(p.text);
  };
  let count = 0;
  for (const head of r.list('trace-head')) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, ev] of chain.entries()) {
      const { hash, ...body } = ev;
      assert.equal(hash, digest(body)); assert.equal(ev.previousHash, previous);
      assert.equal(ev.sequence, i + 1); previous = hash; count++;
      if (ev.payloadRef) payload(ev);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(count, events.length);
  const tool = (id: string) => {
    const found = details.filter(d => d.id === id || d.toolCallId === id);
    assert.equal(found.length, 1); const d = found[0];
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const p = r.get('tool-payload', d.id);
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError);
    assert.equal(events.filter(ev => ev.kind === 'tool.finished' && ev.toolDetailRef === d.id).length, 1);
    return { detail: d, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.id);
  return { events, details, payload, tool };
}
function wire(w: any) {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body);
}
function line(v: string, prefix: string) {
  const row = v.split('\n').find(s => s.startsWith(prefix));
  assert(row, prefix); return JSON.parse(row.slice(prefix.length));
}
async function snapshot(preview: any, job: any) {
  assert.equal(preview.sourceSha256, job.sourceSha256);
  assert.equal(preview.snapshot.sha256, job.sourceSha256);
  assert.equal(digest(preview.snapshot.files), job.sourceSha256);
  assert.equal(preview.snapshot.totalBytes, preview.snapshot.files.reduce((n: number, f: any) => n + f.bytes, 0));
  for (const f of preview.snapshot.files) {
    const bytes = await original(join(preview.folder, 'project', f.path));
    assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256);
  }
}
await original(fileURLToPath(import.meta.url));
const cases: any[] = [];
for (const [path, passed, runtime] of [
  [values.before, false, 'source'], [values.after, true, 'source'], [values.built, true, 'dist'],
] as const) {
  const e = JSON.parse((await original(path)).toString());
  assert.equal(e.protocol, 'native-playtest-startup-v1');
  assert.equal(e.passed, passed); assert.equal(e.runtime, runtime);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  assert.equal(e.fixtureAuthored, true);
  for (const k of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[k], 0);
  assert.equal(e.productionBudgetsChanged, false); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.fullGoalComplete, false);
  if (passed) for (const f of e.sourceAtEnd) assert.equal(sha(await original(f.path)), f.sha256);
  const bodies = e.wires.map(wire), gateways = e.gatewayWires.map(wire);
  assert.equal(bodies.length, passed ? 6 : 2); assert.equal(gateways.length, bodies.length);
  const local = await records(join(e.root, 'local.sqlite'), e.owner),
    cloud = await records(join(e.root, 'server.sqlite'), e.owner), auth = authenticate(local);
  assert.equal(cloud.list('generation').length, 0); assert.equal(cloud.list('perception-job').length, 0);
  const http = auth.events.filter(ev => ev.kind === 'model.http_request');
  for (const [i, body] of bodies.entries()) {
    assert.equal(body.stream, true);
    assert.deepEqual(body.messages, gateways[i].messages); assert.deepEqual(body.tools, gateways[i].tools);
    const matches = http.filter(ev => {
      const p = auth.payload(ev);
      return p.requestBody.sha256 === e.gatewayWires[i].sha256 &&
        p.requestBody.bytes === e.gatewayWires[i].bytes;
    });
    assert.equal(matches.length, 1);
    assert.equal(auth.events.filter(ev => ev.kind === 'model.request' && ev.spanId === matches[0].spanId).length, 1);
    if (e.wires[i].reply) {
      const reply = e.wires[i].reply;
      assert.equal(sha(reply.body), reply.sha256); assert.equal(Buffer.byteLength(reply.body), reply.bytes);
      const frames = reply.body.split('\n\n').filter((s: string) => s.startsWith('data: {'))
        .map((s: string) => JSON.parse(s.slice(6)));
      for (const c of frames[0].choices[0].delta.tool_calls || []) {
        const t = auth.tool(c.id);
        assert.equal(t.detail.name, c.function.name);
        assert.deepEqual(t.raw.arguments, JSON.parse(c.function.arguments));
      }
    }
  }
  const toolMessage = (body: any, id: string) => body.messages.find((m: any) =>
    m.role === 'tool' && m.tool_call_id === id);
  const t = auth.tool('startup-failed'), value = JSON.parse(t.result), j = local.get('playtest', value.id);
  assert.equal(t.detail.state, 'failed'); assert.equal(t.detail.isError, true);
  const { runtimeSummary, source, logRef, priorRulePass: _, ...result } = value;
  const { ownerId: __, ...stored } = j;
  assert.deepEqual(result, stored); assert.equal(logRef, j.id);
  assert.equal(source, 'actual-browser-input-and-action-rules');
  assert.equal(j.requestId, `${t.detail.runId}:${t.detail.toolCallId}`);
  assert.equal(j.status, 'failed'); assert.equal(j.inputActions, 1);
  assert.equal(j.lastObservedState.presses, 1); assert.equal(j.assertions[0].observed, false);
  assert.equal(j.runtimeDiagnostics.gameDeclared.data.passed, true);
  assert.equal(j.runtimeDiagnostics.sourceSha256, j.sourceSha256);
  const preview = local.get('game-preview', j.previewId);
  await snapshot(preview, j);
  assert(!preview.snapshot.files.some((f: any) => f.path === 'src/renderer.js'));
  await assert.rejects(lstat(join(preview.folder, 'project/src/renderer.js')), { code: 'ENOENT' });
  const failed = j.resourceLoads.entries.filter((f: any) => f.httpStatus !== 200);
  assert.deepEqual(failed, [{ path: 'src/renderer.js', requests: 1, httpStatus: 404 }]);
  const diagnostic = j.runtimeDiagnostics;
  assert.equal(diagnostic.gameDeclared.provenance, 'game-declared-untrusted');
  assert(diagnostic.gameDeclared.data.bootError.endsWith('/src/renderer.js'));
  const shown = text(toolMessage(bodies[1], 'startup-failed').content);
  assert(shown.includes(t.detail.summary) && shown.includes(t.detail.id));
  assert(t.detail.summary.length <= 1580);
  const checked: any[] = [];
  for (const job of local.list('playtest')) {
    const p = local.get('game-preview', job.previewId);
    await snapshot(p, job);
    assert.equal(p.ownerId, e.owner); assert.equal(p.projectId, e.project.id); assert.equal(p.sessionId, e.sessionId);
    assert(Date.parse(job.sourceObservedAt) <= Date.parse(job.startedAt));
    const folder = join(e.root, 'playtests', e.owner, job.id);
    const png = await original(join(folder, 'screenshot.png'));
    assert.equal(sha(png), job.screenshotSha256);
    assert.equal(sha(png), job.runtimeDiagnostics.captureSha256);
    const trace = JSON.parse((await original(join(folder, 'trace.json'))).toString());
    const inputs = trace.filter((r: any) => r.executed && r.executed !== 'WAIT');
    assert.equal(inputs.length, 1); assert.equal(inputs[0].executed, 'PRESS_KEY');
    const effect = inputs[0].after.recentActions.find((r: any) =>
      r.afterObservationId === inputs[0].after.id && r.operation === 'PRESS_KEY');
    assert(effect);
    assert.equal(effect.beforeGameState.presses, 0); assert.equal(effect.afterGameState.presses, 1);
    const main = await original(join(p.folder, 'project/src/main.js'));
    assert.equal(main.toString(), e.fixtureSources.main);
    assert.equal((await original(join(p.folder, 'project/index.html'))).toString(), e.fixtureSources.index);
    checked.push({ id: job.id, sourceSha256: job.sourceSha256, screenshotSha256: sha(png),
      inputActions: job.inputActions, status: job.status, bootReady: job.assertions[0].observed });
  }
  if (!passed) {
    assert.deepEqual(e.errors, ['actual next Main request must contain the exact failed resource row']);
    assert.equal(auth.details.length, 1);
    assert(!shown.includes('资源失败 ') && !shown.includes('启动自报 '));
    assert.equal(runtimeSummary.declaredStartup, undefined);
    assert.equal(local.list('playtest').length, 1);
  } else {
    assert.deepEqual(e.errors, []); assert.equal(auth.details.length, 6);
    assert.equal(local.list('playtest').length, 2);
    assert.deepEqual(line(shown, '资源失败 '), failed[0]);
    const clue = line(shown, '启动自报 ');
    assert.equal(clue.provenance, 'game-declared-untrusted'); assert.equal(clue.acceptance, false);
    assert.equal(clue.bootError, diagnostic.gameDeclared.data.bootError);
    assert.deepEqual(runtimeSummary.declaredStartup, {
      sourceSha256: j.sourceSha256, observationId: diagnostic.observationId,
      observedAt: diagnostic.observedAt, provenance: 'game-declared-untrusted',
      acceptance: false, bootError: diagnostic.gameDeclared.data.bootError,
    });
    const archive = auth.tool('startup-archive-before'), late = auth.tool('startup-archive-after');
    assert.equal(archive.raw.arguments.ref, t.detail.id); assert.equal(late.raw.arguments.ref, t.detail.id);
    assert.equal(archive.raw.arguments.query, 'renderer.js');
    assert.equal(archive.result, late.result);
    assert(text(toolMessage(bodies[2], 'startup-archive-before').content).includes('bootError'));
    const repair = auth.tool('startup-repair');
    assert.equal(repair.raw.arguments.path, line(shown, '资源失败 ').path);
    assert.equal(repair.raw.arguments.content, e.fixtureSources.renderer);
    for (const id of ['startup-failed', 'startup-archive-before']) assert(!toolMessage(bodies[3], id));
    for (const id of ['startup-archive-after', 'startup-log-after']) assert(!toolMessage(bodies[4], id));
    const now = auth.tool('startup-current'), good = JSON.parse(now.result);
    assert.equal(good.status, 'passed'); assert.equal(good.inputActions, 1);
    assert.notEqual(good.sourceSha256, j.sourceSha256);
    assert.equal(good.runtimeDiagnostics.gameDeclared.data.bootError, '');
    assert.equal(good.runtimeSummary.declaredStartup, undefined);
    assert.equal(good.resourceLoads.entries.filter((f: any) => f.httpStatus !== 200).length, 0);
    const current = text(toolMessage(bodies[5], 'startup-current').content);
    assert(current.includes(now.detail.summary) && current.includes(' · passed · 版本 '));
    assert(!current.includes('资源失败 ') && !current.includes('启动自报 '));
    assert.equal((await original(join(e.project.root, 'src/renderer.js'))).toString(), repair.raw.arguments.content);
    assert.equal(local.get('run', e.run.id).status, 'completed');
  }
  cases.push({ path: resolve(path), evidenceSha256: originals.get(resolve(path)), passed, runtime,
    upstreamRequests: bodies.length, nativeGatewayRequests: gateways.length,
    authenticatedHttpRequests: gateways.length, verifiedEvents: auth.events.length,
    verifiedArchives: auth.details.length, playtests: checked });
}
const root = resolve(values.original), receipt = JSON.parse((await original(join(root, 'receipt.json'))).toString());
const db = await records(join(root, 'agent/local.sqlite'), receipt.owner), auth = authenticate(db);
const t = auth.tool('c7f874be229dfd1f590987a1ee90413c783da50a0a72a31cbc6695ada66dbb70');
assert.equal(t.detail.sha256, '3f3875bd731eadb7e4fc97501b2976ff09b085752eb06ef581f8ad4956fdaec0');
const value = JSON.parse(t.result), job = db.get('playtest', value.id);
assert.equal(job.id, '0495942a-51ae-4378-af8f-7cde28373576');
assert.equal(job.status, 'failed'); assert.equal(job.inputActions, 0); assert.equal(job.steps, 20);
assert.equal(job.sourceSha256, '55a2e68b10557f432323771c472197fdba2bc84498af8447f6660482f2180c4c');
assert.equal(value.sourceSha256, job.sourceSha256);
assert.deepEqual(value.resourceLoads, job.resourceLoads);
assert.deepEqual(value.runtimeDiagnostics, job.runtimeDiagnostics);
assert.equal(job.requestId, `${t.detail.runId}:${t.detail.toolCallId}`);
await snapshot(db.get('game-preview', job.previewId), job);
const failure = job.resourceLoads.entries.find((f: any) => f.path === 'src/renderer.js');
assert.equal(failure.httpStatus, 404);
assert.equal(job.resourceLoads.sourceSha256, job.sourceSha256);
assert.equal(job.runtimeDiagnostics.sourceSha256, job.sourceSha256);
assert.equal(job.runtimeDiagnostics.gameDeclared.provenance, 'game-declared-untrusted');
assert(job.runtimeDiagnostics.gameDeclared.data.bootError.endsWith('/src/renderer.js'));
assert.equal(value.runtimeSummary.resourceLoads.servedPaths, 4);
assert.equal(value.runtimeSummary.resourceLoads.failedPaths, 1);
assert.equal(value.runtimeSummary.declaredStartup, undefined);
assert.equal(value.runtimeSummary.runtimeDiagnostics.gameDeclared.data, undefined);
assert(!t.detail.summary.includes('src/renderer.js') && !t.detail.summary.includes('bootError'));
const originalCase = { ref: t.detail.id, payloadSha256: t.detail.sha256, playtestId: job.id,
  sourceSha256: job.sourceSha256, failedPath: failure.path, httpStatus: failure.httpStatus,
  summaryServedPaths: 4, summaryFailedPaths: 1, gameDeclaredProvenance: 'game-declared-untrusted',
  startupOmitted: true, summaryFailurePathOmitted: true,
  originalNextMainDelivery: 'unproved', fullFailureCausality: 'unproved',
  verifiedEvents: auth.events.length, verifiedArchives: auth.details.length };
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
const output = { protocol: 'independent-playtest-startup-audit-v1', verified: true, cases, originalCase,
  verifiedEvents: cases.reduce((n, c) => n + c.verifiedEvents, 0) + auth.events.length,
  verifiedArchives: cases.reduce((n, c) => n + c.verifiedArchives, 0) + auth.details.length,
  unchangedFiles: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  realProviderCalls: 0, evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
  limitations: [
    'Authored local responses prove delivery, real Electron input and source retirement, not autonomous model reasoning.',
    'HTTP responses do not prove decoding, visibility or playback; game-declared bootError is not a host error or causal proof.',
    'Original archived summary omission does not prove the contents of the original next Main HTTP request.',
    'Full real-model gameplay, pixels, continuous animation and synchronized complete audio remain unproved.',
  ] };
await writeFile(resolve(values.output), JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(await readFile(values.output)),
  events: output.verifiedEvents, archives: output.verifiedArchives, unchangedFiles: originals.size }));
