import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Builtin-only independent audit. No production tool selector, Store,
// clock mapper, review builder or context serializer is imported.
const { values } = parseArgs({ options: {
  case: { type: 'string', multiple: true }, current: { type: 'string' },
  decoder: { type: 'string' }, output: { type: 'string' },
  'require-paired-reference': { type: 'boolean', default: false },
} });
assert(values.case?.length && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
function rows(db: DatabaseSync, kind: string, owner: string): any[] {
  return db.prepare('SELECT id,data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, owner)
    .map(r => { const v = JSON.parse(String(r.data)); assert.equal(v.id, r.id); return v; });
}
function authenticate(db: DatabaseSync, owner: string) {
  const events = rows(db, 'trace-event', owner), heads = rows(db, 'trace-head', owner);
  const payloads = new Map(rows(db, 'trace-payload', owner).map(v => [v.id, v]));
  let count = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; count++;
      if (e.payloadRef) {
        const p = payloads.get(e.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(e.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(count, events.length);
  const details = rows(db, 'tool-detail', owner), payload = new Map(rows(db, 'tool-payload', owner).map(v => [v.id, v]));
  for (const d of details) {
    const p = payload.get(d.id); assert(p);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
  }
  assert.equal(details.length, payload.size);
  return { events, details, payload: (e: any) => JSON.parse(payloads.get(e.payloadRef).text),
    tool: (id: string) => {
      const d = details.find(d => d.toolCallId === id); assert(d);
      return { d, raw: JSON.parse(payload.get(d.id).text) };
    } };
}
function wave(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let fmt: Buffer | undefined, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(at + 4), chunk = bytes.subarray(at + 8, at + 8 + length);
    assert.equal(chunk.length, length);
    if (bytes.toString('ascii', at, at + 4) === 'fmt ') fmt = chunk;
    if (bytes.toString('ascii', at, at + 4) === 'data') data = chunk;
    at += 8 + length + length % 2;
  }
  assert(fmt && data); assert.equal(fmt.readUInt16LE(0), 1); assert.equal(fmt.readUInt16LE(14), 16);
  const rate = fmt.readUInt32LE(4), channels = fmt.readUInt16LE(2);
  assert.equal(data.length % (2 * channels), 0);
  return { data, rate, channels, count: data.length / (2 * channels) };
}
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id); assert(m);
  return text(m.content);
}
function wireJson(s: string): any {
  for (const line of s.split('\n')) { try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {} }
}
function archiveFromWire(e: any, ref: string) {
  let assembled = '';
  for (const d of e.decisions) {
    if (d.call?.name !== 'read_tool_result' || d.call.args.ref !== ref) continue;
    // The result first enters a subsequent Main request. Repeated explicit
    // compatibility reads may start at zero again; retain one complete pass.
    const w = e.wires.find((w: any) => w.kind === 'main' &&
      JSON.parse(w.body).messages.some((m: any) => m.role === 'tool' && m.tool_call_id === d.call.id));
    assert(w);
    const s = toolText(JSON.parse(w.body), d.call.id);
    const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m);
    const h = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
    assert.equal(h.ref, ref); assert.equal(h.offset, d.call.args.offset);
    assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
    if (h.offset !== assembled.length) continue;
    assembled += fragment;
    if (h.nextOffset === null) { assert.equal(assembled.length, h.totalChars); return JSON.parse(assembled); }
  }
  assert.fail('Missing complete actual Main archive pages: ' + ref);
}
const auditorSha256 = sha(await original(fileURLToPath(import.meta.url)));
const decoderHash = sha(await original(values.decoder!)), cases: any[] = [];
for (const path of values.case!) {
  const e = JSON.parse((await original(path)).toString()), owner = e.owner;
  assert.equal(e.version, 'main-playtest-audio-native-v1'); assert.equal(e.paidCalls, 0);
  assert.equal(e.protocolOnly, true); assert.equal(e.gameFidelityAcceptance, false);
  assert.equal(e.semanticSynchronization, 'unverified');
  if (values.current && resolve(values.current) === resolve(path)) for (const source of e.sources) {
    assert(!source.absent); assert.equal(sha(await original(source.path)), source.sha256);
  }
  const localPath = join(e.root, 'agent/local.sqlite'), cloudPath = join(e.root, 'api/server.sqlite');
  await original(localPath); await original(cloudPath);
  const local = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    const n = authenticate(local, owner), list = (kind: string) => rows(cloud, kind, owner);
    const jobs = list('perception-job'), intents = rows(local, 'playtest-audio-observation-intent', owner);
    assert.equal(jobs.length, 4); assert.equal(intents.length, 4);
    assert.equal(JSON.stringify(intents), e.originalIntents);
    const play = rows(local, 'playtest', owner)[0]; assert.equal(rows(local, 'playtest', owner).length, 1);
    assert.equal(play.id, e.playtestId); assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
    const folder = join(e.root, 'agent/playtests', owner, play.id);
    const a = play.audioCapture.samples[0], v = play.videoCapture.samples[0];
    assert.deepEqual(a, e.parent); assert.equal(a.sampleRate, 24000); assert.equal(a.channels, 1);
    assert.equal(a.silent, false); assert.equal(a.acceptance, false);
    for (const m of [a, v]) {
      const { manifestSha256, ...body } = m; assert.equal(digest(body), manifestSha256);
      assert.deepEqual(JSON.parse((await original(join(folder, m.id + '.json'))).toString()), m);
    }
    const captured = await original(join(folder, a.id + '.wav')), actual = wave(captured);
    assert.equal(sha(captured), a.sha256); assert.equal(actual.count, a.frameCount);
    const originalWebm = await original(join(folder, v.id + '.webm'));
    assert.equal(sha(originalWebm), v.webm.sha256);
    const referenceFolder = join(e.root, 'agent/reference-media', sha(owner), e.referenceId);
    const ref = await original(join(referenceFolder, 'original'));
    assert(ref.equals(await original(e.original.path))); assert.equal(sha(ref), e.original.sha256);
    const sealed = wave(await original(join(referenceFolder, 'audio-container-v2/audio.wav')));
    const nativeFrames = JSON.parse((await original(join(referenceFolder, 'audio-container-v2/native-frames.json'))).toString());
    const temp = await newVerificationRun('audit-main-playtest-audio');
    const decode = async (input: string, output: string, reference: boolean) => {
      const args = ['-v', 'error', ...(reference ? ['-copyts'] : []), '-i', input, '-map', '0:a:0', '-vn',
        ...(reference ? ['-af', 'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono']
          : ['-ac', '1', '-ar', '24000']), '-c:a', 'pcm_s16le', output];
      const r = spawnSync(values.decoder!, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
      assert.equal(r.status, 0, r.stderr.toString()); return wave(await readFile(output));
    };
    const nativePath = join(temp, 'native-browser.wav');
    const nativeDecode = spawnSync(values.decoder!, ['-v', 'error', '-copyts', '-i', join(folder, v.id + '.webm'),
      '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr', '-c:a', 'pcm_s16le', nativePath],
    { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(nativeDecode.status, 0, nativeDecode.stderr.toString());
    const native = wave(await readFile(nativePath)), raw = await original(join(folder, v.id + '.audio-source.wav'));
    assert.equal(sha(raw), v.audio.rawPcm.sha256);
    assert(native.data.equals(wave(raw).data));
    assert.equal(native.rate, v.audio.rawPcm.sampleRate); assert.equal(native.channels, v.audio.rawPcm.channels);
    assert((await decode(nativePath, join(temp, 'actual.wav'), false)).data.equals(actual.data));
    assert((await decode(e.original.path, join(temp, 'reference.wav'), true)).data.equals(sealed.data));
    const decodeFrames = (path: string) => {
      const r = spawnSync(values.decoder!, ['-v', 'info', '-copyts', '-i', path, '-map', '0:a:0', '-vn',
        '-af', 'asettb=1/sr,ashowinfo', '-f', 'null', '-'], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
      assert.equal(r.status, 0, r.stderr.toString());
      let firstSample = 0;
      return r.stderr.toString().split('\n').flatMap(line => {
        if (!line.includes('Parsed_ashowinfo_')) return [];
        const m = /\bn:(\d+)\s+pts:(-?\d+).*?\brate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
        if (!m) return [];
        const frameCount = Number(m[4]), row = { ptsSamples: Number(m[2]), firstSample, frameCount };
        firstSample += frameCount; return [row];
      });
    };
    assert.deepEqual(decodeFrames(e.original.path), nativeFrames.frames);
    assert.deepEqual(decodeFrames(join(folder, v.id + '.webm')), v.audio.frames);
    const inputTrace = JSON.parse((await original(join(folder, 'trace.json'))).toString());
    assert.equal(inputTrace.filter((r: any) => r.executed === 'PRESS_KEY').length, 1);
    const chats = e.wires.filter((w: any) => w.kind === 'main'), audioWires = e.wires.filter((w: any) => w.kind === 'audio');
    const usedGateway = new Set<number>(), usedRequests = new Set<string>();
    for (const w of e.wires) { assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply.body), w.reply.sha256); }
    for (const w of chats) {
      const body = JSON.parse(w.body);
      const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
        digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
      assert(request); usedRequests.add(request.id);
      const attempts = n.events.filter(ev => ev.kind === 'model.http_request' && ev.spanId === request.spanId &&
        ev.traceId === request.traceId); assert(attempts.length);
      for (const ev of attempts) {
        const h = n.payload(ev).requestBody;
        const i = e.gateway.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === h.sha256);
        assert(i >= 0); usedGateway.add(i);
        const g = e.gateway[i]; assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), h.bytes);
        const actualBody = JSON.parse(g.body);
        assert.equal(digest([actualBody.messages, actualBody.tools]), digest([body.messages, body.tools]));
      }
      const rejected = n.events.filter(ev => ev.kind === 'model.http_response' &&
        ev.spanId === request.spanId && ev.traceId === request.traceId);
      assert.equal(rejected.length, attempts.length - 1);
      for (const ev of rejected) {
        const r = n.payload(ev);
        assert.equal(r.status, 429); assert.equal(r.body.receipt.submission, 'not_started');
      }
      const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {')).slice(6)).choices[0].delta;
      const finish = n.events.filter(ev => ev.kind === 'model.attempt.finished' &&
        ev.spanId === request.spanId && ev.traceId === request.traceId);
      assert.equal(finish.length, 1);
      for (const call of delta.tool_calls ?? []) {
        const t = n.tool(call.id); assert.equal(t.d.name, call.function.name);
        assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
        assert(n.payload(finish[0]).content.some((p: any) => p.type === 'toolCall' && p.id === call.id &&
          digest(p.arguments) === digest(t.raw.arguments)));
      }
    }
    assert.equal(usedGateway.size, e.gateway.length); assert.equal(usedRequests.size, chats.length);
    const wireFor = (hash: string) => JSON.parse(e.wires.find((w: any) => w.sha256 === hash).body);
    assert.deepEqual(archiveFromWire(e, e.parentFrom.archiveRef).audioCapture.samples[0], a);
    for (const d of e.decisions) {
      const body = wireFor(d.wireSha256);
      for (const i of d.inputs.filter((i: any) => i.textSha256))
        assert.equal(sha(toolText(body, i.callId)), i.textSha256);
      if (!d.call) continue;
      assert.deepEqual(n.tool(d.call.id).raw.arguments, d.call.args);
      if (d.call.name === 'inspect_playtest_capture' && d.call.args.captureKind === 'audio') {
        const p = d.inputs.find((i: any) => i.parent); assert.deepEqual(p.parent, a);
        const s = d.inputs.find((i: any) => i.window); assert(s);
        assert(wireJson(toolText(wireFor(s.wireSha256), s.callId)).selections.some((v: any) => digest(v) === digest(s.window)));
        assert.deepEqual(d.call.args.referenceAudio.window, s.window);
        assert.equal(d.call.args.audioClipId, a.id);
        const i = e.selections.findIndex((v: any) => digest(v.window) === digest(s.window));
        const middle = Math.floor(a.frameCount / e.selections.length);
        assert.deepEqual(d.call.args.audioWindow, { startSample: i * middle,
          endSample: i === e.selections.length - 1 ? a.frameCount : (i + 1) * middle });
      }
      if (d.call.name === 'get_perception_result') {
        const i = d.inputs.find((i: any) => i.jobId); assert.equal(i.jobId, d.call.args.jobId);
        const source = i.archiveRef ? archiveFromWire(e, i.archiveRef)
          : wireJson(toolText(wireFor(i.wireSha256), i.callId));
        assert.equal(source.observation?.id ?? source.id, i.jobId);
      }
      if (d.call.args.audioObservation) {
        const i = d.inputs.find((i: any) => i.observation); assert(i);
        const job = jobs.find(j => j.id === d.call.args.audioObservation.jobId); assert(job);
        const { index: _index, ...o } = i.observation;
        assert.deepEqual(o, job.result.observations[i.observationIndex]);
        assert.equal(d.call.args.audioObservation.observationIndex, i.observationIndex);
      }
    }
    let actualEnd = 0, nativeEnd = 0, referenceEnd = 0;
    const proofs: any[] = [];
    for (const [i, record] of e.observed.filter((o: any) => o.mode === 'initial' && !o.review).entries()) {
      const s = e.selections[i].window.native, job = jobs.find(j => j.id === record.jobId), intent = intents.find(t => t.jobId === job.id);
      assert.equal(job.audioFidelityReview, undefined); assert.equal(job.result.audioFidelityReview, undefined);
      assert.equal(job.status, 'completed'); assert.equal(s.firstSample, nativeEnd);
      const frame = nativeFrames.frames[i]; assert.equal(s.startPtsSample, frame.ptsSamples);
      assert.equal(s.endPtsSample - s.startPtsSample, frame.frameCount);
      nativeEnd += frame.frameCount;
      const from = Math.round(s.firstSample * 24000 / s.sampleRate), to = Math.round(nativeEnd * 24000 / s.sampleRate);
      assert.equal(from, referenceEnd); referenceEnd = to;
      const window = intent.actualAudioWindow; assert.equal(window.window.startSample, actualEnd);
      actualEnd = window.window.endSample;
      const input = list('perception-input').find(p => p.id === job.id).input;
      assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
      const submitted = input.audios.map((p: any) => Buffer.from(p.data, 'base64'));
      assert.deepEqual(job.inputManifest, input.audios.map((p: any, k: number) => ({
        id: p.id, kind: 'audio', sha256: sha(submitted[k]), bytes: submitted[k].length,
        seconds: p.offsetSeconds, durationSeconds: p.durationSeconds, ...(p.clock ? { clock: p.clock } : {}),
      })));
      assert.equal(input.audios[0].offsetSeconds, a.offsetSeconds + window.window.startSample / 24000);
      assert.equal(input.audios[1].offsetSeconds, 0);
      assert.equal(input.audios[1].clock.sourceSha256, e.original.sha256);
      assert(wave(submitted[0]).data.equals(actual.data.subarray(window.window.startSample * 2, actualEnd * 2)));
      assert(wave(submitted[1]).data.equals(sealed.data.subarray(from * 2, to * 2)));
      const paired = intents.find(t => t.audioFidelityReview && digest(t.actualAudioWindow) === digest(window) &&
        digest(t.reference.sample.window) === digest(intent.reference.sample.window)); assert(paired);
      assert.notEqual(paired.jobId, job.id);
      const reviewJob = jobs.find(j => j.id === paired.jobId);
      assert.equal(reviewJob.result.audioFidelityReview.decision, 'faithful');
      const verdict = reviewJob.result.audioFidelityReview;
      assert.deepEqual(verdict.criteria.map((c: any) => c.criterion), ['music', 'effects', 'speech', 'mix', 'timing']);
      for (const c of verdict.criteria) for (const side of ['actual', 'reference']) {
        assert.equal(c.status, 'matched');
        assert.equal(c[side].startSeconds, paired.audioFidelityReview[side].offsetSeconds);
        assert.equal(c[side].endSeconds,
          paired.audioFidelityReview[side].offsetSeconds + paired.audioFidelityReview[side].durationSeconds);
      }
      const reviewInput = list('perception-input').find(p => p.id === paired.jobId).input;
      assert.deepEqual(reviewInput.audios, input.audios);
      for (const j of [job, reviewJob]) {
        const output = list('perception-output').find(p => p.id === j.id);
        assert.equal(sha(output.text), j.outputSha256);
        const w = audioWires.find((w: any) => {
          const b = JSON.parse(w.body), parts = b.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
          const sounds = parts.filter((p: any) => p.type === 'input_audio');
          const ctx = JSON.parse(parts.find((p: any) => p.type === 'text').text);
          return !!ctx.audioFidelityReview === !!j.audioFidelityReview &&
            sounds.every((p: any, k: number) => Buffer.from(p.input_audio.data, 'base64').equals(submitted[k]));
        }); assert(w);
      }
      const pages = record.mappings, mapped = pages.flatMap((p: any) => p.rows);
      assert(mapped.length);
      for (const p of pages) {
        assert.equal(p.acceptance, false); assert.equal(p.semanticSynchronization, 'unverified');
        assert.equal(p.modelTimingAccuracy, 'unknown');
      }
      const originalMapping = text(n.tool(e.decisions.find((d: any) => d.call?.args.audioObservation?.jobId === job.id).call.id).raw.result.content);
      assert.equal(JSON.parse(originalMapping).perception.id, job.id);
      let mappedEnd = window.window.startSample;
      for (const row of mapped) {
        const f = v.audio.frames[row.frameIndex];
        const ms = Math.round(f.firstSample * 24000 / v.audio.rawPcm.sampleRate);
        const me = Math.min(actual.count, Math.round((f.firstSample + f.frameCount) * 24000 / v.audio.rawPcm.sampleRate));
        const start = Math.max(ms, window.window.startSample), end = Math.min(me, actualEnd);
        assert.equal(row.modelStartSample, mappedEnd); mappedEnd = row.modelEndSample;
        assert.equal(row.modelStartSample, start); assert.equal(row.modelEndSample, end);
        const rawStart = Math.max(f.firstSample, Math.min(f.firstSample + f.frameCount - 1,
          Math.floor(start * v.audio.rawPcm.sampleRate / 24000)));
        const rawEnd = Math.min(f.firstSample + f.frameCount, Math.ceil(end * v.audio.rawPcm.sampleRate / 24000));
        assert.equal(row.ptsStartSample, f.ptsSamples + rawStart - f.firstSample);
        assert.equal(row.ptsEndSample, f.ptsSamples + rawEnd - f.firstSample);
        assert.equal(row.seconds, row.ptsStartSample / v.audio.rawPcm.sampleRate);
        assert.equal(row.endSeconds, row.ptsEndSample / v.audio.rawPcm.sampleRate);
      }
      assert.equal(mappedEnd, actualEnd);
      proofs.push({ ordinaryJob: job.id, independentReviewJob: reviewJob.id,
        actualWindow: window.window, referenceWindow: e.selections[i].window, mappedRows: mapped.length,
        archiveReads: record.archiveReads,
        referenceMappedRows: record.referenceMappings?.reduce((n: number, p: any) => n + p.rows.length, 0) ?? 0 });
    }
    assert.equal(actualEnd, actual.count); assert.equal(referenceEnd, sealed.count);
    assert.equal(nativeEnd, nativeFrames.frames.reduce((n: number, f: any) => n + f.frameCount, 0));
    for (const record of e.observed) {
      const job = jobs.find(j => j.id === record.jobId); assert(job);
      const response = record.archiveReads ? archiveFromWire(e,
        n.tool(record.resultCallId).raw.arguments.ref)
        : wireJson(toolText(wireFor(record.wireSha256), record.resultCallId));
      assert.equal(response.id, job.id); assert.equal(response.status, 'completed');
      const facts = response.result; assert(facts);
      for (const [position, o] of record.facts.observations.entries()) {
        const index = o.index ?? position, { index: _index, ...originalObservation } = o;
        assert.deepEqual(originalObservation, job.result.observations[index]);
        assert.deepEqual(o, facts.observations[position]);
      }
      assert.equal(job.sourceVersion, play.sourceSha256);
      assert.equal(job.referenceVersion, e.original.sha256);
      if (values['require-paired-reference'] && !record.review &&
          resolve(values.current ?? '') === resolve(path)) assert(record.referenceMappings?.length);
      if (record.referenceMappings?.length) {
        const intent = intents.find(i => i.jobId === job.id); assert(intent?.reference);
        const sample = intent.reference.sample;
        assert.equal(sample.sourceSha256, e.original.sha256);
        const index = job.result.observations.findIndex((o: any) => o.evidenceId === 'reference-audio');
        assert(index >= 0);
        const o = job.result.observations[index];
        assert.equal(o.startSeconds, 0); assert.equal(o.endSeconds, sample.audio.durationSeconds);
        assert.equal(sample.mappingSha256, digest(sample.segments));
        const expected = sample.segments.map((s: any, segmentIndex: number) => ({
          index: segmentIndex, segmentIndex, modelStartSample: s.firstSample,
          modelEndSample: s.firstSample + s.frameCount, ptsStartSample: s.ptsSamples,
          ptsEndSample: Math.min(s.endPtsSamples, Math.ceil(
            s.ptsSamples + s.frameCount * sample.parent.nativeSampleRate / 24000)),
          seconds: s.ptsSamples / sample.parent.nativeSampleRate,
          endSeconds: Math.min(s.endPtsSamples, Math.ceil(
            s.ptsSamples + s.frameCount * sample.parent.nativeSampleRate / 24000)) / sample.parent.nativeSampleRate,
          deltaFromPreviousSegmentSamples: segmentIndex
            ? s.ptsSamples - sample.segments[segmentIndex - 1].endPtsSamples : null,
        }));
        let offset = 0;
        assert.equal(record.referenceMappingSources?.length, record.referenceMappings.length);
        for (const [pageIndex, p] of record.referenceMappings.entries()) {
          const source = record.referenceMappingSources[pageIndex];
          assert.deepEqual(wireJson(toolText(wireFor(source.wireSha256), source.callId)), p);
          assert.equal(p.version, 'reference-audio-observation-times-v1');
          assert.equal(p.referenceId, e.referenceId); assert.equal(p.sourceSha256, e.original.sha256);
          assert.deepEqual(p.playtest, { id: play.id, audioClipId: a.id, sourceSha256: play.sourceSha256 });
          assert.equal(p.jobId, job.id); assert.equal(p.jobStatus, 'completed');
          assert.equal(p.observationIndex, index); assert.equal(p.observationSha256, digest(o));
          assert.equal(p.mappingSha256, sample.mappingSha256);
          assert.equal(p.clock, 'original-container-pts'); assert.equal(p.inputClock, 'decoded-frame-order');
          assert.equal(p.status, 'mapped'); assert.equal(p.acceptance, false);
          assert.equal(p.semanticSynchronization, 'unverified'); assert.equal(p.modelTimingAccuracy, 'unknown');
          assert.equal(p.offset, offset); assert(p.rows.length);
          assert.deepEqual(p.rows, expected.slice(offset, offset + p.rows.length));
          offset += p.rows.length;
          assert.equal(p.nextOffset, offset < expected.length ? offset : null);
          const call = e.decisions.find((d: any) => d.call?.id === source.callId);
          assert.equal(call?.call.name, 'inspect_playtest_capture');
          assert.deepEqual(call.call.args.audioObservation, { jobId: job.id, observationIndex: index });
          assert.equal(call.call.args.offset, p.offset);
          const originalPage = JSON.parse(text(n.tool(call.call.id).raw.result.content));
          assert.deepEqual(originalPage.rows.slice(0, p.rows.length), p.rows);
          assert.deepEqual(originalPage.parent, sample.parent);
        }
        assert.equal(offset, expected.length);
      }
    }
    assert.equal(audioWires.length, 4); assert.equal(e.apiWires.filter((w: any) => w.method === 'POST').length, 4);
    assert(e.apiWires.filter((w: any) => w.mode !== 'initial').every((w: any) => w.method === 'GET'));
    assert.equal(e.observed.find((o: any) => o.mode === 'restored').jobId, proofs[0].ordinaryJob);
    assert(e.observed.find((o: any) => o.mode === 'archive-audit').archiveReads > 1);
    assert.equal(e.unknownResults.length, 1);
    for (const r of e.unknownResults) {
      const s = toolText(wireFor(r.wireSha256), r.callId);
      assert.equal(r.status, 'unknown'); assert.equal(r.staleFactsVisible, s.includes('fixture-complete-'));
      if (resolve(values.current ?? '') === resolve(path)) assert.equal(r.staleFactsVisible, false);
    }
    cases.push({ path: resolve(path), traceEvents: n.events.length, archives: n.details.length,
      mainRequests: chats.length, gatewayAttempts: usedGateway.size, pairedAudioRequests: audioWires.length,
      actualSamples: actual.count, nativeReferenceSamples: nativeEnd, referenceModelSamples: referenceEnd,
      unknownStaleFactsVisible: e.unknownResults[0].staleFactsVisible,
      referenceSourceMappings: e.observed.reduce((n: number, o: any) => n + (o.referenceMappings?.length ?? 0), 0), proofs });
  } finally { local.close(); cloud.close(); }
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
const result = { version: 'main-playtest-audio-independent-audit-v1', verified: true,
  auditorSha256, decoderSha256: decoderHash, cases, unchangedOriginalFiles: originals.size,
  paidCalls: 0, gameFidelityAcceptance: false, realModelAutonomy: 'unverified', semanticSynchronization: 'unverified' };
await writeFile(values.output!, JSON.stringify(result, null, 2), { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(result));
