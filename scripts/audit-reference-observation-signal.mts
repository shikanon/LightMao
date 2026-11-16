// Independent PCM/PTS/SQLite/HTTP audit. No production parser, mapper,
// signal calculator, context formatter, SDK or Agent launch is imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { source: { type: 'string' }, built: { type: 'string' },
  boundaries: { type: 'string' }, decoder: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' } } });
assert(values.source && values.built && values.boundaries && values.decoder && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function read(path: string) {
  path = resolve(path); const bytes = await readFile(path), prior = originals.get(path);
  if (prior) assert.equal(sha(bytes), prior.sha256);
  else originals.set(path, { path, sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const json = async (path: string) => JSON.parse((await read(path)).toString());
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const db = new DatabaseSync(path, { readOnly: true });
  let rows: any[];
  try { rows = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
    .map((r: any) => ({ ...r, value: JSON.parse(r.data) })); } finally { db.close(); }
  const list = (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value);
  const get = (kind: string, id: string) => {
    const found = rows.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1);
    return found[0].value;
  };
  const payload = (e: any) => {
    const p = get('trace-payload', e.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(e.payloadSha256, p.sha256); return JSON.parse(p.text);
  };
  const events = list('trace-event'); let checked = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence); let previous = '';
    for (const [i, e] of chain.entries()) {
      const { hash: expected, ...body } = e; assert.equal(hash(body), expected);
      assert.equal(e.previousHash, previous); assert.equal(e.sequence, i + 1); previous = expected; checked++;
      if (e.payloadRef) payload(e);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(checked, events.length);
  for (const d of list('tool-detail')) {
    const p = get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(d.isError, false); assert.equal(d.state, 'completed');
  }
  return { list, get, events, payload };
}
function wav(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  let rate = 0, channels = 0, data: Buffer | undefined, at = 12;
  for (; at + 8 <= bytes.length;) {
    const n = bytes.readUInt32LE(at + 4), start = at + 8; assert(start + n <= bytes.length);
    const tag = bytes.toString('ascii', at, at + 4);
    if (tag === 'fmt ') {
      assert.equal(bytes.readUInt16LE(start), 1); assert.equal(bytes.readUInt16LE(start + 14), 16);
      channels = bytes.readUInt16LE(start + 2); rate = bytes.readUInt32LE(start + 4);
      assert.equal(bytes.readUInt16LE(start + 12), channels * 2);
      assert.equal(bytes.readUInt32LE(start + 8), rate * channels * 2);
    }
    if (tag === 'data') { assert(!data); data = bytes.subarray(start, start + n); }
    at = start + n + n % 2;
  }
  assert.equal(at, bytes.length); assert(data && rate && channels); assert.equal(data.length % (channels * 2), 0);
  return { rate, channels, data, count: data.length / (channels * 2) };
}
async function decode(path: string, model = false) {
  const filter = 'asettb=1/sr,ashowinfo,asetpts=N' + (model
    ? ',aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono,asettb=1/24000,asetpts=N,ashowinfo' : '');
  const process = spawn(resolve(values.decoder!), ['-nostdin', '-hide_banner', '-xerror', '-err_detect', 'explode',
    '-copyts', '-i', path, '-map', '0:a:0', '-vn', '-af', filter, '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [], logs: Buffer[] = [];
  process.stdout.on('data', b => out.push(b)); process.stderr.on('data', b => logs.push(b));
  return new Promise<{ data: Buffer; frames: any[] }>((done, reject) => {
    process.once('error', reject); process.once('close', (code, signal) => {
      try {
        assert.equal(code, 0); assert.equal(signal, null); let firstSample = 0;
        const frames = [...Buffer.concat(logs).toString().matchAll(
          /Parsed_ashowinfo_1\b[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\bchannels:(\d+)[^\n]*?\brate:(\d+)\s+nb_samples:(\d+)/g,
        )].map((r, i) => {
          assert.equal(Number(r[1]), i);
          const f = { ptsSamples: Number(r[2]), firstSample, frameCount: Number(r[5]) }; firstSample += f.frameCount;
          return f;
        });
        assert(frames.length); done({ data: Buffer.concat(out), frames });
      } catch (e) { reject(e); }
    });
  });
}
const supplied = await read(values.original!), decoderBytes = await read(values.decoder!);
async function parent(folder: string, ref: any, owner: string, modelRequired: boolean) {
  const source = await read(join(folder, 'original')); assert.equal(sha(source), ref.sha256); assert.equal(source.length, ref.bytes);
  const p = await json(join(folder, 'reference-original-audio-v1/receipt.json')), { manifestSha256, ...body } = p;
  assert.equal(hash(body), manifestSha256); assert.equal(p.ownerSha256, sha(owner));
  assert.equal(p.id, hash([owner, ref.projectId, ref.id, ref.sha256, p.version]));
  assert.equal(p.decoderSha256, sha(decoderBytes)); assert.equal(p.sourceSha256, ref.sha256);
  const bytes = await read(join(folder, 'reference-original-audio-v1/audio.wav')), pcm = wav(bytes);
  assert.equal(sha(bytes), p.pcmSha256); assert.equal(bytes.length, p.pcmBytes);
  assert.equal(pcm.count, p.frameCount); assert.equal(pcm.rate, p.sampleRate); assert.equal(pcm.channels, p.channels);
  const frames = await json(join(folder, 'reference-original-audio-v1/frames.json'));
  assert.equal(hash(frames), p.framesSha256); assert.equal(frames.length, p.decodedFrameCount);
  const native = await decode(join(folder, 'original')); assert(native.data.equals(pcm.data)); assert.deepEqual(native.frames, frames);
  if (!modelRequired) return { p, pcm, frames };
  const c = await json(join(folder, 'audio-container-v2/receipt.json')), { manifestSha256: cs, ...cb } = c;
  assert.equal(hash(cb), cs); assert.equal(c.referenceId, ref.id); assert.equal(c.projectId, ref.projectId);
  assert.equal(c.id, hash([owner, ref.id, ref.sha256, c.timeline.pipelineVersion]));
  const evidence = await json(join(folder, 'audio-container-v2/native-frames.json'));
  assert.deepEqual(evidence.frames, frames); assert.equal(c.timeline.decodedFramesSha256, p.framesSha256);
  const intervals: { startSample: number; endSample: number }[] = [];
  for (const f of [...frames].sort((a, b) => a.ptsSamples - b.ptsSamples)) {
    const last = intervals.at(-1), endSample = f.ptsSamples + f.frameCount;
    if (last && f.ptsSamples <= last.endSample) last.endSample = Math.max(last.endSample, endSample);
    else intervals.push({ startSample: f.ptsSamples, endSample });
  }
  assert.deepEqual(evidence.intervals, intervals); assert.equal(c.timeline.intervalsSha256, hash(intervals));
  assert.equal(c.timeline.native.gaps, frames.filter((f, i) => i > 0 &&
    f.ptsSamples > frames[i - 1].ptsSamples + frames[i - 1].frameCount).length);
  assert.equal(c.timeline.native.overlaps, frames.filter((f, i) => i > 0 &&
    f.ptsSamples < frames[i - 1].ptsSamples + frames[i - 1].frameCount).length);
  assert.equal(c.timeline.decoderSha256, p.decoderSha256); assert.equal(c.timeline.sourceSha256, ref.sha256);
  assert.equal(c.timeline.native.frameCount, pcm.count); assert.equal(c.timeline.native.sampleRate, pcm.rate);
  assert.equal(c.timeline.native.channels, pcm.channels);
  const modelBytes = await read(join(folder, 'audio-container-v2/audio.wav')), modelPcm = wav(modelBytes);
  assert.equal(sha(modelBytes), c.timeline.pcmSha256); assert.equal(modelBytes.length, c.timeline.pcmBytes);
  assert.equal(modelPcm.rate, 24000); assert.equal(modelPcm.channels, 1); assert.equal(modelPcm.count, c.timeline.frameCount);
  const model = await decode(join(folder, 'original'), true); assert(model.data.equals(modelPcm.data));
  assert.deepEqual(model.frames, frames);
  return { p, pcm, frames, c, modelPcm };
}
function mappedSegments(sample: any, media: Awaited<ReturnType<typeof parent>>) {
  const rate = media.pcm.rate, total = media.modelPcm!.count, raw: any[] = [];
  const push = (first: number, end: number, pts: number, ptsEnd: number) => {
    const a = Math.min(total, Math.round(first * 24000 / rate)), b = Math.min(total, Math.round(end * 24000 / rate));
    if (b <= a) return;
    const last = raw.at(-1);
    if (last && last.modelEnd === a && last.ptsEnd === pts) {
      assert.equal(last.end, first); last.end = end; last.modelEnd = b; last.ptsEnd = ptsEnd;
    } else raw.push({ first, end, pts, ptsEnd, modelStart: a, modelEnd: b });
  };
  if (sample.window.native) {
    const n = sample.window.native, end = n.firstSample + n.endPtsSample - n.startPtsSample;
    let cursor = n.firstSample;
    for (const f of media.frames) {
      if (f.firstSample + f.frameCount <= cursor || f.firstSample >= end) continue;
      assert.equal(f.ptsSamples + cursor - f.firstSample, n.startPtsSample + cursor - n.firstSample);
      cursor = Math.min(end, f.firstSample + f.frameCount);
    }
    assert.equal(cursor, end); push(n.firstSample, end, n.startPtsSample, n.endPtsSample);
  } else {
    const start = Math.ceil(Math.round(sample.window.startSeconds * 1000) * rate / 1000);
    const end = Math.ceil(Math.round((sample.window.startSeconds + sample.window.durationSeconds) * 1000) * rate / 1000);
    for (const f of media.frames) {
      const from = Math.max(start, f.ptsSamples), to = Math.min(end, f.ptsSamples + f.frameCount);
      if (from >= to) continue; const first = f.firstSample + from - f.ptsSamples;
      push(first, first + to - from, from, to);
    }
  }
  let firstSample = 0;
  const expected = raw.map(s => {
    const frameCount = s.modelEnd - s.modelStart, value = { firstSample, frameCount,
      parentStartSample: s.modelStart, parentEndSample: s.modelEnd, ptsSamples: s.pts, endPtsSamples: s.ptsEnd };
    firstSample += frameCount; return value;
  });
  assert.deepEqual(sample.segments, expected); assert.equal(sample.mappingSha256, hash(expected));
  const data = Buffer.concat(raw.map(s => media.modelPcm!.data.subarray(s.modelStart * 2, s.modelEnd * 2)));
  const header = Buffer.alloc(44); header.write('RIFF'); header.writeUInt32LE(data.length + 36, 4);
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40);
  const bytes = Buffer.concat([header, data]); assert.equal(sha(bytes), sample.audio.sha256);
  assert.equal(bytes.length, sample.audio.bytes); assert.equal(firstSample, sample.audio.frameCount);
  return { raw, bytes };
}
const snap = (n: number) => Math.abs(n - Math.round(n)) < 1e-7 ? Math.round(n) : n;
function address(page: any, sample: any, job: any, media: Awaited<ReturnType<typeof parent>>) {
  const identity = { version: page.version, referenceId: page.referenceId, sourceSha256: page.sourceSha256,
    jobId: page.jobId, jobStatus: page.jobStatus, inputSha256: page.inputSha256, outputSha256: page.outputSha256,
    observationIndex: page.observationIndex, observation: page.observation, observationSha256: page.observationSha256,
    unknowns: page.unknowns, normalizationNotes: page.normalizationNotes, modelMapping: page.modelMapping,
    originalParent: page.originalParent, clock: page.clock, selectionUnit: page.selectionUnit,
    maximumModelSampleRoundingSeconds: page.maximumModelSampleRoundingSeconds, modelTimingAccuracy: page.modelTimingAccuracy,
    eventIdentity: page.eventIdentity, semanticSynchronization: page.semanticSynchronization, acceptance: page.acceptance,
    limitation: page.limitation, status: page.status, reason: page.reason, rowsSha256: page.rowsSha256 };
  assert.equal(page.pageIdentitySha256, hash(identity));
  assert.equal(page.referenceId, media.p.referenceId); assert.equal(page.sourceSha256, media.p.sourceSha256);
  assert.equal(page.jobId, job.id); assert.equal(page.inputSha256, job.inputSha256); assert.equal(page.outputSha256, job.outputSha256);
  const observation = job.result.observations[page.observationIndex]; assert.deepEqual(page.observation, observation);
  assert.equal(page.observationSha256, hash(observation)); assert.deepEqual(page.unknowns, job.result.unknowns);
  assert.deepEqual(page.normalizationNotes, job.normalizationNotes ?? []);
  assert.equal(page.eventIdentity, 'unknown'); assert.equal(page.semanticSynchronization, 'unverified'); assert.equal(page.acceptance, false);
  if (sample.pipelineVersion === 'reference-audio-window-v1') {
    assert.equal(page.reason, 'legacy-input-without-native-map'); assert.equal(page.total, 0); return [];
  }
  const { raw } = mappedSegments(sample, media);
  const startTime = observation.startSeconds, endTime = observation.endSeconds ?? startTime;
  if (startTime === undefined || observation.evidenceId !== 'reference-audio' || startTime >= sample.audio.durationSeconds) {
    assert.equal(page.status, 'unmapped'); assert.equal(page.total, 0); return [];
  }
  const point = startTime === endTime;
  const start = point ? Math.round(snap(startTime * 24000)) : Math.floor(snap(startTime * 24000));
  const end = point ? start : Math.ceil(snap(endTime * 24000));
  const expected = sample.segments.flatMap((s: any, segmentIndex: number) => {
    const to = s.firstSample + s.frameCount;
    if (point ? start < s.firstSample || start >= to : end <= s.firstSample || start >= to) return [];
    const modelStartSample = Math.max(start, s.firstSample), modelEndSample = point ? modelStartSample : Math.min(end, to);
    const a = s.ptsSamples + (modelStartSample - s.firstSample) * media.pcm.rate / 24000;
    const b = s.ptsSamples + (modelEndSample - s.firstSample) * media.pcm.rate / 24000;
    const ptsStartSample = Math.min(s.endPtsSamples, point ? Math.round(a) : Math.floor(a));
    const ptsEndSample = Math.min(s.endPtsSamples, point ? ptsStartSample : Math.ceil(b));
    const first = raw[segmentIndex].first, startSample = first + ptsStartSample - s.ptsSamples;
    const endSample = point ? startSample + 1 : first + ptsEndSample - s.ptsSamples;
    return [{ segmentIndex, modelStartSample, modelEndSample, ptsStartSample, ptsEndSample,
      deltaFromPreviousSegmentSamples: segmentIndex ? s.ptsSamples - sample.segments[segmentIndex - 1].endPtsSamples : null,
      status: 'mapped', audioSignal: { parentReceiptId: media.p.id, parentReceiptSha256: media.p.manifestSha256, startSample, endSample } }];
  }).map((r: any, index: number) => ({ index, ...r }));
  assert.equal(page.total, expected.length); assert.equal(page.rowsSha256, hash(expected));
  assert.deepEqual(page.rows, expected.slice(page.offset, page.offset + page.rows.length)); assert.deepEqual(page.originalParent, media.p);
  assert.equal(page.nextOffset, page.offset + page.rows.length < expected.length ? page.offset + page.rows.length : null);
  return expected;
}
function signal(pages: any[], media: Awaited<ReturnType<typeof parent>>) {
  const p = pages[0], rows = pages.flatMap(p => p.rows); assert.equal(rows.length, p.total); assert.equal(hash(rows), p.rowsSha256);
  assert.equal(p.parent.parentReceiptId, media.p.id); assert.equal(p.parent.parentReceiptSha256, media.p.manifestSha256);
  assert.equal(p.parent.rawPcmSha256, media.p.pcmSha256); assert.equal(p.parent.rawTimelineSha256, media.p.framesSha256);
  let cursor = p.selection.startSample;
  for (const [i, r] of rows.entries()) {
    const f = media.frames[r.frameIndex]; assert.equal(r.index, i); assert.equal(r.startSample, cursor);
    assert.equal(r.endSample, Math.min(cursor + p.selection.blockSamples, f.firstSample + f.frameCount, p.selection.endSample));
    assert.equal(r.ptsStartSample, f.ptsSamples + cursor - f.firstSample);
    assert.equal(r.ptsEndSample, r.ptsStartSample + r.endSample - cursor);
    const squares = Array(media.pcm.channels).fill(0), peaks = Array(media.pcm.channels).fill(0);
    for (let s = cursor; s < r.endSample; s++) for (let c = 0; c < squares.length; c++) {
      const v = media.pcm.data.readInt16LE((s * squares.length + c) * 2) / 32768;
      squares[c] += v * v; peaks[c] = Math.max(peaks[c], Math.abs(v));
    }
    const n = r.endSample - cursor; assert.equal(r.rms, Math.sqrt(squares.reduce((a, b) => a + b, 0) / (n * squares.length)));
    assert.equal(r.peak, Math.max(...peaks)); assert.deepEqual(r.channels, squares.map((s, c) => ({ rms: Math.sqrt(s / n), peak: peaks[c] })));
    assert.equal(r.aboveThreshold, r.rms >= p.selection.rmsThreshold); cursor = r.endSample;
    const previous = rows[i - 1], adjacency = !previous ? 'unobserved' : previous.ptsEndSample === r.ptsStartSample
      ? 'contiguous' : previous.ptsEndSample < r.ptsStartSample ? 'gap' : 'overlap';
    assert.equal(r.previous, adjacency); assert.equal(r.transition, !previous ? r.aboveThreshold ? 'already-above' : 'initial'
      : adjacency !== 'contiguous' ? 'discontinuous' : previous.aboveThreshold === r.aboveThreshold ? 'none'
        : r.aboveThreshold ? 'rising' : 'falling');
  }
  assert.equal(cursor, p.selection.endSample); return rows.length;
}
const summaries: any[] = []; let pins: any, addressRows = 0, signalRows = 0, requests = 0, traceEvents = 0, archives = 0;
for (const path of [values.source!, values.built!]) {
  const e = await json(path); assert.equal(e.passed, true); assert.deepEqual(e.errors, []);
  assert.equal(e.realProviderCalls, 0); assert.equal(e.evaluatedCaseWrites, 0); assert.equal(e.fullGoalComplete, false);
  assert.equal(e.grantsAcceptance, false); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  pins ||= e.sourceAtStart; assert.deepEqual(e.sourceAtStart, pins);
  for (const p of pins) assert.equal(sha(await read(p.path)), p.sha256);
  assert.deepEqual(e.savedBefore, e.savedAfter); assert.deepEqual(e.readPhaseExecutions, []);
  for (const f of e.savedAfter.files) { const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes); }
  const db = await records(join(e.root, 'agent/local.sqlite'), e.owner), cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  assert.equal(db.list('playtest').length, 0); assert.equal(cloud.list('generation').length, 0);
  assert.equal(db.list('reference-window-observation-intent').length, 2); assert.equal(cloud.list('perception-job').length, 2);
  assert.equal(e.perceptions.length, 2); assert(e.effects.slice(e.restartEffectOffset).every((x: any) => x.method === 'GET'));
  const folder = join(e.root, 'agent/reference-media', sha(e.owner), e.reference.id), media = await parent(folder, e.reference, e.owner, true);
  assert((await read(join(folder, 'original'))).equals(supplied)); assert.deepEqual(media.p, e.parent);
  assert.deepEqual(db.get('reference-original-audio', media.p.id), media.p);
  const intents = db.list('reference-window-observation-intent');
  for (const intent of intents) {
    const job = cloud.get('perception-job', intent.jobId), sample = intent.sample, prepared = mappedSegments(sample, media);
    const legacy = hash([e.owner, e.apiUrl, e.project.id, intent.sessionId, e.reference.id,
      e.reference.sha256, sample.window, 'audio-v1']);
    assert.equal(intent.id, hash([sample.pipelineVersion, legacy]));
    const manifest = job.inputManifest[0]; assert.equal(job.requestId, intent.requestId); assert.equal(job.sourceVersion, e.reference.sha256);
    assert.equal(manifest.kind, 'audio'); assert.equal(manifest.sha256, sample.audio.sha256);
    assert.equal(manifest.bytes, sample.audio.bytes); assert.equal(manifest.seconds, 0);
    const transport = e.perceptions.find((v: any) => JSON.parse(v.body).messages[1].content.some((p: any) =>
      p.type === 'input_audio' && sha(Buffer.from(p.input_audio.data, 'base64')) === sample.audio.sha256)); assert(transport);
    const sent = JSON.parse(transport.body).messages[1].content.find((p: any) => p.type === 'input_audio');
    assert(Buffer.from(sent.input_audio.data, 'base64').equals(prepared.bytes));
    const reply = JSON.parse(JSON.parse(transport.reply).choices[0].message.content);
    for (const observation of reply.observations) delete observation.startSeconds_legacy;
    assert.deepEqual(job.result, reply);
    for (const page of e.pages.filter((p: any) => p.jobId === job.id)) addressRows += address(page, sample, job, media).slice(page.offset, page.offset + page.rows.length).length;
  }
  signalRows += signal(e.signals, media); assert.equal(e.wires.length, 16); assert.equal(e.gatewayWires.length, 16);
  const http = db.events.filter((x: any) => x.kind === 'model.http_request').map(db.payload); assert.equal(http.length, 16);
  for (let i = 0; i < e.wires.length; i++) {
    const w = e.wires[i], g = e.gatewayWires[i]; assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply), w.replySha256);
    assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
    assert.deepEqual(JSON.parse(w.body).messages, JSON.parse(g.body).messages); assert.deepEqual(JSON.parse(w.body).tools, JSON.parse(g.body).tools);
    assert(http.some((h: any) => h.requestBody.sha256 === g.sha256 && h.requestBody.bytes === g.bytes));
  }
  for (const v of e.visible) {
    const wire = e.wires.find((w: any) => w.sha256 === v.wireSha256); assert(wire);
    const m = JSON.parse(wire.body).messages.find((m: any) => m.role === 'tool' && m.tool_call_id === v.toolCallId); assert.equal(m.content, v.text);
    assert(JSON.stringify(v.page).length <= 1580);
    const detail = db.list('tool-detail').find(d => d.toolCallId === v.toolCallId); assert(detail);
    const archive = JSON.parse(db.get('tool-payload', detail.id).text), full = JSON.parse(archive.result.content[0].text), p = v.page;
    assert.equal(detail.summary, JSON.stringify(p)); assert.equal(p.contextOmittedRows, full.rows.length - p.rows.length);
    assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
    if (p.version === 'reference-audio-observation-signal-v1') {
      assert.equal(p.pageIdentitySha256, full.pageIdentitySha256); assert.equal(p.observationSha256, full.observationSha256);
      if (p.rows.length) {
        assert.deepEqual(p.observation, full.observation); assert.deepEqual(p.unknowns, full.unknowns);
        assert.deepEqual(p.normalizationNotes, full.normalizationNotes);
        assert.equal(p.signalParent.parentReceiptId, full.originalParent.id);
        for (const r of p.rows) {
          const f = full.rows.find((row: any) => row.index === r.index); assert(f);
          assert.equal(r.audioSignal.startSample, f.audioSignal.startSample); assert.equal(r.audioSignal.endSample, f.audioSignal.endSample);
        }
      } else { assert.equal(p.observationOmitted, true); assert.equal(p.nextOffset, p.offset); }
    } else assert.deepEqual(p.rows, full.rows.slice(0, p.rows.length));
  }
  const bridge = e.visible.find((v: any) => v.toolCallId === 'read-address').page;
  const invocation = db.list('tool-detail').find(d => d.toolCallId === 'read-signal');
  const call = JSON.parse(db.get('tool-payload', invocation.id).text).arguments;
  assert.equal(call.view, 'audio_signal'); assert.equal(call.audioSignal.parentReceiptId, bridge.signalParent.parentReceiptId);
  assert.equal(call.audioSignal.parentReceiptSha256, bridge.signalParent.parentReceiptSha256);
  assert.equal(call.audioSignal.startSample, bridge.rows[0].audioSignal.startSample);
  assert.equal(call.audioSignal.endSample, bridge.rows[0].audioSignal.endSample);
  const pair = e.visible.filter((v: any) => v.page.version === 'reference-original-audio-signal-page-v1');
  assert.equal(pair[0].page.offset, 0); assert.equal(pair[1].page.offset, pair[0].page.nextOffset);
  assert.equal(pair[1].page.nextOffset, 2);
  assert.equal(e.negative.length, 25);
  for (const n of e.negative) assert(n.result.error || (n.result.status === 'unmapped' && n.result.rows.length === 0));
  requests += 16; traceEvents += db.events.length; archives += db.list('tool-detail').length;
  summaries.push({ runtime: e.runtime, sampleRate: media.pcm.rate, channels: media.pcm.channels,
    originalSampleFrames: media.pcm.count, decodedFrames: media.frames.length, addressPages: e.pages.length,
    refusals: e.negative.length, requests: 16, visiblePages: e.visible.length, traceEvents: db.events.length,
    archivedTools: db.list('tool-detail').length });
}
const boundary = await json(values.boundaries!); assert.equal(boundary.passed, true);
assert.equal(boundary.realProviderCalls, 0); assert.equal(boundary.evaluatedCaseWrites, 0);
assert.equal(boundary.fullGoalComplete, false); assert.deepEqual(boundary.spawnCalls, []);
assert.deepEqual(boundary.sourceAtStart, boundary.sourceAtEnd);
for (const p of boundary.sourceAtStart) assert.equal(sha(await read(p.path)), p.sha256);
const db = await records(join(boundary.root, 'local.sqlite'), boundary.owner), boundarySummaries = [];
for (const c of boundary.controls) {
  for (const f of c.files) { const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes); }
  const folder = join(boundary.root, 'reference-media', sha(boundary.owner), c.reference.id);
  const media = await parent(folder, c.reference, boundary.owner, c.name !== 'legacy-v1');
  assert.deepEqual(db.get('reference-window-observation-intent', c.intent.id), c.intent);
  const legacy = hash([boundary.owner, boundary.backend, boundary.project.id, c.intent.sessionId,
    c.reference.id, c.reference.sha256, c.intent.sample.window, 'audio-v1']);
  assert.equal(c.intent.id, c.name === 'legacy-v1' ? legacy : hash([c.intent.sample.pipelineVersion, legacy]));
  if (c.name === 'legacy-v1') {
    const bytes = await read(join(folder, 'explicit-legacy-window.wav')), pcm = wav(bytes), sample = c.intent.sample;
    assert.equal(sha(bytes), sample.audio.sha256); assert.equal(bytes.length, sample.audio.bytes);
    assert.equal(pcm.count, sample.audio.frameCount); assert.equal(pcm.rate, 24000); assert.equal(pcm.channels, 1);
    assert.equal(sample.audio.durationSeconds, pcm.count / pcm.rate);
  }
  for (const page of c.pages) addressRows += address(page, c.intent.sample, c.job, media).slice(page.offset, page.offset + page.rows.length).length;
  for (const p of c.signals) signalRows += signal([p], media);
  for (const context of c.contexts) {
    assert.equal(context.nextOffset, context.offset + context.rows.length < context.total ? context.offset + context.rows.length : null);
    assert(JSON.stringify(context).length <= 1580);
  }
  if (c.name === 'gap-overlap') {
    const rows = c.pages.flatMap((p: any) => p.rows); assert(rows.length > 16);
    assert(rows.some((r: any) => r.deltaFromPreviousSegmentSamples > 0)); assert(rows.some((r: any) => r.deltaFromPreviousSegmentSamples < 0));
    const displayed = c.contexts.slice(-3); assert.equal(displayed[0].offset, 0);
    assert.equal(displayed[1].offset, displayed[0].nextOffset); assert.equal(displayed[2].offset, displayed[1].nextOffset);
  }
  boundarySummaries.push({ name: c.name, addressRows: c.pages.flatMap((p: any) => p.rows).length,
    signalRows: c.signals.flatMap((p: any) => p.rows).length, contexts: c.contexts.length });
}
for (const g of boundary.gets) { assert.equal(g.method, 'GET'); assert.equal(sha(g.body), g.sha256); }
const auditorSha256 = sha(await read(import.meta.filename));
await writeFile(values.output!, JSON.stringify({ protocol: 'independent-reference-observation-signal-audit-v1', passed: true,
  fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  auditorSha256, sourcePins: pins, originalFiles: [...originals.values()], summaries, boundarySummaries,
  totals: { addressRows, signalRows, requests, traceEvents, archives, originalFiles: originals.size },
}, null, 2) + '\n');
console.log(JSON.stringify({ output: values.output, passed: true, addressRows, signalRows, requests, traceEvents, archives, originalFiles: originals.size }));
