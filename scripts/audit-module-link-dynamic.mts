import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Raw authentication only: no LightMao code, Store, worker, provider or resume.
const { values } = parseArgs({ options: { before: { type: 'string' }, after: { type: 'string' },
  built: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' } } });
assert(values.before && values.after && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const stat = await lstat(path);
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
    for (const [index, ev] of chain.entries()) {
      const { hash, ...body } = ev;
      assert.equal(hash, digest(body)); assert.equal(ev.previousHash, previous);
      assert.equal(ev.sequence, index + 1); previous = hash; count++;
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
function wireBodies(wires: any[]) {
  return wires.map(w => {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    return JSON.parse(w.body);
  });
}
await original(fileURLToPath(import.meta.url));
const cases: any[] = [];
for (const [path, passed, runtime] of [
  [values.before, false, 'source'], [values.after, true, 'source'], [values.built, true, 'dist'],
] as const) {
  const e = JSON.parse((await original(path)).toString());
  assert.equal(e.protocol, 'native-literal-dynamic-module-v1');
  assert.equal(e.passed, passed); assert.equal(e.runtime, runtime);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const key of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[key], 0);
  assert.equal(e.fixtureAuthored, true); assert.equal(e.productionBudgetsChanged, false);
  assert.equal(e.grantsAcceptance, false);
  if (passed) for (const f of e.sourceAtEnd) assert.equal(sha(await original(f.path)), f.sha256);
  const upstream = wireBodies(e.wires), gateway = wireBodies(e.gatewayWires);
  assert.equal(upstream.length, passed ? 7 : 2); assert.equal(gateway.length, upstream.length);
  for (const body of upstream) {
    assert.equal(body.stream, true);
    const matching = gateway.filter(g => digest(g.messages) === digest(body.messages));
    assert.equal(matching.length, 1);
    assert.deepEqual(matching[0].tools, body.tools); assert.deepEqual(matching[0].tool_choice, body.tool_choice);
  }
  const local = await records(join(e.root, 'local.sqlite'), e.owner),
    cloud = await records(join(e.root, 'server.sqlite'), e.owner), auth = authenticate(local);
  assert.equal(local.list('playtest').length, 0);
  assert.equal(cloud.list('generation').length, 0); assert.equal(cloud.list('perception-job').length, 0);
  const observed: any[] = [];
  for (const d of auth.details) {
    const t = auth.tool(d.id); assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
    assert.equal(d.ownerId, e.owner); assert.equal(d.projectId, e.project.id);
    assert.equal(d.sessionId, e.sessionId); assert.equal(d.runId, e.run.id);
    const v = JSON.parse(t.result), full = d.name === 'write_file' ? v.moduleLinks : v;
    assert.equal(full.sourceSnapshotSha256, digest(full.files));
    assert.equal(full.filesOmitted, 0); assert.equal(full.issuesOmitted, 0);
    assert.equal(full.executed, false); assert.equal(full.emitted, false); assert.equal(full.externalReads, false);
    for (const f of full.files) {
      const bytes = await original(join(e.project.root, f.path));
      assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256);
    }
    if (d.name === 'write_file') assert.equal(t.raw.arguments.content, (await original(join(e.project.root, t.raw.arguments.path))).toString());
    const index = Number(d.toolCallId.replace('dynamic-native-', ''));
    const message = upstream[index].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === d.toolCallId);
    assert(message); const shownText = text(message.content);
    assert(shownText.includes(d.id));
    const shown = JSON.parse(shownText.slice(shownText.indexOf('{'), shownText.lastIndexOf('\n详情引用 ')));
    assert.equal(shown.moduleLinks.sourceSnapshotSha256, full.sourceSnapshotSha256);
    assert.equal(shown.moduleLinks.status, full.status); assert.equal(shown.moduleLinks.complete, full.complete);
    assert.deepEqual(shown.moduleLinks.scopeIssues, full.issues);
    assert.equal(shown.moduleLinks.scopeIssuesInArchive, 0);
    assert(JSON.stringify(shown).length <= 1580);
    observed.push({ callId: d.toolCallId, ref: d.id, sha256: d.sha256, files: full.files, issues: full.issues,
      status: full.status, complete: full.complete, sourceSnapshotSha256: full.sourceSnapshotSha256 });
  }
  const first = observed[0]; assert.equal(first.status, 'unknown'); assert.equal(first.complete, false);
  if (!passed) {
    assert.equal(auth.details.length, 1);
    assert.deepEqual(e.errors, ['actual next Main request must contain the exact missing literal dynamic target']);
    assert.deepEqual(first.issues, [{ path: 'src/main.js', reason: 'dynamic_import_not_checked' }]);
    assert.equal(first.files.length, 1);
  } else {
    assert.deepEqual(e.errors, []);
    assert.deepEqual(auth.details.map(d => d.name),
      ['write_file', 'inspect_module_links', 'write_file', 'inspect_module_links', 'write_file', 'inspect_module_links']);
    assert.deepEqual(first.issues, [
      { path: 'runtime/renderer.js', reason: 'missing_relative_file' },
      { path: 'src/main.js', reason: 'dynamic_import_not_checked', specifier: '../runtime/renderer.js' },
    ]);
    assert(!upstream[3].messages.some((m: any) => m.role === 'tool' &&
      text(m.content).includes('"path":"runtime/renderer.js","reason":"missing_relative_file"')));
    assert(!upstream[5].messages.some((m: any) => m.role === 'tool' && text(m.content).includes('"missing_relative_file"')));
    const middle = observed[3], last = observed[5], full = JSON.parse(auth.tool('dynamic-native-6').result);
    assert.equal(middle.files.length, 2);
    assert(middle.issues.some((i: any) => i.path === 'runtime/drawing.js' && i.reason === 'missing_relative_file'));
    assert(middle.issues.some((i: any) => i.path === 'runtime/renderer.js' &&
      i.reason === 'unresolved_relative_file' && i.specifier === './drawing.js'));
    assert.equal(last.files.length, 3); assert.equal(full.checkedBindings, 1); assert.equal(full.staticLinks, 1);
    assert.equal(last.status, 'unknown'); assert.equal(last.complete, false); assert.deepEqual(full.diagnostics, []);
    assert.deepEqual(last.issues, [{ path: 'src/main.js', reason: 'dynamic_import_not_checked', specifier: '../runtime/renderer.js' }]);
    assert.equal(local.get('run', e.run.id).status, 'completed');
  }
  cases.push({ path: resolve(path), evidenceSha256: originals.get(resolve(path)), passed, runtime,
    upstreamRequests: upstream.length, gatewayRequests: gateway.length,
    verifiedEvents: auth.events.length, verifiedArchives: auth.details.length, observed });
}
const root = resolve(values.original), receipt = JSON.parse((await original(join(root, 'receipt.json'))).toString()),
  db = await records(join(root, 'agent/local.sqlite'), receipt.owner), auth = authenticate(db);
const play = db.get('playtest', '0495942a-51ae-4378-af8f-7cde28373576'), preview = db.get('game-preview', play.previewId);
assert.equal(play.status, 'failed'); assert.equal(play.steps, 20); assert.equal(play.inputActions, 0);
assert.equal(play.sourceSha256, '55a2e68b10557f432323771c472197fdba2bc84498af8447f6660482f2180c4c');
assert.equal(preview.sourceSha256, play.sourceSha256); assert.equal(preview.snapshot.sha256, digest(preview.snapshot.files));
const previewRoot = join(preview.folder, 'project');
for (const f of preview.snapshot.files) {
  const bytes = await original(join(previewRoot, f.path)); assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256);
}
const main = (await original(join(previewRoot, 'src/main.js'))).toString();
assert(main.includes("await import('./renderer.js')"));
assert(!preview.snapshot.files.some((f: any) => f.path === 'src/renderer.js'));
await assert.rejects(lstat(join(previewRoot, 'src/renderer.js')), { code: 'ENOENT' });
const rd = auth.tool('0f5afe56e2347ec69a665ffb880a389ddabb52fe93aef97c0f8ed456f9baf986');
assert.equal(rd.detail.sha256, 'fed4be55a1f33d45303afe94857768aa6390f3a0592eb7f2608ba057c5708eac');
const marker = '\n<file_contents untrusted="true">\n', headerEnd = rd.result.indexOf(marker);
assert(headerEnd > 0); const header = JSON.parse(rd.result.slice(0, headerEnd));
assert.equal(header.path, 'src/main.js'); assert.equal(header.sha256, sha(main)); assert.equal(header.totalChars, main.length);
const page = rd.result.slice(headerEnd + marker.length, rd.result.lastIndexOf('\n</file_contents>'));
assert.equal(page, main.slice(header.offset, header.nextOffset));
const resource = play.resourceLoads.entries.find((r: any) => r.path === 'src/renderer.js');
assert(resource); assert.equal(resource.httpStatus, 404);
assert.equal(play.resourceLoads.sourceSha256, play.sourceSha256);
assert.equal(play.runtimeDiagnostics.sourceSha256, play.sourceSha256);
assert.equal(play.runtimeDiagnostics.gameDeclared.provenance, 'game-declared-untrusted');
assert.equal(play.runtimeDiagnostics.gameDeclared.data.mode, 'fallback');
assert(play.runtimeDiagnostics.gameDeclared.data.bootError.endsWith('/src/renderer.js'));
assert.equal(receipt.finalSource.sha256, digest(receipt.finalSource.files));
for (const f of receipt.finalSource.files) {
  const bytes = await original(join(receipt.project.root, f.path)); assert.equal(bytes.length, f.bytes); assert.equal(sha(bytes), f.sha256);
}
const finalMain = (await original(join(receipt.project.root, 'src/main.js'))).toString();
assert(finalMain.includes("await import('../runtime/renderer.js')"));
const originalCase = { verifiedEvents: auth.events.length, verifiedArchives: auth.details.length,
  playtestId: play.id, previewSourceSha256: play.sourceSha256, mainSha256: sha(main),
  originalRead: { ref: rd.detail.id, sha256: rd.detail.sha256, sourceSha256: header.sha256 },
  literal: './renderer.js', missingPath: 'src/renderer.js', httpStatus: resource.httpStatus,
  phase: play.lastObservedState.phase, inputActions: play.inputActions,
  fallbackProvenance: 'game-declared-untrusted', finalSourceSha256: receipt.finalSource.sha256,
  laterLiteral: '../runtime/renderer.js', laterMainSha256: sha(finalMain),
  fullFailureCausality: 'unproved' };
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
const output = { protocol: 'independent-literal-dynamic-module-audit-v1', verified: true, cases, originalCase,
  verifiedEvents: cases.reduce((n, c) => n + c.verifiedEvents, 0) + auth.events.length,
  verifiedArchives: cases.reduce((n, c) => n + c.verifiedArchives, 0) + auth.details.length,
  unchangedFiles: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  realProviderCalls: 0, evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false,
  limitations: [
    'Authored loopback responses prove native path diagnostics and source retirement, not autonomous model reasoning.',
    'Literal file existence does not prove dynamic execution, namespace exports, import options, load order or bundler behavior.',
    'Original HTTP 404 and game-declared fallback do not prove every cause of the failed reference recreation.',
    'Full real-model gameplay, visual identities, continuous animation and synchronized complete audio remain unproved.',
  ] };
await writeFile(resolve(values.output), JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(await readFile(values.output)),
  events: output.verifiedEvents, archives: output.verifiedArchives, unchangedFiles: originals.size }));
