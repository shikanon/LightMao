import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Builtin-only, read-only verification of saved HTTP, Trace and source bytes.
// Do not import Store, production selectors, migrations, workers or providers.
const { values } = parseArgs({ options: {
  native: { type: 'string', multiple: true }, original: { type: 'string' },
  'terminal-audit': { type: 'string' }, recording: { type: 'string' },
  output: { type: 'string' },
} });
assert(values.native?.length && values.original && values['terminal-audit'] &&
  values.recording && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const content = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.filter(p => p.type === 'text').map(p => p.text).join('\n') : '';
const monitored = new Map<string, string>();
async function immutable(path: string) {
  const absolute = resolve(path), bytes = await readFile(absolute), hash = sha(bytes);
  if (monitored.has(absolute)) assert.equal(hash, monitored.get(absolute));
  else monitored.set(absolute, hash);
  return bytes;
}
const rows = (db: DatabaseSync, owner: string, kind: string): any[] => db.prepare(
  'SELECT id,data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
).all(kind, owner).map(r => {
  const v = JSON.parse(String(r.data)); assert.equal(v.id, r.id); return v;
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
        const p = payloads.get(event.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      }
    }
    assert.equal(chain.length, head.sequence); assert.equal(previous, head.lastHash);
  }
  assert.equal(verifiedEvents, events.length);
  const details = rows(db, owner, 'tool-detail');
  const archives = new Map(rows(db, owner, 'tool-payload').map(p => [p.id, p]));
  for (const d of details) {
    const p = archives.get(d.id); assert(p);
    assert.equal(sha(p.text), d.sha256); assert.equal(d.ownerId, owner);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
  }
  const payload = (ev: any) => JSON.parse(payloads.get(ev.payloadRef).text);
  return { events, heads, details, archives, payload, verifiedEvents };
}
function decodePage(raw: string) {
  const mark = '\n<file_contents untrusted="true">\n', suffix = '\n</file_contents>';
  const at = raw.indexOf(mark); assert(at >= 0 && raw.endsWith(suffix));
  return { header: JSON.parse(raw.slice(0, at)), text: raw.slice(at + mark.length, -suffix.length) };
}
function verifyPage(d: any, p: any, source: string) {
  assert.equal(d.exactPage, true); assert.equal(p.result.details.filePage, true);
  const raw = content(p.result.content); assert.equal(raw, d.summary); assert(raw.length <= 4800);
  const page = decodePage(raw), h = page.header, end = h.offset + page.text.length;
  assert.equal(h.path, p.arguments.path); assert.equal(h.sha256, sha(source));
  assert.equal(h.totalChars, source.length);
  assert.equal(page.text, source.slice(h.offset, end)); assert(page.text.length <= 4000);
  assert.equal(h.nextOffset, end < source.length ? end : null);
  const inspection = p.result.details.inspection;
  for (const [key, expected] of Object.entries({
    path: h.path, fileSha256: h.sha256, offset: h.offset, end, totalChars: source.length,
  })) assert.equal(inspection[key], expected);
  return { ...page, end };
}
const wireBodies = (list: any[]) => list.map(w => {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body);
});
const cases: any[] = [];
for (const input of values.native!) {
  const evidence = resolve(input), bytes = await immutable(evidence), e = JSON.parse(bytes.toString());
  assert.equal(e.protocol, 'native-json-source-selection-v1'); assert.equal(e.passed, true);
  assert.deepEqual(e.errors, []); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const f of e.sourceAtStart) assert.equal(sha(await immutable(f.path)), f.sha256);
  for (const key of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[key], 0);
  assert.equal(e.fixtureAuthored, true); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.productionBudgetsChanged, false);
  const upstream = wireBodies(e.wires), gateway = wireBodies(e.gatewayWires);
  assert.equal(upstream.length, 12); assert.equal(gateway.length, 12);
  for (const [i, body] of upstream.entries()) {
    assert.equal(body.stream, true);
    assert.deepEqual(body.messages, gateway[i].messages);
    assert.deepEqual(body.tools, gateway[i].tools);
    assert.deepEqual(body.tool_choice, gateway[i].tool_choice);
    const reader = body.tools.find((t: any) => t.function.name === 'read_file')?.function; assert(reader);
    assert(reader.parameters.properties.jsonPointer && reader.parameters.properties.valueOffset);
  }
  const database = join(dirname(evidence), 'local.sqlite'), cloudPath = join(dirname(evidence), 'server.sqlite');
  await immutable(database); await immutable(cloudPath);
  const db = new DatabaseSync(database, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    db.exec('BEGIN'); cloud.exec('BEGIN');
    const n = authenticate(db, e.owner);
    assert.equal(n.heads.length, 1); assert.equal(n.heads[0].id, e.run.id);
    assert.equal(n.heads[0].status, 'completed');
    const requestEvents = n.events.filter(ev => ev.kind === 'model.request');
    const http = n.events.filter(ev => ev.kind === 'model.http_request');
    assert.equal(requestEvents.length, 12); assert.equal(http.length, 12);
    for (const [i, ev] of requestEvents.entries()) {
      const body = n.payload(ev);
      // This authored fixture has no reasoning to sanitize. Both original
      // tool schemas and the messages must match the received upstream body.
      assert.deepEqual(body.messages, upstream[i].messages);
      assert.deepEqual(body.tools, upstream[i].tools);
      const sent = n.payload(http[i]).requestBody;
      assert.equal(sent.kind, 'utf8_string');
      assert.equal(sent.sha256, e.gatewayWires[i].sha256); assert.equal(sent.bytes, e.gatewayWires[i].bytes);
      assert(http[i].sequence > ev.sequence && (i === 11 || http[i].sequence < requestEvents[i + 1].sequence));
    }
    const expectedNames = ['load_capabilities', 'read_file', 'read_file', 'edit_file', 'read_file',
      'read_file', 'read_file', 'load_capabilities', 'edit_file', 'read_tool_result', 'read_file'];
    assert.deepEqual(n.details.map(d => d.name), expectedNames);
    const tools = n.details.map((d, i) => {
      assert.equal(d.toolCallId, 'json-main-' + i); assert.equal(d.runId, e.run.id);
      assert.equal(d.projectId, e.project.id); assert.equal(d.sessionId, e.sessionId);
      assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
      const p = JSON.parse(n.archives.get(d.id).text); assert.equal(p.isError, false);
      const finish = n.events.filter(ev => ev.kind === 'tool.finished' && ev.toolDetailRef === d.id);
      assert.equal(finish.length, 1); assert.equal(finish[0].name, d.name);
      return { d, p };
    });
    const original = e.original['docs/assembly.json'], script = e.original['main.js'];
    const fresh = original.replace('"unwired"', '"wired"'), freshScript = script.replace('"pending"', '"ready"');
    assert.equal(await immutable(join(e.project.root, 'main.js')).then(b => b.toString()), freshScript);
    assert.equal(await immutable(join(e.project.root, 'docs/assembly.json')).then(b => b.toString()), fresh);
    const pageRows: any[] = [];
    for (const i of [1, 2, 4, 5, 6, 10]) {
      const { d, p } = tools[i], source = i === 2 ? script : i === 10 ? fresh : original;
      const page = verifyPage(d, p, source), h = page.header;
      const message = upstream[i + 1].messages.find((m: any) =>
        m.role === 'tool' && m.tool_call_id === d.toolCallId);
      assert(message && content(message.content).includes(d.summary));
      if (i === 2) {
        assert.equal(h.offset, 0); assert.equal(page.text, script); assert.equal(h.jsonSelection, undefined);
      } else {
        const s = h.jsonSelection, pointer = p.arguments.jsonPointer;
        assert.equal(s.pointer, pointer);
        // Locate this fixture's three properties independently from the
        // production lexer. Preserve their original spelling and spacing.
        const key = pointer === '/modules' ? 'modules' : pointer === '/assets/notes' ? 'notes' :
          pointer === '/state' ? 'state' : assert.fail('Unexpected fixture pointer');
        const marker = `"${key}": `, start = source.indexOf(marker) + marker.length;
        assert(start >= marker.length && source.indexOf(marker, start) === -1);
        const parsed = JSON.parse(source);
        const selected = key === 'modules' ? parsed.modules : key === 'notes' ? parsed.assets.notes : parsed.state;
        const selectedText = key === 'modules' ? JSON.stringify(selected, null, 2)
          .split('\n').map((line, index) => index ? '  ' + line : line).join('\n') : JSON.stringify(selected);
        const end = start + selectedText.length;
        assert.equal(source.slice(start, end), selectedText);
        assert.equal(s.start, start); assert.equal(s.end, end); assert.equal(s.totalChars, end - start);
        assert.equal(s.valueOffset, p.arguments.valueOffset ?? 0);
        assert.equal(h.offset, start + s.valueOffset);
        assert.equal(s.nextValueOffset, page.end < end ? page.end - start : null);
        assert(h.offset > 10000 && h.totalChars > s.totalChars);
        if (i !== 5) assert.equal(s.valueOffset, 0);
      }
      pageRows.push({ ref: d.id, sha256: d.sha256, path: h.path, sourceSha256: h.sha256,
        offset: h.offset, end: page.end, totalChars: h.totalChars, selection: h.jsonSelection });
    }
    const notes = pageRows.filter(p => p.selection?.pointer === '/assets/notes');
    assert.equal(notes.length, 2); assert.equal(notes[1].offset, notes[0].end);
    assert.equal(notes[0].selection.nextValueOffset, notes[1].selection.valueOffset);
    assert.equal(notes[1].selection.nextValueOffset, null);
    const modules = JSON.parse(decodePage(tools[1].d.summary).text);
    assert.equal(modules.find((m: any) => m.role === 'main').path, tools[2].p.arguments.path);
    const edits: any[] = [];
    for (const [i, before, after] of [[3, script, freshScript], [8, original, fresh]] as const) {
      const { d, p } = tools[i], args = p.arguments, result = JSON.parse(content(p.result.content));
      assert(upstream[i].tools.some((t: any) => t.function.name === 'edit_file'));
      assert.equal(args.expectedSha256, sha(before)); assert.equal(result.previousSha256, sha(before));
      assert.equal(result.sha256, sha(after)); assert.equal(result.bytes, Buffer.byteLength(after));
      assert.equal(before.split(args.oldText).length, 2);
      assert.equal(before.replace(args.oldText, args.newText), after);
      edits.push({ ref: d.id, path: args.path, beforeSha256: sha(before), afterSha256: sha(after) });
    }
    for (const i of [0, 7]) {
      const { p } = tools[i], result = JSON.parse(content(p.result.content));
      assert.deepEqual(p.arguments.groups, ['project']); assert(result.loaded.includes('project'));
      assert(result.available.includes('edit_file'));
      assert(upstream[i].tools.find((t: any) => t.function.name === 'load_capabilities')
        .function.description.includes('project (write/edit'));
    }
    const oldState = tools[6], archiveRead = tools[9];
    assert.equal(archiveRead.p.arguments.ref, oldState.d.id);
    assert.equal(archiveRead.p.arguments.view, 'result');
    assert(content(archiveRead.p.result.content).includes(oldState.d.summary), 'Historical bytes must stay archived');
    for (const i of [9, 10, 11]) for (const m of upstream[i].messages.filter((m: any) => m.role === 'tool')) {
      const shown = content(m.content);
      assert(!shown.includes('"unwired"'));
      for (const old of [1, 4, 5, 6]) assert(!shown.includes(tools[old].d.id), 'Changed JSON pages must retire');
      assert(!shown.includes(archiveRead.d.id), 'Old archive read must not refresh source');
    }
    assert.equal(decodePage(tools[10].d.summary).text, '"wired"');
    assert.notEqual(pageRows.at(-1).sourceSha256, pageRows[0].sourceSha256);
    assert(pageRows.filter(p => p.path === 'docs/assembly.json').every(p => p.offset > 0 &&
      p.end - p.offset < p.totalChars), 'Subtree reads cannot prove full-file coverage');
    const run = rows(db, e.owner, 'run').find(r => r.id === e.run.id); assert(run);
    assert.equal(run.status, 'completed'); assert.equal(run.workMode, 'act');
    assert.equal(run.goalId, undefined); assert.equal(run.toolCount, 11); assert.equal(run.toolErrorCount, 0);
    for (const [database_, kind] of [[db, 'playtest'], [cloud, 'generation'], [cloud, 'perception-job']] as const)
      assert.equal(rows(database_, e.owner, kind).length, 0);
    cases.push({ evidence, evidenceSha256: sha(bytes), verifiedEvents: n.verifiedEvents,
      verifiedArchives: tools.length, upstreamRequests: upstream.length, gatewayRequests: gateway.length,
      runId: run.id, ordinaryActWithoutGoal: true, currentSources: e.sourceAtStart,
      pages: pageRows, successfulEdits: edits, loadedCurrentProjectTools: true,
      selectedPagesAndArchiveRetired: true, fullManifestRead: false,
      fixtureAuthored: true, realProviderCalls: 0, grantsAcceptance: false });
  } finally { db.exec('ROLLBACK'); cloud.exec('ROLLBACK'); db.close(); cloud.close(); }
}
const originalRoot = resolve(values.original!);
const receiptBytes = await immutable(join(originalRoot, 'receipt.json')), r = JSON.parse(receiptBytes.toString());
const terminalBytes = await immutable(values['terminal-audit']!), terminal = JSON.parse(terminalBytes.toString());
const prior = terminal.cases.find((c: any) => c.engine === 'Godot');
assert(terminal.verified && prior); assert.equal(r.engine, 'Godot');
assert.equal(sha(receiptBytes), '5cfe2535174870711d7caf5afdbb94f610802fcde3b5c67c9c6fee5dde7e4d25');
assert.equal(sha(receiptBytes), prior.receiptSha256);
assert.equal(r.finalSource.sha256, '259ffbe712324691c086cc00360c90aac465bfe1cefa3cca31ba0c82bd7faacd');
assert.equal(digest(r.finalSource.files), r.finalSource.sha256);
assert.equal(r.finalSource.sha256, prior.source.sha256);
for (const f of r.finalSource.files) {
  const bytes = await immutable(join(r.project.root, f.path));
  assert.equal(sha(bytes), f.sha256); assert.equal(bytes.length, f.bytes);
}
const recording = await immutable(values.recording!);
assert.equal(sha(recording), r.reference.sha256); assert.equal(recording.length, r.reference.bytes);
const originalPath = join(originalRoot, 'agent/local.sqlite'); await immutable(originalPath);
const db = new DatabaseSync(originalPath, { readOnly: true });
let original: any;
try {
  db.exec('BEGIN');
  const o = authenticate(db, r.owner);
  assert.equal(o.heads.length, prior.chains.length);
  for (const c of prior.chains) {
    const h = o.heads.find(h => h.id === c.id); assert(h);
    assert.equal(h.sequence, c.events); assert.equal(h.lastHash, c.lastHash);
  }
  const source = (await immutable(join(r.project.root, 'docs/game-contract.json'))).toString();
  const reads = o.details.filter(d => d.name === 'read_file').map(d => ({
    d, p: JSON.parse(o.archives.get(d.id).text),
  })).filter(({ p }) => p.arguments.path === 'docs/game-contract.json');
  assert.equal(reads.length, 28);
  const reports = reads.map(({ d, p }) => {
    assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
    const page = d.exactPage ? verifyPage(d, p, source) : undefined;
    if (!page) assert.equal(JSON.parse(content(p.result.content)), source);
    const inspection = p.result.details.inspection; assert.equal(inspection.fileSha256, sha(source));
    return { ref: d.id, sha256: d.sha256, runId: d.runId,
      main: d.sessionId === r.sessionId, exactPage: d.exactPage,
      offset: inspection.offset, end: inspection.end, totalChars: source.length,
      fullPage: !!page && page.header.offset === 0 && page.end === source.length };
  });
  assert(reports.some(p => p.fullPage)); assert.equal(reports.filter(p => p.main).length, 21);
  const goals = rows(db, r.owner, 'agent-goal');
  const goal = goals.find(g => g.id === r.initialAdmission.goalId); assert(goal);
  assert.equal(goal.status, prior.goalStatus); assert.equal(goal.runtime.sourceVersion, r.finalSource.sha256);
  assert.notEqual(goal.status, 'completed');
  original = { receiptSha256: sha(receiptBytes), terminalAuditSha256: sha(terminalBytes),
    sourceSha256: r.finalSource.sha256, recordingSha256: sha(recording),
    verifiedEvents: o.verifiedEvents, verifiedArchives: o.details.length, reads: reports,
    contractReads: reads.length, mainContractReads: reports.filter(p => p.main).length,
    exactFullPages: reports.filter(p => p.fullPage).length,
    archivedUnpagedFullResults: reports.filter(p => !p.exactPage).length,
    goalStatus: goal.status, sourceHashMatchesTerminalGoal: true,
    selectorAbsenceCausedOriginalFailure: 'unproved' };
} finally { db.exec('ROLLBACK'); db.close(); }
for (const [path, before] of monitored) assert.equal(sha(await readFile(path)), before, path + ' changed');
const output = {
  protocol: 'independent-json-source-selection-main-audit-v1', cases, original,
  monitoredFiles: [...monitored].map(([path, sha256]) => ({ path, sha256 })),
  auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  builtinOnly: true, readOnlyDatabases: true, monitoredFilesUnchanged: true,
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: [
    'Authored local HTTP responses prove tool/context transport and source edits, not real-model autonomous game quality.',
    'Original 28 contract reads include 21 Main reads, exact full pages and full archived unpaged results; it was not never read in full.',
    'Repeated overlapping reads do not establish the missing selector as the cause of original whole-game failure.',
    'Full playable gameplay, same-stage visuals, continuous actions and synchronized full audio remain unproved.',
  ],
};
await writeFile(resolve(values.output!), JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), cases: cases.length,
  nativeEvents: cases.reduce((n, c) => n + c.verifiedEvents, 0),
  originalEvents: original.verifiedEvents, originalReads: original.contractReads, fullGoalComplete: false }));
