import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readdir, lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// Independent immutable SQLite, HTTP, archive and MP4 reads. No production
// selectors, schemas, context projections, Store or test assertions imported.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' },
  decoder: { type: 'boolean', default: false },
} });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path); const s = await lstat(path); assert(s.isFile() && !s.isSymbolicLink());
  const bytes = await readFile(path), hash = sha(bytes);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path)); else preserved.set(path, hash);
  return bytes;
}
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","run","reference-media","video-observation-intent","perception-job","perception-input","perception-output","perception-request","perception-response","asset","generation","reference-frame-export-intent")',
    'print(json.dumps([{"kind":k,"id":i,"value":json.loads(d)} for k,i,d in c.execute("select kind,id,data from records where owner=? and kind in ("+",".join("?" for _ in k)+") order by rowid",[sys.argv[2],*k])],ensure_ascii=False))',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr); const rows: any[] = JSON.parse(response.stdout);
  const list = (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    assert.equal(found[0].value.id, id); return found[0].value;
  };
  const events = list('trace-event'), tools = list('tool-detail');
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256); return JSON.parse(p.text);
  };
  let authenticated = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event; assert.equal(digest(body), hash);
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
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
    const matches = tools.filter(t => t.toolCallId === id); assert.equal(matches.length, 1);
    return { detail: matches[0], raw: JSON.parse(get('tool-payload', matches[0].id).text) };
  };
  return { get, list, events, tools, payload, tool };
}
function mp4Times(b: Buffer) {
  type Box = { tag: string; start: number; end: number };
  const boxes = (start: number, end: number): Box[] => {
    const result: Box[] = [];
    for (let at = start; at < end;) {
      assert(at + 8 <= end); let n = b.readUInt32BE(at), header = 8;
      if (n === 1) { n = Number(b.readBigUInt64BE(at + 8)); header = 16; }
      if (!n) n = end - at; assert(Number.isSafeInteger(n) && n >= header && at + n <= end);
      result.push({ tag: b.toString('ascii', at + 4, at + 8), start: at + header, end: at + n }); at += n;
    }
    return result;
  };
  const one = (list: Box[], tag: string) => {
    const found = list.filter(x => x.tag === tag); assert.equal(found.length, 1); return found[0];
  };
  const children = (x: Box) => boxes(x.start, x.end), top = boxes(0, b.length);
  const track = children(one(children(one(top, 'moov')), 'trak')); assert(!track.some(x => x.tag === 'edts'));
  const media = children(one(track, 'mdia')), mdhd = one(media, 'mdhd'), version = b[mdhd.start];
  assert([0, 1].includes(version)); const scale = b.readUInt32BE(mdhd.start + (version ? 20 : 12));
  const duration = version ? Number(b.readBigUInt64BE(mdhd.start + 24)) : b.readUInt32BE(mdhd.start + 16);
  const table = children(one(children(one(media, 'minf')), 'stbl')); assert(!table.some(x => x.tag === 'ctts'));
  const stts = one(table, 'stts'), stsz = one(table, 'stsz'), count = b.readUInt32BE(stsz.start + 8);
  const groups = b.readUInt32BE(stts.start + 4); assert(groups > 0 && groups <= count && count <= 1800);
  const pts: number[] = []; let ticks = 0;
  for (let i = 0; i < groups; i++) {
    assert(stts.start + 16 + i * 8 <= stts.end);
    const samples = b.readUInt32BE(stts.start + 8 + i * 8), delta = b.readUInt32BE(stts.start + 12 + i * 8);
    assert(samples > 0 && delta > 0 && pts.length + samples <= count);
    for (let j = 0; j < samples; j++) { pts.push(ticks / scale); ticks += delta; }
  }
  assert.equal(pts.length, count); assert.equal(ticks, duration); return { pts, duration: duration / scale };
}
type Db = Awaited<ReturnType<typeof records>>;
async function windows(db: Db, cloud: Db, root: string, owner: string, reference: any) {
  const original = await read(join(root, 'agent/reference-media', sha(owner), reference.id, 'original'));
  assert.equal(sha(original), reference.sha256); assert.equal(original.length, reference.bytes);
  const folder = join(root, 'agent/video-observations', owner), saved = new Map<string, any>();
  for (const name of (await readdir(folder)).filter(n => /^[a-f0-9]{64}\.json$/u.test(n))) {
    const sample = JSON.parse((await read(join(folder, name))).toString()), { manifestSha256, ...body } = sample;
    assert.equal(digest(body), manifestSha256); assert.equal(sample.sourceSha256, reference.sha256);
    assert(/^[a-f0-9]{64}$/u.test(sample.decoderSha256));
    assert.equal(sample.id, digest({ version: 'continuous-video-window-v2',
      sourceSha256: reference.sha256, decoderSha256: sample.decoderSha256, window: sample.window }));
    assert.equal(name, sample.id + '.json');
    const bytes = await read(join(folder, sample.id + '.mp4')), measured = mp4Times(bytes);
    assert.equal(sha(bytes), sample.mp4.sha256); assert.equal(bytes.length, sample.mp4.bytes);
    assert.deepEqual(measured.pts, sample.mp4.frameSeconds); assert.equal(measured.duration, sample.mp4.durationSeconds);
    assert.equal(sample.sourceFrameSeconds.length, measured.pts.length);
    for (const [index, t] of sample.sourceFrameSeconds.entries())
      assert(Math.abs(t - sample.offsetSeconds - measured.pts[index]) < .00002);
    saved.set(manifestSha256, sample);
  }
  const found = new Map<string, { row: any; intent: any; job: any; sample: any }>();
  for (const intent of db.list('video-observation-intent')) {
    assert.equal(intent.ownerId, owner); assert.equal(intent.projectId, reference.projectId);
    assert.equal(intent.referenceId, reference.id); assert.equal(intent.mode, 'reference');
    assert.equal(intent.sourceVersion, reference.sha256); assert.equal(intent.originalSha256, reference.sha256);
    assert.equal(intent.requestId, 'video-observation:' + intent.id);
    const job = cloud.get('perception-job', intent.jobId), sample = saved.get(intent.windowManifestSha256); assert(sample);
    for (const key of ['projectId', 'sessionId', 'runId', 'requestId', 'sourceVersion', 'referenceVersion', 'inputSha256'])
      assert.equal(job[key], intent[key]);
    assert.deepEqual(job.inputManifest, intent.expectedManifest); assert.equal(job.status, 'completed');
    const input = cloud.get('perception-input', job.id).input;
    assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
    const output = cloud.get('perception-output', job.id); assert.equal(sha(output.text), job.outputSha256);
    const raw = JSON.parse(output.text);
    assert.equal(raw.summary, job.result.summary); assert.deepEqual(raw.unknowns, job.result.unknowns);
    assert.equal(raw.observations.length, job.result.observations.length);
    const notes: string[] = [];
    for (const [index, observation] of raw.observations.entries()) {
      const clip = job.inputManifest.find((c: any) => c.id === observation.evidenceId); assert(clip);
      const canonical = { ...observation };
      if (observation.timeBasis === 'clip-relative') {
        canonical.timeBasis = 'source-absolute';
        for (const key of ['startSeconds', 'endSeconds'])
          if (canonical[key] !== undefined) canonical[key] += clip.seconds;
        notes.push(`observations[${index}].timeBasis: explicit clip-relative + video offset ${clip.seconds} to source-absolute`);
      }
      assert.deepEqual(canonical, job.result.observations[index]);
    }
    assert.deepEqual(notes, job.normalizationNotes ?? []);
    const response = cloud.get('perception-response', job.id), request = cloud.get('perception-request', job.id);
    for (const archive of [response, request]) {
      const { sha256, ...body } = archive; assert.equal(digest(body), sha256);
    }
    assert.equal(response.requestArchiveSha256, request.sha256);
    assert.equal(response.rawOutput.sha256, job.outputSha256); assert.equal(response.transportOutcome, 'received');
    const clip = intent.expectedManifest[0]; assert.equal(sample.mp4.sha256, clip.sha256);
    assert.equal(sample.mp4.bytes, clip.bytes); assert.equal(sample.offsetSeconds, clip.seconds);
    assert.equal(sample.mp4.durationSeconds, clip.durationSeconds);
    assert.equal(digest(sample.mp4.frameSeconds), clip.video.timelineSha256);
    const video = input.videos[0]; assert.equal(sha(Buffer.from(video.data, 'base64')), clip.sha256);
    const row = { intentId: intent.id, jobId: intent.jobId, inputSha256: intent.inputSha256, window: intent.window,
      windowManifestSha256: intent.windowManifestSha256, decoderSha256: sample.decoderSha256,
      clip: { sha256: clip.sha256, bytes: clip.bytes, offsetSeconds: clip.seconds, durationSeconds: clip.durationSeconds,
        frameCount: clip.video.frameCount, timelineSha256: clip.video.timelineSha256,
        firstSourceSeconds: sample.sourceFrameSeconds[0], lastSourceSeconds: sample.sourceFrameSeconds.at(-1) },
      read: { tool: 'list_references', parameters: { view: 'video_observations', referenceId: reference.id,
        videoObservation: { jobId: intent.jobId } } } };
    found.set(intent.jobId, { row, intent, job, sample });
  }
  return found;
}
const windowRows = (found: Awaited<ReturnType<typeof windows>>) => [...found.values()].map(w => w.row)
  .sort((a, b) => a.clip.offsetSeconds - b.clip.offsetSeconds || a.intentId.localeCompare(b.intentId));
function observationRows(job: any) {
  return [...job.result.observations.map((observation: any, observationIndex: number) => ({
    kind: 'observation', observationIndex, observation, sha256: digest(observation),
  })), ...job.result.unknowns.map((text: string, unknownIndex: number) => ({ kind: 'unknown', unknownIndex, text })),
  ...(job.normalizationNotes ?? []).map((text: string, noteIndex: number) => ({ kind: 'normalization', noteIndex, text }))];
}
function checkPage(p: any, full: any[], expectedInventory?: string) {
  assert.equal(p.acceptance, false); assert(p.rows.length > 0); assert.equal(p.total, full.length);
  assert.deepEqual(p.rows, full.slice(p.offset, p.offset + p.rows.length).map((r, i) => ({ ...r, index: p.offset + i })));
  assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
  if (expectedInventory) assert.equal(p.inventorySha256, expectedInventory);
}
function checkDiscovery(p: any, ref: any, found: Awaited<ReturnType<typeof windows>>) {
  assert.equal(p.sourceSha256, ref.sha256);
  if (p.protocol === 'lightmao-reference-video-window-page-v1') {
    assert.equal(p.referenceId, ref.id);
    const rows = windowRows(found);
    checkPage(p, rows, digest({ identity: { referenceId: ref.id, sourceSha256: ref.sha256 }, rows }));
  } else if (p.protocol === 'lightmao-reference-video-observation-page-v1') {
    assert.equal(p.referenceId, ref.id);
    const w = found.get(p.jobId)!; assert(w); const j = w.job, rows = observationRows(j);
    const identity = { referenceId: ref.id, sourceSha256: ref.sha256, intentId: w.intent.id,
      jobId: j.id, jobStatus: j.status, inputSha256: j.inputSha256, outputSha256: j.outputSha256 };
    checkPage(p, rows, digest({ identity, rows }));
    assert.equal(p.observationCount, j.result.observations.length); assert.equal(p.unknownCount, j.result.unknowns.length);
  } else {
    assert.equal(p.version, 'video-observation-times-v1'); assert.equal(p.status, 'mapped');
    const w = found.get(p.jobId)!; assert(w); const observation = w.job.result.observations[p.observationIndex];
    assert.equal(p.observationSha256, digest(observation)); assert.equal(p.sourceSha256, ref.sha256);
    const source = w.sample.sourceFrameSeconds, delivered = w.sample.mp4.frameSeconds;
    const selected = source.map((t: number, i: number) => ({ t, i })).filter(({ t }: any) =>
      t >= observation.startSeconds && t < observation.endSeconds);
    assert.equal(p.total, selected.length);
    assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
    for (const [i, row] of p.rows.entries()) {
      const actual = selected[p.offset + i]; assert.equal(row.index, p.offset + i);
      assert.equal(row.sourceSeconds, actual.t); assert.equal(row.deliveredFrameIndex, actual.i);
      assert.equal(row.deliveredSeconds, delivered[actual.i]);
    }
  }
}
const cases: any[] = [];
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'native-saved-reference-video-discovery-v1'); assert.equal(e.runtime, runtime);
  assert(e.passed); assert.deepEqual(e.errors, []); assert(e.fixtureAuthored);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const file of e.sourceAtEnd) assert.equal(sha(await read(file.path)), file.sha256);
  assert.notEqual(e.sessions[0], e.sessions[1]); assert.deepEqual(e.savedBefore, e.savedAfter);
  assert.equal(e.runs.length, 3); assert.equal(e.runs[1].sessionId, e.runs[2].sessionId);
  assert.equal(e.runs[1].status, 'failed'); assert.match(e.runs[1].error, /单次运行 12 轮上限/);
  assert.equal(e.runs[2].status, 'completed');
  assert.deepEqual(e.assetsBefore, e.assetsAfter);
  const db = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  for (const run of e.runs) assert.deepEqual(run, db.get('run', run.id));
  assert.equal(cloud.list('perception-job').length, 2); assert.equal(cloud.list('generation').length, 0);
  assert.equal(db.list('reference-frame-export-intent').length, 0);
  assert.equal(e.effects.filter((r: any) => r.method === 'POST' && r.url === '/api/perception').length, 2);
  assert(e.effects.slice(e.restartEffectOffset).every((r: any) => r.method === 'GET'));
  const found = await windows(db, cloud, e.root, e.owner, e.reference); assert.equal(found.size, 2);
  if (values.decoder) {
    assert.equal(e.decoderMode, runtime === 'source' ? 'missing' : 'changed');
    assert(/^[a-f0-9]{64}$/u.test(e.savedDecoderSha256)); assert.deepEqual(e.readPhaseExecutions, []);
    assert.equal(e.readPhaseExecutorMethod, 'spawn');
    for (const w of found.values()) assert.equal(w.sample.decoderSha256, e.savedDecoderSha256);
    assert.notEqual(e.currentDecoderSha256, e.savedDecoderSha256);
    if (runtime === 'source') assert.equal(e.currentDecoderSha256, undefined);
    else assert.equal(e.currentDecoderSha256, 'a'.repeat(64));
  }
  assert.equal(e.wires.length, e.gatewayWires.length);
  for (const [i, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    const gateway = e.gatewayWires[i]; assert.equal(sha(gateway.body), gateway.sha256);
    const body = JSON.parse(wire.body), forwarded = JSON.parse(gateway.body);
    assert.deepEqual(body.messages, forwarded.messages); assert.deepEqual(body.tools, forwarded.tools);
    assert.equal(db.events.filter(event => event.kind === 'model.http_request' &&
      db.payload(event).requestBody.sha256 === gateway.sha256).length, 1);
    if (wire.phase === 'discover-load') {
      const context = JSON.stringify(body.messages);
      for (const w of found.values()) { assert(!context.includes(w.intent.id)); assert(!context.includes(w.job.id)); }
    }
    const calls = JSON.parse(wire.reply.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls ?? [];
    for (const call of calls) {
      const archive = db.tool(call.id); assert.equal(archive.detail.name, call.function.name);
      assert.deepEqual(archive.raw.arguments, JSON.parse(call.function.arguments)); assert.equal(archive.raw.isError, false);
    }
  }
  for (const v of e.visible) {
    const wire = e.wires.find((w: any) => w.sha256 === v.sourceWireSha256); assert(wire);
    const message = JSON.parse(wire.body).messages.find((m: any) => m.tool_call_id === v.toolCallId); assert(message);
    assert(message.content.includes(JSON.stringify(v.page)));
    const archived = JSON.parse(db.tool(v.toolCallId).raw.result.content.find((p: any) => p.type === 'text').text);
    checkDiscovery(v.page, e.reference, found);
    assert.deepEqual(v.page.rows, archived.rows.slice(0, v.page.rows.length));
    assert.equal(v.page.contextOmittedRows, archived.rows.length - v.page.rows.length);
  }
  const rows = e.visible.flatMap((v: any) => v.page.rows);
  assert.equal(rows.filter((r: any) => r.kind === 'observation').length, 6);
  assert.equal(rows.filter((r: any) => r.kind === 'unknown').length, 2);
  assert.equal(rows.filter((r: any) => r.kind === 'normalization').length, 6);
  const indexRows = e.visible.filter((v: any) => v.page.protocol === 'lightmao-reference-video-window-page-v1')
    .flatMap((v: any) => v.page.rows);
  assert.deepEqual(indexRows.map((r: any) => r.index), [0, 1]);
  for (const w of found.values()) {
    const readRows = e.visible.filter((v: any) => v.page.protocol === 'lightmao-reference-video-observation-page-v1' &&
      v.page.jobId === w.job.id).flatMap((v: any) => v.page.rows);
    const full = observationRows(w.job);
    assert.deepEqual(readRows, full.map((r, index) => ({ ...r, index })));
  }
  const pts = e.visible.filter((v: any) => v.page.version === 'video-observation-times-v1');
  assert.equal(pts.flatMap((v: any) => v.page.rows).length, 3);
  assert.deepEqual(pts.flatMap((v: any) => v.page.rows).map((r: any) => r.index), [0, 1, 2]);
  assert.equal(pts.at(-1).page.nextOffset, null);
  cases.push({ runtime, evidence: resolve(path), requests: e.wires.length, pages: e.visible.length,
    authenticatedEvents: db.events.length, archives: db.tools.length, windows: 2, observations: 6, unknowns: 2,
    normalizationNotes: 6,
    mappedFrames: 3, preservedRunLimitFailure: true, continuedInSameSession: true,
    ...(values.decoder ? { decoderMode: e.decoderMode, savedDecoderSha256: e.savedDecoderSha256,
      currentDecoderSha256: e.currentDecoderSha256 ?? null, readPhaseExecutorMethod: e.readPhaseExecutorMethod,
      readPhaseExecutions: 0 } : {}) });
}
const original = JSON.parse((await read(values.original)).toString());
assert.equal(original.protocol, 'read-only-original-video-discovery-v1');
assert.equal(original.realProviderCalls, 0); assert.equal(original.evaluatedCaseWrites, 0);
for (const file of original.files) assert.equal(sha(await read(file.path)), file.sha256);
const db = await records(join(original.original, 'agent/local.sqlite'), original.owner);
const cloud = await records(join(original.original, 'api/server.sqlite'), original.owner);
const reference = db.get('reference-media', original.referenceId); assert.equal(reference.analyses?.length ?? 0, 0);
const found = await windows(db, cloud, original.original, original.owner, reference); assert.equal(found.size, 3);
if (values.decoder) {
  assert.equal(original.decoderMode, 'missing'); assert.equal(original.currentDecoderSha256, undefined);
  for (const w of found.values()) assert.equal(w.sample.decoderSha256, original.savedDecoderSha256);
}
for (const v of original.visible) checkDiscovery(v.compact, reference, found);
for (const w of found.values()) {
  const readRows = original.visible.filter((v: any) =>
    v.compact.protocol === 'lightmao-reference-video-observation-page-v1' && v.compact.jobId === w.job.id)
    .flatMap((v: any) => v.compact.rows);
  assert.deepEqual(readRows, observationRows(w.job).map((r, index) => ({ ...r, index })));
}
assert.deepEqual(original.windows.map(({ index, ...r }: any) => r), windowRows(found));
assert.equal(original.observations.length, 25); assert.equal(original.unknowns.length, 19);
for (const o of original.observations) assert.deepEqual(o.observation, found.get(o.jobId)!.job.result.observations[o.observationIndex]);
for (const u of original.unknowns) assert.equal(u.text, found.get(u.jobId)!.job.result.unknowns[u.unknownIndex]);
for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
const output = { protocol: 'independent-reference-video-discovery-audit-v1', cases,
  original: { evidence: resolve(values.original), windows: 3, observations: 25, unknowns: 19,
    mappedFrames: original.mapped.length, authenticatedEvents: db.events.length, archives: db.tools.length },
  preservedFiles: Array.from(preserved, ([path, sha256]) => ({ path, sha256 })), finalByteRecheck: 'passed',
  importsProductionHelpers: false, fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, fullGoalComplete: false };
if (values.decoder) Object.assign(output, { decoderIndependence: 'saved-original-only',
  sealedDecoderIdentityRechecked: true });
await writeFile(values.output, JSON.stringify(output, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ output: resolve(values.output), cases, original: output.original,
  files: preserved.size, sha256: sha(await readFile(values.output)) }));
