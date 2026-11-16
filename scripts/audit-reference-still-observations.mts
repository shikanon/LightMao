import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';

// Independent byte/SQLite/HTTP/trace audit: no production schemas, selectors,
// context projections, Store, or test verdict supplies expected records.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' },
} });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v)), preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path); const s = await lstat(path); assert(s.isFile() && !s.isSymbolicLink());
  const b = await readFile(path), h = sha(b);
  if (preserved.has(path)) assert.equal(h, preserved.get(path)); else preserved.set(path, h);
  return b;
}
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const r = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","run","reference-media","reference-window-observation-intent","perception-job","perception-input","perception-output","perception-request","perception-response","asset","generation","playtest","reference-frame-export-intent","reference-derived-asset-grant")',
    'print(json.dumps([{"kind":k,"id":i,"value":json.loads(d)} for k,i,d in c.execute("select kind,id,data from records where owner=? and kind in ("+",".join("?" for _ in k)+") order by rowid",[sys.argv[2],*k])],ensure_ascii=False))',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr); const rows: any[] = JSON.parse(r.stdout);
  const list = (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1); return found[0].value;
  };
  const events = list('trace-event'), tools = list('tool-detail');
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(event.payloadSha256, p.sha256); return JSON.parse(p.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event; assert.equal(digest(body), hash);
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      previous = hash; authenticated++; if (event.payloadRef) payload(event);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(authenticated, events.length);
  for (const detail of tools) {
    const p = get('tool-payload', detail.id); assert.equal(sha(p.text), detail.sha256);
    assert.equal(p.text.length, detail.payloadChars);
    assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === detail.id).length, 1);
  }
  const tool = (id: string) => {
    const found = tools.filter(t => t.toolCallId === id); assert.equal(found.length, 1);
    return { detail: found[0], raw: JSON.parse(get('tool-payload', found[0].id).text) };
  };
  return { get, list, events, tools, tool, payload };
}
type Db = Awaited<ReturnType<typeof records>>;
const text = (r: any) => r.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
async function windows(db: Db, cloud: Db, root: string, owner: string, ref: any, backend: string) {
  const folder = join(root, 'agent/reference-media', sha(owner), ref.id), b = await read(join(folder, 'original'));
  assert.equal(sha(b), ref.sha256); assert.equal(b.length, ref.bytes);
  const found = new Map<string, any>(), frames: any[] = [];
  for (const i of db.list('reference-window-observation-intent').filter(i => i.purpose === 'vision')) {
    assert.equal(i.ownerId, owner); assert.equal(i.projectId, ref.projectId); assert.equal(i.referenceId, ref.id);
    assert.equal(i.sourceVersion, ref.sha256); assert.equal(i.sample.sourceSha256, ref.sha256);
    assert.equal(i.id, digest([owner, backend, ref.projectId, i.sessionId, ref.id, ref.sha256, i.sample.window]));
    assert.equal(i.requestId, 'reference-window:' + i.id);
    assert.equal(i.sample.width, ref.width); assert.equal(i.sample.height, ref.height);
    const manifest = JSON.parse((await read(join(folder, 'motion-windows', i.id, 'video-sample.json'))).toString());
    assert.deepEqual(manifest, i.sample);
    const job = cloud.get('perception-job', i.jobId);
    for (const key of ['projectId', 'sessionId', 'runId', 'requestId', 'purpose', 'sourceVersion']) assert.equal(job[key], i[key]);
    assert.equal(job.referenceVersion, undefined); assert.equal(job.status, 'completed');
    assert.equal(job.inputManifest.length, i.sample.frames.length);
    const input = cloud.get('perception-input', job.id).input;
    assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
    for (const [n, saved] of i.sample.frames.entries()) {
      const bytes = await read(join(folder, 'motion-windows', i.id, 'frame-' + n + '.jpg'));
      assert.equal(sha(bytes), saved.sha256); assert.equal(bytes.length, saved.bytes);
      assert.equal(bytes.subarray(0, 2).toString('hex'), 'ffd8');
      assert.deepEqual(job.inputManifest[n], {
        kind: 'image', id: 'reference-motion-' + n, seconds: saved.seconds, sha256: saved.sha256, bytes: saved.bytes,
      });
      assert.equal(input.frames[n].id, 'reference-motion-' + n); assert.equal(input.frames[n].seconds, saved.seconds);
      assert.deepEqual(Buffer.from(input.frames[n].data, 'base64'), bytes);
      frames.push({ frameSelection: { referenceId: ref.id, windowIntentId: i.id, frameId: 'frame-' + n },
        sourceSha256: i.sourceVersion, sampleSha256: digest(i.sample), decoderSha256: i.sample.decoderSha256,
        sourceDimensions: { width: i.sample.width, height: i.sample.height },
        window: { startSeconds: i.sample.window.startSeconds, durationSeconds: i.sample.window.durationSeconds,
          crop: i.sample.window.crop || null },
        requestedSeconds: saved.requestedSeconds, seconds: saved.seconds, sha256: saved.sha256, bytes: saved.bytes,
        observationRead: { tool: 'list_references', parameters: { view: 'still_observations', referenceId: ref.id,
          stillObservation: { jobId: job.id } } } });
    }
    const output = cloud.get('perception-output', job.id); assert.equal(sha(output.text), job.outputSha256);
    const raw = JSON.parse(output.text), notes: string[] = [];
    assert.equal(raw.summary, job.result.summary); assert.deepEqual(raw.unknowns, job.result.unknowns);
    const canonical = raw.observations.map((r: any, n: number) => {
      const o = { ...r };
      for (const field of ['startSeconds', 'endSeconds']) if (o[field + '_legacy'] !== undefined) {
        assert.equal(o[field + '_legacy'], o[field]); delete o[field + '_legacy'];
        notes.push(`observations[${n}].${field}_legacy: exact duplicate of ${field}`);
      }
      return { evidenceId: o.evidenceId, text: o.text, confidence: o.confidence,
        ...(o.startSeconds !== undefined ? { startSeconds: o.startSeconds } : {}),
        ...(o.endSeconds !== undefined ? { endSeconds: o.endSeconds } : {}),
        ...(o.timeBasis !== undefined ? { timeBasis: o.timeBasis } : {}),
        ...(o.transcript !== undefined ? { transcript: o.transcript } : {}) };
    });
    assert.deepEqual(canonical, job.result.observations); assert.deepEqual(notes, job.normalizationNotes ?? []);
    for (const kind of ['perception-request', 'perception-response']) {
      const archive = cloud.get(kind, job.id), { sha256, ...body } = archive; assert.equal(digest(body), sha256);
    }
    const request = cloud.get('perception-request', job.id), response = cloud.get('perception-response', job.id);
    assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.rawOutput.sha256, job.outputSha256);
    const rows = [...canonical.map((observation: any, observationIndex: number) => {
      const n = job.inputManifest.findIndex((f: any) => f.id === observation.evidenceId);
      return { kind: 'observation', observationIndex, observation, sha256: digest(observation),
        ...(n >= 0 ? { frame: { frameSelection: { referenceId: ref.id, windowIntentId: i.id, frameId: 'frame-' + n },
          seconds: i.sample.frames[n].seconds, sha256: i.sample.frames[n].sha256, bytes: i.sample.frames[n].bytes } } : {}) };
    }), ...job.result.unknowns.map((text: string, unknownIndex: number) => ({ kind: 'unknown', unknownIndex, text })),
    ...notes.map((text: string, noteIndex: number) => ({ kind: 'normalization', noteIndex, text }))];
    const identity = { referenceId: ref.id, sourceSha256: ref.sha256, intentId: i.id,
      sampleSha256: digest(i.sample), jobId: job.id, jobStatus: job.status,
      inputSha256: job.inputSha256, outputSha256: job.outputSha256 };
    found.set(job.id, { intent: i, job, rows, identity, inventorySha256: digest({ identity, rows }) });
  }
  frames.sort((a, b) => a.seconds - b.seconds || a.frameSelection.windowIntentId.localeCompare(b.frameSelection.windowIntentId) ||
    a.frameSelection.frameId.localeCompare(b.frameSelection.frameId));
  return { found, frames, inventorySha256: digest({ referenceId: ref.id, sourceSha256: ref.sha256, frames }) };
}
function checkPage(p: any, ref: any, inventory: Awaited<ReturnType<typeof windows>>) {
  assert.equal(p.referenceId, ref.id); assert.equal(p.sourceSha256, ref.sha256); assert.equal(p.acceptance, false);
  let expected: any[], actual: any[];
  if (p.protocol === 'lightmao-reference-still-frame-page-v1') {
    expected = inventory.frames; actual = p.frames; assert.equal(p.inventorySha256, inventory.inventorySha256);
  } else {
    assert.equal(p.protocol, 'lightmao-reference-still-observation-page-v1');
    const w = inventory.found.get(p.jobId); assert(w);
    for (const [key, value] of Object.entries(w.identity)) assert.equal(p[key], value);
    assert.equal(p.inventorySha256, w.inventorySha256); expected = w.rows; actual = p.rows;
    assert.equal(p.observationCount, w.job.result.observations.length);
    assert.equal(p.unknownCount, w.job.result.unknowns.length);
    assert.equal(p.normalizationNoteCount, (w.job.normalizationNotes ?? []).length);
  }
  assert.equal(p.total, expected.length);
  assert.deepEqual(actual, expected.slice(p.offset, p.offset + actual.length).map((r, n) => ({ ...r, index: p.offset + n })));
  assert.equal(p.nextOffset, p.offset + actual.length < p.total ? p.offset + actual.length : null);
}
const cases: any[] = [];
for (const p of [import.meta.filename, join(import.meta.dirname, 'read-original-still-observations.mts'),
  join(import.meta.dirname, '../tests/reference-still-observation-page.test.ts')]) await read(p);
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString()); assert.equal(e.protocol, 'native-saved-reference-still-observation-v1');
  assert.equal(e.runtime, runtime); assert(e.passed && e.fixtureAuthored); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.grantsAcceptance, false);
  assert.equal(e.fullGoalComplete, false); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const f of e.sourceAtEnd) assert.equal(sha(await read(f.path)), f.sha256);
  assert.notEqual(e.sessions[0], e.sessions[1]); assert.deepEqual(e.savedBefore, e.savedAfter);
  assert.deepEqual(e.assetsBefore, e.assetsAfter); assert.deepEqual(e.readPhaseExecutions, []);
  assert.equal(e.readPhaseExecutorMethod, 'spawn'); assert.notEqual(e.currentDecoderSha256, e.savedDecoderSha256);
  assert.equal(e.decoderMode, runtime === 'source' ? 'missing' : 'changed');
  for (const f of e.savedAfter.files) { const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes); }
  const db = await records(join(e.root, 'agent/local.sqlite'), e.owner), cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  for (const run of e.runs) assert.deepEqual(run, db.get('run', run.id));
  assert.equal(cloud.list('perception-job').length, 2); assert.equal(cloud.list('generation').length, 0);
  assert.equal(db.list('playtest').length, 0); assert.equal(db.list('reference-frame-export-intent').length, 0);
  assert.equal(e.effects.filter((r: any) => r.method === 'POST' && r.url === '/api/perception').length, 2);
  assert(e.effects.slice(e.restartEffectOffset).every((r: any) => r.method === 'GET'));
  assert.equal(e.wires.length, e.gatewayWires.length);
  const origins = new Set(db.events.filter(event => event.kind === 'model.http_request')
    .map(event => db.payload(event).endpoint.origin));
  assert.equal(origins.size, 1);
  const backend = [...origins][0] as string;
  const inventory = await windows(db, cloud, e.root, e.owner, e.reference, backend);
  assert.equal(inventory.found.size, 2);
  for (const w of inventory.found.values()) {
    const request = cloud.get('perception-request', w.job.id);
    const sent = e.perceptions.filter((p: any) => p.sha256 === request.requestBodySha256); assert.equal(sent.length, 1);
    const wire = sent[0]; assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    assert.equal(Buffer.byteLength(wire.body), request.requestBodyBytes);
    const parts = JSON.parse(wire.body).messages.at(-1).content;
    const images = parts.filter((p: any) => p.type === 'image_url');
    assert.equal(images.length, w.intent.sample.frames.length);
    for (const [i, image] of images.entries())
      assert.equal(sha(Buffer.from(image.image_url.url.split(',')[1], 'base64')), w.intent.sample.frames[i].sha256);
    const rawOutput = JSON.parse(wire.reply).choices[0].message.content;
    assert.equal(sha(rawOutput), w.job.outputSha256); assert.equal(rawOutput, cloud.get('perception-output', w.job.id).text);
  }
  for (const [n, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    const sent = JSON.parse(wire.body), gateway = e.gatewayWires[n]; assert.equal(sha(gateway.body), gateway.sha256);
    const forwarded = JSON.parse(gateway.body);
    assert.deepEqual(sent.messages, forwarded.messages); assert.deepEqual(sent.tools, forwarded.tools);
    assert.equal(db.events.filter(event => event.kind === 'model.http_request' &&
      db.payload(event).requestBody.sha256 === gateway.sha256).length, 1);
    if (wire.phase === 'discover-load') for (const w of inventory.found.values()) {
      assert(!JSON.stringify(sent.messages).includes(w.job.id)); assert(!JSON.stringify(sent.messages).includes(w.intent.id));
    }
    const calls = JSON.parse(wire.reply.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls ?? [];
    for (const call of calls) {
      const tool = db.tool(call.id); assert.equal(tool.detail.name, call.function.name);
      assert.deepEqual(tool.raw.arguments, JSON.parse(call.function.arguments)); assert.equal(tool.raw.isError, false);
      assert(sent.tools.some((t: any) => t.function.name === call.function.name));
    }
  }
  const shown = new Map<string, any[]>(), shownFrames: any[] = [];
  for (const v of e.visible) {
    const raw = JSON.parse(text(db.tool(v.toolCallId).raw.result)); checkPage(raw, e.reference, inventory);
    const rows = v.page.frames ?? v.page.rows, original = raw.frames ?? raw.rows;
    assert.deepEqual(rows, original.slice(0, rows.length));
    assert.equal(v.page.contextOmittedRows, original.length - rows.length);
    assert.equal(v.page.nextOffset, v.page.offset + rows.length < v.page.total ? v.page.offset + rows.length : null);
    assert.equal(v.page.inventorySha256, raw.inventorySha256); assert(JSON.stringify(v.page).length <= 1580);
    const sent = JSON.parse(e.wires.find((w: any) => w.sha256 === v.sourceWireSha256).body);
    assert(sent.messages.find((m: any) => m.tool_call_id === v.toolCallId).content.includes(JSON.stringify(v.page)));
    if (v.page.frames) { assert.equal(v.page.offset, shownFrames.length); shownFrames.push(...rows); }
    else { const all = shown.get(raw.jobId) ?? []; assert.equal(v.page.offset, all.length); all.push(...rows); shown.set(raw.jobId, all); }
  }
  assert.deepEqual(shownFrames, inventory.frames.map((r, index) => ({ ...r, index })));
  for (const recovered of e.recovered) {
    const rawArchive = db.get('tool-payload', recovered.archiveRef), original = JSON.parse(rawArchive.text);
    const exact = text(original.result); assert.equal(sha(exact), recovered.textSha256);
    const pages = e.archives.filter((a: any) => a.metadata.ref === recovered.archiveRef);
    let joined = '';
    for (const a of pages) {
      const source = text(db.tool(a.toolCallId).raw.result), metadata = /\n(\{\n[\s\S]*?\n\})\n/u.exec('\n' + source); assert(metadata);
      const p = JSON.parse(metadata[1]); assert.deepEqual(p, a.metadata); assert.equal(p.offset, joined.length);
      const part = ('\n' + source).slice(metadata.index + metadata[0].length); joined += part;
      assert.equal(p.nextOffset, joined.length < p.totalChars ? joined.length : null); assert.equal(p.textSha256, sha(exact));
      const sent = JSON.parse(e.wires.find((w: any) => w.sha256 === a.sourceWireSha256).body);
      assert(sent.messages.find((m: any) => m.tool_call_id === a.toolCallId).content.includes(source));
    }
    assert.equal(joined, exact); const p = JSON.parse(joined); assert.deepEqual(p, recovered.page);
    checkPage(p, e.reference, inventory); assert.equal(p.offset, (shown.get(p.jobId) ?? []).length);
    shown.set(p.jobId, [...(shown.get(p.jobId) ?? []), ...p.rows]);
  }
  for (const [id, w] of inventory.found) assert.deepEqual(shown.get(id), w.rows.map((r: any, index: number) => ({ ...r, index })));
  assert.equal(e.recovered.length, 1); assert.equal(e.archives.length, 4);
  cases.push({ runtime, evidence: resolve(path), requests: e.wires.length, pages: e.visible.length, archivePages: e.archives.length,
    authenticatedEvents: db.events.length, archives: db.tools.length, windows: 2, frames: 6,
    observations: 6, unknowns: 4, normalizationNotes: 6, oversizedObservationChars: 1400 });
}
const original = JSON.parse((await read(values.original)).toString());
assert.equal(original.protocol, 'read-only-original-still-observation-v1');
assert.equal(original.historicalReceiptTransport, 'immutable-sqlite-adapter-no-live-http');
assert.equal(original.realProviderCalls, 0); assert.equal(original.evaluatedCaseWrites, 0);
for (const f of original.files) { const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes); }
const local = await records(join(original.original, 'agent/local.sqlite'), original.owner);
const cloud = await records(join(original.original, 'api/server.sqlite'), original.owner);
const receipt = JSON.parse((await read(join(original.original, 'receipt.json'))).toString());
const ref = local.get('reference-media', original.referenceId);
const inventory = await windows(local, cloud, original.original, original.owner, ref, receipt.backendUrl);
assert.equal(inventory.found.size, 4); assert.equal(inventory.frames.length, 20);
for (const v of original.visible) {
  checkPage(v.raw, ref, inventory); assert.deepEqual(v.compact.frames ?? v.compact.rows,
    (v.raw.frames ?? v.raw.rows).slice(0, (v.compact.frames ?? v.compact.rows).length));
  assert.equal(v.compact.nextOffset, v.compact.offset + (v.compact.frames ?? v.compact.rows).length < v.compact.total
    ? v.compact.offset + (v.compact.frames ?? v.compact.rows).length : null);
}
assert.deepEqual(original.frames, inventory.frames.map((r, index) => ({ ...r, index })));
for (const [id, w] of inventory.found) {
  const rows = original.visible.filter((v: any) => v.compact.jobId === id).flatMap((v: any) => v.compact.rows);
  assert.deepEqual(rows, w.rows.map((r: any, index: number) => ({ ...r, index })));
}
for (const get of original.gets) assert.equal(get.jobSha256, digest(cloud.get('perception-job', get.url.split('/').at(-1))));
for (const [path, h] of preserved) assert.equal(sha(await readFile(path)), h);
const output = { protocol: 'independent-reference-still-observation-audit-v1', cases,
  original: { evidence: resolve(values.original), windows: 4, frames: 20, observations: 28, unknowns: 22,
    pages: original.visible.length, gets: original.gets.length,
    historicalReceiptTransport: original.historicalReceiptTransport, authenticatedEvents: local.events.length, archives: local.tools.length },
  preservedFiles: Array.from(preserved, ([path, sha256]) => ({ path, sha256 })), finalByteRecheck: 'passed',
  importsProductionHelpers: false, fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, fullGoalComplete: false };
await writeFile(values.output, JSON.stringify(output, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases, original: output.original, files: preserved.size,
  sha256: sha(await readFile(values.output)) }));
