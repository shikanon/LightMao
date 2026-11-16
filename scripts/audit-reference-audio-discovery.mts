import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';

// Independent SQLite/archive/wire/WAV audit. No production page, selector,
// schema, Store, mapping or test helper is imported.
const { values } = parseArgs({ options: {
  source: { type: 'string' }, built: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' },
} });
assert(values.source && values.built && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const preserved = new Map<string, string>();
async function read(path: string) {
  path = resolve(path); const s = await lstat(path); assert(s.isFile() && !s.isSymbolicLink());
  const b = await readFile(path), hash = sha(b);
  if (preserved.has(path)) assert.equal(hash, preserved.get(path)); else preserved.set(path, hash);
  return b;
}
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const r = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","run","reference-media","reference-window-observation-intent","reference-audio-timeline","perception-job","perception-input","perception-output","perception-request","perception-response","asset","generation","playtest")',
    'print(json.dumps([{"kind":k,"id":i,"value":json.loads(d)} for k,i,d in c.execute("select kind,id,data from records where owner=? and kind in ("+",".join("?" for _ in k)+") order by rowid",[sys.argv[2],*k])],ensure_ascii=False))',
  ].join('\n'), path, owner], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr); const rows: any[] = JSON.parse(r.stdout);
  const list = (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    return found[0].value;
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
    const found = tools.filter(t => t.toolCallId === id); assert.equal(found.length, 1);
    return { detail: found[0], raw: JSON.parse(get('tool-payload', found[0].id).text) };
  };
  return { get, list, events, tools, payload, tool };
}
function pcm(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let data: Buffer | undefined, sampleRate = 0, channels = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const n = bytes.readUInt32LE(at + 4); assert(at + 8 + n <= bytes.length);
    const kind = bytes.toString('ascii', at, at + 4);
    if (kind === 'fmt ') {
      assert.equal(bytes.readUInt16LE(at + 8), 1); channels = bytes.readUInt16LE(at + 10);
      sampleRate = bytes.readUInt32LE(at + 12); assert.equal(bytes.readUInt16LE(at + 22), 16);
    }
    if (kind === 'data') { assert.equal(data, undefined); data = bytes.subarray(at + 8, at + 8 + n); }
    at += 8 + n + n % 2;
  }
  assert(data && sampleRate && channels); return { data, sampleRate, channels, frames: data.length / (2 * channels) };
}
type Db = Awaited<ReturnType<typeof records>>;
async function windows(db: Db, cloud: Db, root: string, owner: string, ref: any, native: boolean) {
  const folder = join(root, 'agent/reference-media', sha(owner), ref.id);
  const source = await read(join(folder, 'original')); assert.equal(sha(source), ref.sha256); assert.equal(source.length, ref.bytes);
  let parent: ReturnType<typeof pcm> | undefined, receipt: any, decoded: any;
  if (native) {
    receipt = JSON.parse((await read(join(folder, 'audio-container-v2/receipt.json'))).toString());
    decoded = JSON.parse((await read(join(folder, 'audio-container-v2/native-frames.json'))).toString());
    const bytes = await read(join(folder, 'audio-container-v2/audio.wav')); parent = pcm(bytes);
    const { manifestSha256, ...body } = receipt; assert.equal(digest(body), manifestSha256);
    assert.equal(receipt.timeline.sourceSha256, ref.sha256);
    assert.equal(sha(bytes), receipt.timeline.pcmSha256); assert.equal(parent.sampleRate, 24000);
    assert.equal(parent.channels, 1); assert.equal(parent.frames, receipt.timeline.frameCount);
    assert.equal(digest(decoded.frames), receipt.timeline.decodedFramesSha256);
    assert.deepEqual(db.get('reference-audio-timeline', receipt.id), receipt);
  }
  const found = new Map<string, any>();
  for (const intent of db.list('reference-window-observation-intent').filter(i => i.purpose === 'audio')) {
    assert.equal(intent.ownerId, owner); assert.equal(intent.projectId, ref.projectId);
    assert.equal(intent.referenceId, ref.id); assert.equal(intent.sourceVersion, ref.sha256);
    assert.equal(intent.requestId, 'reference-window:' + intent.id);
    const sample = intent.sample, job = cloud.get('perception-job', intent.jobId);
    assert.equal(native, sample.pipelineVersion !== 'reference-audio-window-v1');
    for (const key of ['projectId', 'sessionId', 'runId', 'requestId', 'purpose', 'sourceVersion'])
      assert.equal(job[key], intent[key]);
    assert.equal(job.referenceVersion, undefined); assert.equal(job.status, 'completed');
    assert.equal(job.inputManifest.length, 1);
    const clip = job.inputManifest[0]; assert.equal(clip.id, 'reference-audio'); assert.equal(clip.kind, 'audio');
    for (const key of ['sha256', 'bytes', 'durationSeconds']) assert.equal(clip[key], sample.audio[key]);
    assert.equal(clip.seconds, sample.audio.offsetSeconds);
    const input = cloud.get('perception-input', job.id).input;
    assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
    const wav = Buffer.from(input.audios[0].data, 'base64'), measured = pcm(wav);
    assert.equal(sha(wav), sample.audio.sha256); assert.equal(wav.length, sample.audio.bytes);
    assert.equal(measured.frames, sample.audio.frameCount); assert.equal(measured.sampleRate, 24000);
    assert.equal(measured.channels, 1); assert.equal(measured.frames / 24000, sample.audio.durationSeconds);
    const output = cloud.get('perception-output', job.id); assert.equal(sha(output.text), job.outputSha256);
    const raw = JSON.parse(output.text), notes: string[] = [];
    assert.equal(raw.summary, job.result.summary); assert.deepEqual(raw.unknowns, job.result.unknowns);
    const canonical = raw.observations.map((r: any, i: number) => {
      const o = { ...r };
      for (const field of ['startSeconds', 'endSeconds']) if (o[field + '_legacy'] !== undefined) {
        assert.equal(o[field + '_legacy'], o[field]); delete o[field + '_legacy'];
        notes.push(`observations[${i}].${field}_legacy: exact duplicate of ${field}`);
      }
      return o;
    });
    assert.deepEqual(canonical, job.result.observations); assert.deepEqual(notes, job.normalizationNotes ?? []);
    for (const kind of ['perception-request', 'perception-response']) {
      const archive = cloud.get(kind, job.id), { sha256, ...body } = archive;
      assert.equal(digest(body), sha256);
    }
    const request = cloud.get('perception-request', job.id), response = cloud.get('perception-response', job.id);
    assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.rawOutput.sha256, job.outputSha256);
    if (native) {
      assert.equal(sample.decoderSha256, receipt.timeline.decoderSha256);
      assert.equal(sample.parent.timelineReceiptId, receipt.id);
      assert.equal(sample.parent.timelineReceiptSha256, receipt.manifestSha256);
      assert.equal(sample.parent.pcmSha256, receipt.timeline.pcmSha256);
      assert.equal(sample.parent.decodedFramesSha256, receipt.timeline.decodedFramesSha256);
      assert.equal(digest(sample.segments), sample.mappingSha256);
      const selected = Buffer.concat(sample.segments.map((s: any) => {
        assert.equal(s.parentEndSample - s.parentStartSample, s.frameCount);
        return parent!.data.subarray(s.parentStartSample * 2, s.parentEndSample * 2);
      }));
      assert.deepEqual(selected, measured.data);
      assert.equal(clip.clock.mappingSha256, sample.mappingSha256);
      if (sample.window.native) assert.equal(sample.window.native.timelineReceiptSha256, receipt.manifestSha256);
    } else assert.equal(clip.clock, undefined);
    const row = { intentId: intent.id, jobId: intent.jobId, sampleSha256: digest(sample),
      pipelineVersion: sample.pipelineVersion, window: sample.window,
      audio: { sha256: sample.audio.sha256, bytes: sample.audio.bytes,
        offsetSeconds: sample.audio.offsetSeconds, durationSeconds: sample.audio.durationSeconds },
      nativePtsAvailable: native, savedInputValidation: native ? 'sealed-pcm-and-source' : 'source-and-manifest-only',
      read: { tool: 'list_references', parameters: { view: 'audio_observations', referenceId: ref.id,
        audioObservation: { jobId: intent.jobId } } } };
    found.set(job.id, { row, intent, job, sample });
  }
  return found;
}
function observationRows(job: any) {
  return [...job.result.observations.map((observation: any, observationIndex: number) => ({
    kind: 'observation', observationIndex, observation, sha256: digest(observation),
  })), ...job.result.unknowns.map((text: string, unknownIndex: number) => ({ kind: 'unknown', unknownIndex, text })),
  ...(job.normalizationNotes ?? []).map((text: string, noteIndex: number) => ({ kind: 'normalization', noteIndex, text }))];
}
function checkPage(p: any, ref: any, found: Map<string, any>) {
  if (!p.protocol) return;
  assert.equal(p.referenceId, ref.id); assert.equal(p.sourceSha256, ref.sha256); assert.equal(p.acceptance, false);
  let rows: any[], identity: any;
  if (p.protocol === 'lightmao-reference-audio-window-page-v1') {
    rows = [...found.values()].map(w => w.row).sort((a, b) => {
      const start = (r: any) => r.window.native ? r.window.native.startPtsSample / r.window.native.sampleRate : r.window.startSeconds;
      return start(a) - start(b) || a.intentId.localeCompare(b.intentId);
    });
    identity = { referenceId: ref.id, sourceSha256: ref.sha256 };
  } else {
    assert.equal(p.protocol, 'lightmao-reference-audio-observation-page-v1');
    const w = found.get(p.jobId); assert(w); rows = observationRows(w.job);
    identity = { referenceId: ref.id, sourceSha256: ref.sha256, intentId: w.intent.id, jobId: w.job.id,
      jobStatus: w.job.status, inputSha256: w.job.inputSha256, outputSha256: w.job.outputSha256,
      nativePtsAvailable: w.row.nativePtsAvailable, savedInputValidation: w.row.savedInputValidation };
    assert.equal(p.observationCount, w.job.result.observations.length); assert.equal(p.unknownCount, w.job.result.unknowns.length);
    assert.equal(p.normalizationNoteCount, (w.job.normalizationNotes ?? []).length);
  }
  assert.equal(p.inventorySha256, digest({ identity, rows })); assert.equal(p.total, rows.length);
  assert.deepEqual(p.rows, rows.slice(p.offset, p.offset + p.rows.length).map((r, i) => ({ ...r, index: p.offset + i })));
  assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
}
const cases: any[] = [];
await read(import.meta.filename);
await read(join(import.meta.dirname, 'read-original-audio-discovery.mts'));
await read(join(import.meta.dirname, '../tests/reference-audio-discovery.test.ts'));
await read(join(import.meta.dirname, '../tests/reference-audio-discovery-service.test.ts'));
for (const [path, runtime] of [[values.source, 'source'], [values.built, 'dist']] as const) {
  const e = JSON.parse((await read(path)).toString());
  assert.equal(e.protocol, 'native-saved-reference-audio-discovery-v1'); assert.equal(e.runtime, runtime);
  assert(e.passed); assert.deepEqual(e.errors, []); assert(e.fixtureAuthored);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const file of e.sourceAtEnd) assert.equal(sha(await read(file.path)), file.sha256);
  assert.notEqual(e.sessions[0], e.sessions[1]); assert.deepEqual(e.savedBefore, e.savedAfter);
  assert.deepEqual(e.assetsBefore, e.assetsAfter); assert.deepEqual(e.readPhaseExecutions, []);
  assert.equal(e.readPhaseExecutorMethod, 'spawn'); assert.notEqual(e.currentDecoderSha256, e.savedDecoderSha256);
  assert.equal(e.decoderMode, runtime === 'source' ? 'missing' : 'changed');
  const db = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  for (const r of e.runs) assert.deepEqual(r, db.get('run', r.id));
  assert.equal(cloud.list('perception-job').length, 2); assert.equal(cloud.list('generation').length, 0);
  assert.equal(db.list('playtest').length, 0);
  assert.equal(e.effects.filter((r: any) => r.method === 'POST' && r.url === '/api/perception').length, 2);
  assert(e.effects.slice(e.restartEffectOffset).every((r: any) => r.method === 'GET'));
  for (const f of e.savedAfter.files) { const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes); }
  const found = await windows(db, cloud, e.root, e.owner, e.reference, true); assert.equal(found.size, 2);
  assert.equal(e.perceptions.length, 2);
  for (const w of found.values()) {
    const request = cloud.get('perception-request', w.job.id);
    const wires = e.perceptions.filter((p: any) => p.sha256 === request.requestBodySha256);
    assert.equal(wires.length, 1);
    const wire = wires[0]; assert.equal(sha(wire.body), wire.sha256);
    assert.equal(Buffer.byteLength(wire.body), request.requestBodyBytes);
    assert.equal(sha(wire.reply), wire.replySha256);
    const body = JSON.parse(wire.body), parts = body.messages[1].content;
    const actual = parts.find((p: any) => p.type === 'input_audio'); assert(actual);
    assert.equal(sha(Buffer.from(actual.input_audio.data, 'base64')), w.sample.audio.sha256);
    const rawOutput = JSON.parse(wire.reply).choices[0].message.content;
    assert.equal(sha(rawOutput), w.job.outputSha256);
    assert.equal(rawOutput, cloud.get('perception-output', w.job.id).text);
  }
  assert.equal(e.wires.length, e.gatewayWires.length);
  for (const [i, wire] of e.wires.entries()) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
    const gateway = e.gatewayWires[i]; assert.equal(sha(gateway.body), gateway.sha256);
    const body = JSON.parse(wire.body), forwarded = JSON.parse(gateway.body);
    assert.deepEqual(body.messages, forwarded.messages); assert.deepEqual(body.tools, forwarded.tools);
    assert.equal(db.events.filter(event => event.kind === 'model.http_request' &&
      db.payload(event).requestBody.sha256 === gateway.sha256).length, 1);
    if (wire.phase === 'discover-load') for (const w of found.values()) {
      assert(!JSON.stringify(body.messages).includes(w.intent.id)); assert(!JSON.stringify(body.messages).includes(w.job.id));
    }
    const calls = JSON.parse(wire.reply.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls ?? [];
    for (const call of calls) {
      const archive = db.tool(call.id); assert.equal(archive.detail.name, call.function.name);
      assert.deepEqual(archive.raw.arguments, JSON.parse(call.function.arguments)); assert.equal(archive.raw.isError, false);
    }
  }
  for (const v of e.visible) {
    const wire = e.wires.find((w: any) => w.sha256 === v.sourceWireSha256); assert(wire);
    assert(JSON.parse(wire.body).messages.find((m: any) => m.tool_call_id === v.toolCallId).content.includes(JSON.stringify(v.page)));
    const raw = JSON.parse(db.tool(v.toolCallId).raw.result.content.find((p: any) => p.type === 'text').text);
    checkPage(v.page, e.reference, found);
    assert.deepEqual(v.page.rows, raw.rows.slice(0, v.page.rows.length));
    assert.equal(v.page.contextOmittedRows, raw.rows.length - v.page.rows.length);
    if (v.page.version) {
      const w = found.get(v.page.jobId), p = v.page, s = w.sample.segments[0];
      assert.equal(p.observationSha256, digest(w.job.result.observations[p.observationIndex]));
      assert.equal(p.timing.startSample, 0); assert.equal(p.timing.endSample, w.sample.audio.frameCount);
      assert.equal(p.rows.length, 1); assert.equal(p.rows[0].ptsStartSample, s.ptsSamples);
      assert.equal(p.rows[0].ptsEndSample, s.ptsSamples +
        Math.round(s.frameCount * w.sample.parent.nativeSampleRate / 24000));
      assert.equal(p.semanticSynchronization, 'unverified'); assert.equal(p.modelTimingAccuracy, 'unknown');
    }
  }
  for (const w of found.values()) {
    const rows = e.visible.filter((v: any) => v.page.protocol === 'lightmao-reference-audio-observation-page-v1' &&
      v.page.jobId === w.job.id).flatMap((v: any) => v.page.rows);
    assert.deepEqual(rows, observationRows(w.job).map((r, index) => ({ ...r, index })));
    assert.equal(w.sample.decoderSha256, e.savedDecoderSha256);
  }
  cases.push({ runtime, evidence: resolve(path), requests: e.wires.length, pages: e.visible.length,
    windows: 2, observations: 6, unknowns: 4, normalizationNotes: 4, mappedIntervals: 1,
    authenticatedEvents: db.events.length, archives: db.tools.length, decoderMode: e.decoderMode,
    readPhaseSpawns: 0, readPhasePosts: 0 });
}
const original = JSON.parse((await read(values.original)).toString());
assert.equal(original.protocol, 'read-only-original-audio-discovery-v1');
assert.equal(original.historicalReceiptTransport, 'immutable-sqlite-adapter-no-live-http');
assert.equal(original.realProviderCalls, 0); assert.equal(original.evaluatedCaseWrites, 0);
for (const f of original.files) { const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes); }
const db = await records(join(original.original, 'agent/local.sqlite'), original.owner);
const cloud = await records(join(original.original, 'api/server.sqlite'), original.owner);
const reference = db.get('reference-media', original.referenceId);
const found = await windows(db, cloud, original.original, original.owner, reference, false); assert.equal(found.size, 1);
for (const v of original.visible) { checkPage(v.raw, reference, found); checkPage(v.compact, reference, found); }
for (const w of found.values()) {
  const rows = original.visible.filter((v: any) => v.compact.jobId === w.job.id).flatMap((v: any) => v.compact.rows);
  assert.deepEqual(rows, observationRows(w.job).map((r, index) => ({ ...r, index })));
}
assert.equal(original.legacyMappingRefusal.details.failed, true);
for (const g of original.gets) assert.equal(g.jobSha256, digest(found.get(g.url.slice('/api/perception/'.length)).job));
for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
const output = { protocol: 'independent-reference-audio-discovery-audit-v1', cases,
  original: { evidence: resolve(values.original), windows: 1, observations: 16, unknowns: 4,
    nativePtsAvailable: false, historicalReceiptTransport: original.historicalReceiptTransport,
    authenticatedEvents: db.events.length, archives: db.tools.length },
  preservedFiles: Array.from(preserved, ([path, sha256]) => ({ path, sha256 })), finalByteRecheck: 'passed',
  importsProductionHelpers: false, realProviderCalls: 0, evaluatedCaseWrites: 0,
  grantsAcceptance: false, fullGoalComplete: false };
await writeFile(values.output, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), cases, original: output.original,
  files: preserved.size, sha256: sha(await readFile(values.output)) }));
