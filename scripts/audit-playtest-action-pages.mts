import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';

// Independent audit: system libraries and immutable SQLite only. No product
// parser, service, schema or test helper supplies the assertions below.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, original: { type: 'string' },
  output: { type: 'string' },
} });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path); const stat = await lstat(path);
  assert(stat.isFile() && !stat.isSymbolicLink());
  const bytes = await readFile(path), hash = sha(bytes);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path)); else preserved.set(path, hash);
  return bytes;
}
async function records(path: string, owner?: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","playtest","game-preview","run","project","generation","perception-job")',
    'q="select kind,id,data from records where kind in ("+",".join("?" for _ in k)+")"',
    'args=list(k)',
    'if len(sys.argv)>2:q+=" and owner=?";args.append(sys.argv[2])',
    'print(json.dumps(c.execute(q+" order by rowid",args).fetchall(),ensure_ascii=False))',
  ].join('\n'), path, ...(owner ? [owner] : [])], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr);
  const rows = JSON.parse(response.stdout).map(([kind, id, value]: string[]) => ({ kind, id, value: JSON.parse(value) }));
  const list = (kind: string): any[] => rows.filter((r: any) => r.kind === kind).map((r: any) => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter((r: any) => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    assert.equal(found[0].value.id, id); return found[0].value;
  };
  const events = list('trace-event'), tools = list('tool-detail');
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256); return JSON.parse(p.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(digest(body), hash); assert.equal(event.sequence, index + 1);
      assert.equal(event.previousHash, previous); previous = hash; authenticated++;
      if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(authenticated, events.length);
  const tool = (id: string) => {
    const found = tools.filter(t => t.id === id || t.toolCallId === id); assert.equal(found.length, 1);
    const detail = found[0], p = get('tool-payload', detail.id);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(sha(p.text), detail.sha256); assert.equal(p.text.length, detail.payloadChars);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, detail.isError);
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === detail.id).length, 1);
    const resultText = text(raw.result.content);
    let result: any;
    try { result = JSON.parse(resultText); } catch { /* Previews may return plain text. */ }
    return { detail, raw, result, resultText };
  };
  for (const detail of tools) {
    // Not every historical tool result is JSON.
    const p = get('tool-payload', detail.id); assert.equal(sha(p.text), detail.sha256);
    assert.equal(p.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === detail.id).length, 1);
  }
  return { list, get, events, tools, payload, tool };
}
async function snapshot(preview: any, expected: string) {
  assert.equal(digest(preview.snapshot.files), expected); assert.equal(preview.sourceSha256, expected);
  let total = 0;
  for (const file of preview.snapshot.files) {
    const bytes = await read(join(preview.folder, 'project', file.path));
    assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes); total += bytes.length;
  }
  assert.equal(total, preview.snapshot.totalBytes);
}
function originalValue(bounded: any, value: any) {
  if (value === undefined) assert.deepEqual(bounded, { present: false });
  else if (bounded.complete) assert.deepEqual(bounded.value, value);
  else {
    assert.equal(bounded.present, true);
    assert.equal(bounded.originalBytes, Buffer.byteLength(JSON.stringify(value)));
  }
}
async function pages(pages: any[], job: any, folder: string) {
  const bytes = await read(join(folder, 'trace.json')), raw = bytes.toString(), trace = JSON.parse(raw);
  const decisions = trace.flatMap((entry: any, index: number) =>
    entry.observation && entry.decision ? [{ entry, index }] : []);
  let offset = 0, availableCaptures = 0;
  const seen = new Set<string>();
  const verifyCapture = async (link: any, id: string) => {
    const found = (job.captures || []).filter((c: any) => c.observationId === id && c.sourceSha256 === job.sourceSha256);
    if (found.length !== 1) {
      assert.equal(link.status, 'unknown');
      assert.equal(link.reason, found.length ? 'ambiguous-captures' : 'no-same-source-capture');
      return;
    }
    const capture = found[0];
    assert.equal(link.status, 'available'); assert.equal(link.id, capture.id);
    for (const key of ['sha256', 'bytes', 'seconds', 'observedAt', 'capturedAt']) assert.equal(link[key], capture[key]);
    const pixels = await read(join(folder, capture.id + '.jpg'));
    assert.equal(sha(pixels), capture.sha256); assert.equal(pixels.length, capture.bytes);
    availableCaptures++; seen.add(capture.id);
  };
  for (const page of pages) {
    assert.equal(page.protocol, 'playtest-action-page-v1'); assert.equal(page.view, 'actions');
    assert.equal(page.playtestId, job.id); assert.equal(page.projectId, job.projectId);
    assert.equal(page.sessionId, job.sessionId); assert.equal(page.sourceSha256, job.sourceSha256);
    assert.equal(page.snapshot, sha(bytes)); assert.equal(page.totalChars, raw.length);
    assert.equal(page.offset, offset); assert.equal(page.total, decisions.length);
    assert.equal(page.returned, page.rows.length); assert(page.returned > 0);
    assert.equal(page.omittedLargeRecords, 0); assert.equal(page.acceptance, false);
    assert.equal(page.coverage, 'parseable-decision-records-in-log-order');
    assert.equal(page.gameStateProvenance, 'game-declared-untrusted');
    assert.equal(page.captureTiming, 'collected-after-observation; not-atomic-with-input');
    assert(Buffer.byteLength(JSON.stringify(page)) <= 4000);
    for (const row of page.rows) {
      const { entry, index } = decisions[offset];
      assert.equal(row.index, offset); assert.equal(row.record.index, index);
      assert.deepEqual(JSON.parse(raw.slice(row.record.offset, row.record.end)), entry);
      originalValue(row.before.observationId, entry.observation.id);
      originalValue(row.before.state, entry.observation.gameState);
      originalValue(row.before.availableActions, entry.observation.actions);
      originalValue(row.proposed, entry.decision); originalValue(row.decisionRecordedAt, entry.at);
      await verifyCapture(row.before.capture, entry.observation.id);
      const after = trace[index + 1];
      if (after?.after) {
        assert(row.after); assert.equal(row.after.record.index, index + 1);
        assert.deepEqual(JSON.parse(raw.slice(row.after.record.offset, row.after.record.end)), after);
        originalValue(row.after.observationId, after.after.id); originalValue(row.after.state, after.after.gameState);
        await verifyCapture(row.after.capture, after.after.id);
        assert.equal(row.execution?.operation, after.executed);
        if (after.executed) assert.equal(row.execution.recordIndex, index + 1);
      } else { assert.equal(row.after, undefined); assert.equal(row.execution, undefined); }
      offset++;
    }
    assert.deepEqual(page.nextCursor, offset === decisions.length ? null : { offset, snapshot: sha(bytes) });
  }
  assert.equal(offset, decisions.length);
  const inputs = trace.filter((r: any) => r.executed && r.executed !== 'WAIT');
  assert.equal(inputs.length, job.inputActions);
  return { decisions: offset, actualInputs: inputs.length, availableCaptureLinks: availableCaptures,
    distinctCaptures: seen.size, traceSha256: sha(bytes) };
}

const cases: any[] = [];
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'native-playtest-action-pages-v1'); assert.equal(e.runtime, runtime);
  assert.equal(e.passed, true); assert.equal(e.fixtureAuthored, true); assert.deepEqual(e.errors, []);
  assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  for (const key of ['realProviderCalls', 'generationSubmissions', 'perceptionSubmissions', 'evaluatedCaseWrites'])
    assert.equal(e[key], 0);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const file of e.sourceAtEnd) assert.equal(sha(await read(file.path)), file.sha256);
  const r = await records(join(e.root, 'local.sqlite'), e.owner), cloud = await records(join(e.root, 'server.sqlite'), e.owner);
  assert.equal(cloud.list('generation').length, 0); assert.equal(cloud.list('perception-job').length, 0);
  const wire = (value: any) => {
    assert.equal(sha(value.body), value.sha256); assert.equal(Buffer.byteLength(value.body), value.bytes);
    return JSON.parse(value.body);
  };
  const bodies = e.wires.map(wire), gateways = e.gatewayWires.map(wire);
  assert.equal(bodies.length, gateways.length);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(body.messages, gateways[index].messages); assert.deepEqual(body.tools, gateways[index].tools);
    const events = r.events.filter(event => event.kind === 'model.http_request' &&
      r.payload(event).requestBody.sha256 === e.gatewayWires[index].sha256);
    assert.equal(events.length, 1);
    assert.equal(r.payload(events[0]).requestBody.bytes, e.gatewayWires[index].bytes);
    const reply = e.wires[index].reply;
    assert.equal(sha(reply.body), reply.sha256); assert.equal(Buffer.byteLength(reply.body), reply.bytes);
    const calls = JSON.parse(reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls || [];
    for (const call of calls) {
      const t = r.tool(call.id); assert.equal(t.detail.name, call.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments)); assert.equal(t.raw.isError, false);
      assert(body.tools.some((tool: any) => tool.function.name === call.function.name));
      const next = bodies[index + 1].messages.find((m: any) => m.tool_call_id === call.id);
      if (call.id === 'late-old') {
        assert.equal(next, undefined); assert.deepEqual(t.result, e.pages[0].page);
      } else {
        assert(next); assert(text(next.content).includes(t.detail.id));
        assert(text(next.content).includes(t.detail.summary));
      }
    }
  }
  assert.deepEqual(r.get('run', e.run.id), e.run); assert.equal(e.run.status, 'completed');
  const job = r.get('playtest', e.playtestId); assert.equal(r.list('playtest').length, 1);
  assert.equal(job.status, 'passed'); assert.equal(job.inputActions, 2);
  assert.equal(job.runId, e.run.id); assert.equal(job.sessionId, e.sessionId);
  assert.deepEqual(job.lastObservedState.build, ['perkA', 'perkB', 'perkC']);
  assert.equal(job.sourceSha256, e.oldSha);
  await snapshot(r.get('game-preview', job.previewId), job.sourceSha256);
  const current = r.list('game-preview').find(p => p.sourceSha256 === e.previewSha);
  assert(current); assert.notEqual(current.sourceSha256, e.oldSha); await snapshot(current, e.previewSha);
  const change = r.tool('change');
  assert.equal(change.raw.arguments.expectedSha256, sha(e.original));
  assert.equal(change.result.previousSha256, sha(e.original)); assert.equal(change.result.sha256, sha(e.changed));
  assert.equal((await read(join(e.project.root, 'index.html'))).toString(), e.changed);
  for (const p of e.pages) {
    const t = r.tool(p.callId); assert.deepEqual(t.result, p.page); assert.equal(t.detail.exactPage, true);
    assert.equal(t.detail.summary, JSON.stringify(p.page));
    assert.equal(t.raw.arguments.offset, p.page.offset);
    if (p.page.offset) assert.equal(t.raw.arguments.snapshot, p.page.snapshot);
  }
  const folder = join(e.root, 'playtests', e.owner, job.id);
  const inspected = await pages(e.pages.map((p: any) => p.page), job, folder);
  assert.deepEqual(e.latePage, e.pages[0].page);
  const raw = r.tool('raw-first').result;
  assert.equal(raw.text, (await read(join(folder, 'trace.json'))).toString().slice(raw.offset, raw.offset + 4000));
  cases.push({ runtime, evidence: resolve(path), evidenceSha256: sha(await read(path)),
    requests: bodies.length, traceEvents: r.events.length, archives: r.tools.length, ...inspected });
}

const original = JSON.parse((await read(values.original)).toString());
assert.equal(original.protocol, 'read-only-original-action-pages-v1');
assert.equal(original.realProviderCalls, 0); assert.equal(original.evaluatedCaseWrites, 0);
for (const file of original.files) assert.equal(sha(await read(file.path)), file.sha256);
const r = await records(join(original.original, 'agent/local.sqlite'));
const job = r.get('playtest', original.source.playtestId); assert.equal(job.inputActions, 4);
await snapshot(r.get('game-preview', job.previewId), job.sourceSha256);
const originalInspection = await pages(original.pages, job,
  join(original.original, 'agent/playtests', job.ownerId, job.id));
assert.equal(originalInspection.decisions, 10);
assert.equal(r.tools.filter(t => t.name === 'read_playtest_log').length, 0);
const prior = await read('docs/draw-consumer-source-audit-20261115.json');
assert.equal(sha(prior), 'b91d1ecb0dbbc1a662c7d235f7fb01c1e00105f64cf73ca512dfb8031261d5ff');
for (const file of JSON.parse(prior.toString()).unchangedFiles.filter((f: any) =>
  f.path.includes('lightmao-reference-task80-full-game-20261113') ||
  /\/packages\/shared\/(?:model-budget|agent-model-routing)\.ts$/u.test(f.path)))
  assert.equal(sha(await read(file.path)), file.sha256);
assert.equal(sha(await read('examples/游戏录屏.mp4')),
  '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
const output = JSON.stringify({
  protocol: 'independent-playtest-action-pages-audit-v1', verified: true, cases,
  original: { evidence: resolve(values.original), playtestId: job.id, ...originalInspection },
  traceEvents: r.events.length + cases.reduce((s, c) => s + c.traceEvents, 0),
  archives: r.tools.length + cases.reduce((s, c) => s + c.archives, 0),
  unchangedFiles: [...preserved].map(([path, sha256]) => ({ path, sha256 })),
  realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  limitations: ['Authored SSE verifies transport and native fixture execution, not real-model autonomy.',
    'Game states are untrusted; saved captures are not atomic with input.',
    'All original reference stages, pixels, continuous motion, complete audio and synchronization remain unverified.'],
}, null, 2) + '\n';
await writeFile(resolve(values.output), output, { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(output),
  unchangedFiles: preserved.size, cases, originalInspection, fullGoalComplete: false }));
