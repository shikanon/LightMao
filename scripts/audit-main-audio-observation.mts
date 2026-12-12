import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Builtin-only, read-only audit of original files, SQLite, HTTP and PCM.
// No production selectors, context projector, Store or acceptance helper.
const { values } = parseArgs({ options: {
  case: { type: 'string', multiple: true }, current: { type: 'string', multiple: true }, output: { type: 'string' },
} });
assert(values.case?.length && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
function rows(db: DatabaseSync, kind: string, owner: string): any[] {
  return db.prepare('SELECT id,data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, owner)
    .map(r => { const v = JSON.parse(String(r.data)); assert.equal(v.id, r.id); return v; });
}
function authenticate(db: DatabaseSync, owner: string) {
  const events = rows(db, 'trace-event', owner), heads = rows(db, 'trace-head', owner);
  const payloads = new Map(rows(db, 'trace-payload', owner).map(v => [v.id, v]));
  let authenticated = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e; assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; authenticated++;
      if (e.payloadRef) {
        const p = payloads.get(e.payloadRef); assert(p);
        assert.equal(sha(p.text), p.sha256); assert.equal(e.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(authenticated, events.length);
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
  let format: Buffer | undefined, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(at + 4), chunk = bytes.subarray(at + 8, at + 8 + size);
    assert.equal(chunk.length, size);
    if (bytes.toString('ascii', at, at + 4) === 'fmt ') format = chunk;
    if (bytes.toString('ascii', at, at + 4) === 'data') data = chunk;
    at += 8 + size + size % 2;
  }
  assert(format && data); assert.equal(format.readUInt16LE(2), 1); assert.equal(format.readUInt32LE(4), 24000);
  assert.equal(format.readUInt16LE(14), 16);
  return { data, count: data.length / 2 };
}
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id); assert(m);
  return text(m.content);
}
function wireJson(s: string) {
  for (const line of s.split('\n')) { try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {} }
}
const cases: any[] = [];
await original(fileURLToPath(import.meta.url));
for (const path of values.case!) {
  const e = JSON.parse((await original(path)).toString()), owner = e.ownerId;
  assert.equal(e.protocol, 'main-audio-observation-native-v1'); assert(e.passed);
  assert.deepEqual(e.errors, []); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  const current = values.current?.map(p => resolve(p)).includes(resolve(path)) ?? false;
  if (current) for (const source of e.sourceAtStart) assert.equal(sha(await original(source.path)), source.sha256);
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  assert.equal(sha(await original(e.originalPath)), e.originalSha256);
  assert.equal(sha(await original(e.decoder.path)), e.decoder.sha256);
  const localPath = join(e.root, 'agent/local.sqlite'), cloudPath = join(e.root, 'api/server.sqlite');
  await original(localPath); await original(cloudPath);
  const local = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    const n = authenticate(local, owner), cloudRows = (kind: string) => rows(cloud, kind, owner);
    for (const kind of ['generation', 'playtest', 'goal', 'subagent-task'])
      assert.equal(rows(local, kind, owner).length + cloudRows(kind).length, 0);
    const reference = rows(local, 'reference-media', owner)[0]; assert.equal(reference.id, e.importedId);
    assert.equal(e.referenceId, reference.id); assert.equal(reference.sha256, e.originalSha256);
    const folder = join(e.root, 'agent/reference-media', sha(owner), reference.id);
    assert((await original(join(folder, 'original'))).equals(await original(e.originalPath)));
    const receipt = rows(local, 'reference-audio-timeline', owner)[0], { manifestSha256, ...receiptBody } = receipt;
    assert.equal(digest(receiptBody), manifestSha256);
    assert.deepEqual(JSON.parse((await original(join(folder, 'audio-container-v2/receipt.json'))).toString()), receipt);
    const sealed = await original(join(folder, 'audio-container-v2/audio.wav')), model = wave(sealed);
    assert.equal(sha(sealed), receipt.timeline.pcmSha256); assert.equal(model.count, receipt.timeline.frameCount);
    const saved = JSON.parse((await original(join(folder, 'audio-container-v2/native-frames.json'))).toString());
    const decoded = spawnSync(e.decoder.path, ['-v', 'info', '-copyts', '-i', e.originalPath, '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,ashowinfo', '-f', 'null', '-'], { timeout: 120000, maxBuffer: 128 * 1024 * 1024 });
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    const frames: any[] = []; let firstSample = 0, sr = 0;
    for (const line of decoded.stderr.toString().split('\n')) {
      if (!line.includes('Parsed_ashowinfo_')) continue;
      const m = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\brate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
      if (!m) continue;
      assert.equal(Number(m[1]), frames.length); sr ||= Number(m[3]); assert.equal(Number(m[3]), sr);
      const frameCount = Number(m[4]); frames.push({ ptsSamples: Number(m[2]), firstSample, frameCount }); firstSample += frameCount;
    }
    assert.deepEqual(frames, saved.frames); assert.equal(digest(frames), receipt.timeline.decodedFramesSha256);
    const decodeRoot = await newVerificationRun('audit-main-audio-observation');
    const decodedPath = join(decodeRoot, 'independent.wav');
    const converted = spawnSync(e.decoder.path, ['-v', 'error', '-copyts', '-i', e.originalPath, '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono',
      '-c:a', 'pcm_s16le', decodedPath], { timeout: 120000, maxBuffer: 1024 * 1024 });
    assert.equal(converted.status, 0, converted.stderr.toString());
    assert(wave(await readFile(decodedPath)).data.equals(model.data));
    const selections: any[] = [];
    const starts = frames.flatMap((f, i) => !i || f.ptsSamples - f.firstSample !==
      frames[i - 1].ptsSamples - frames[i - 1].firstSample ? [i] : []); starts.push(frames.length);
    for (const [branch, index] of starts.slice(0, -1).entries()) {
      const first = frames[index], last = frames[starts[branch + 1] - 1], end = last.firstSample + last.frameCount;
      for (let from = first.firstSample; from < end; from += 12 * sr) {
        const to = Math.min(end, from + 12 * sr), pts = first.ptsSamples + from - first.firstSample;
        selections.push({ native: { timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256,
          sampleRate: sr, startPtsSample: pts, endPtsSample: pts + to - from, firstSample: from } });
      }
    }
    assert.deepEqual(e.selections.map((s: any) => s.window), selections);
    const chats = e.wires.filter((w: any) => w.kind === 'main'), audios = e.wires.filter((w: any) => w.kind === 'audio');
    assert.equal(audios.length, selections.length); assert.equal(cloudRows('perception-job').length, selections.length);
    for (const w of e.wires) {
      assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
      assert.equal(sha(w.reply.body), w.reply.sha256); assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    }
    const usedGateway = new Set<number>(), usedRequests = new Set<string>();
    for (const w of chats) {
      const actual = JSON.parse(w.body);
      const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
        digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([actual.messages, actual.tools]));
      assert(request); usedRequests.add(request.id);
      const attempts = n.events.filter(ev => ev.kind === 'model.http_request' &&
        ev.spanId === request.spanId && ev.traceId === request.traceId);
      assert(attempts.length);
      for (const attempt of attempts) {
        const h = n.payload(attempt);
        const index = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === h.requestBody.sha256);
        assert(index >= 0); usedGateway.add(index);
        const g = e.gatewayWires[index], body = JSON.parse(g.body);
        assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes);
        assert.equal(g.bytes, h.requestBody.bytes);
        assert.equal(digest([body.messages, body.tools]), digest([actual.messages, actual.tools]));
      }
      const responses = n.events.filter(ev => ev.kind === 'model.http_response' &&
        ev.spanId === request.spanId && ev.traceId === request.traceId).map(ev => n.payload(ev));
      // Successful streaming responses are recorded as model.response and
      // model.attempt.finished. HTTP response receipts describe rejected
      // attempts; do not invent a 200 HTTP event the native trace never emits.
      assert.equal(responses.length, attempts.length - 1);
      for (const r of responses) {
        assert.equal(r.status, 429); assert.equal(r.body.receipt.submission, 'not_started');
      }
      const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {'))!.slice(6)).choices[0].delta;
      const finished = n.events.filter(ev => ev.kind === 'model.attempt.finished' &&
        ev.spanId === request.spanId && ev.traceId === request.traceId);
      assert.equal(finished.length, 1); const completed = n.payload(finished[0]);
      for (const c of delta.tool_calls ?? []) {
        const t = n.tool(c.id); assert.equal(t.d.name, c.function.name);
        assert.deepEqual(t.raw.arguments, JSON.parse(c.function.arguments));
        assert(completed.content.some((p: any) => p.type === 'toolCall' && p.id === c.id &&
          p.name === c.function.name && digest(p.arguments) === digest(t.raw.arguments)));
      }
      if (delta.content) assert(completed.content.some((p: any) => p.type === 'text' && p.text === delta.content));
    }
    assert.equal(usedGateway.size, e.gatewayWires.length);
    assert.equal(usedRequests.size, chats.length);
    const wireFor = (hash: string) => JSON.parse(e.wires.find((w: any) => w.sha256 === hash).body);
    for (const d of e.decisions) {
      const body = wireFor(d.wireSha256);
      for (const i of d.inputs.filter((i: any) => i.textSha256)) assert.equal(sha(toolText(body, i.callId)), i.textSha256);
      if (!d.call) continue;
      assert.deepEqual(n.tool(d.call.id).raw.arguments, d.call.args);
      if (d.call.name === 'analyze_reference') {
        const s = d.inputs.find((i: any) => i.window); assert(s);
        const page = wireJson(toolText(wireFor(s.wireSha256), s.callId));
        assert(page.selections.some((window: any) => digest(window) === digest(d.call.args.audioWindow)));
      }
      if (d.call.name === 'get_perception_result') {
        const i = d.inputs.find((i: any) => i.jobId); assert.equal(i?.jobId, d.call.args.jobId);
        if (i.wireSha256) {
          const s = toolText(wireFor(i.wireSha256), i.callId), p = wireJson(s);
          assert.equal(p?.id ?? /任务 ([a-f0-9-]{36}) ·/u.exec(s)?.[1], i.jobId);
        }
      }
      if (d.call.args.audioObservation) {
        const i = d.inputs.find((i: any) => i.observation); assert(i);
        const job = cloudRows('perception-job').find(j => j.id === i.jobId); assert(job);
        const { index: _index, ...observation } = i.observation;
        assert.deepEqual(observation, job.result.observations[i.observationIndex]);
        assert.deepEqual(d.call.args.audioObservation, { jobId: i.jobId, observationIndex: i.observationIndex });
      }
    }
    let nativeEnd = 0, pcmEnd = 0;
    const proofs: any[] = [];
    for (const [i, selection] of selections.entries()) {
      const record = e.records.find((r: any) => r.mode === 'initial' && digest(r.selection.window) === digest(selection)); assert(record);
      const intent = rows(local, 'reference-window-observation-intent', owner).find(r => r.jobId === record.jobId); assert(intent);
      const job = cloudRows('perception-job').find(j => j.id === record.jobId); assert(job);
      assert.equal(job.status, 'completed'); assert.equal(job.sourceVersion, reference.sha256);
      assert.deepEqual(intent.sample.window, selection); assert.equal(intent.sample.segments.length, 1);
      assert.equal(selection.native.firstSample, nativeEnd);
      nativeEnd += selection.native.endPtsSample - selection.native.startPtsSample;
      const from = Math.min(model.count, Math.round(selection.native.firstSample * 24000 / sr));
      const to = Math.min(model.count, Math.round(nativeEnd * 24000 / sr));
      assert.equal(from, pcmEnd); pcmEnd = to;
      const input = cloudRows('perception-input').find(r => r.id === job.id).input;
      assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
      const submitted = Buffer.from(input.audios[0].data, 'base64'), wav = wave(submitted);
      assert(wav.data.equals(model.data.subarray(from * 2, to * 2)));
      assert.equal(sha(submitted), intent.sample.audio.sha256); assert.equal(wav.count, to - from);
      const w = audios[i], body = JSON.parse(w.body), part = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
        .find((p: any) => p.type === 'input_audio');
      assert(submitted.equals(Buffer.from(part.input_audio.data, 'base64')));
      const output = cloudRows('perception-output').find(r => r.id === job.id); assert.equal(sha(output.text), job.outputSha256);
      assert.equal(output.text, JSON.parse(w.reply.body).choices[0].message.content);
      let peak = -1, peakIndex = 0;
      for (let sample = 0; sample < wav.count; sample++) {
        const value = Math.abs(wav.data.readInt16LE(sample * 2)); if (value > peak) { peak = value; peakIndex = sample; }
      }
      assert.equal(job.result.observations[0].startSeconds, peakIndex / 24000);
      assert.equal(job.result.observations[1].endSeconds, wav.count / 24000);
      for (const [index, mapping] of record.mappings.entries()) {
        assert.equal(mapping.acceptance, false); assert.equal(mapping.modelTimingAccuracy, 'unknown');
        assert.equal(mapping.timing.kind, index ? 'interval' : 'point');
        const start = selection.native.startPtsSample + (index ? 0 : peakIndex * sr / 24000);
        assert.equal(mapping.rows[0].ptsStartSample, index ? Math.floor(start) : Math.round(start));
        assert.equal(mapping.rows[0].ptsEndSample, index ? selection.native.endPtsSample : Math.round(start));
      }
      proofs.push({ jobId: job.id, nativeSamples: nativeEnd - selection.native.firstSample, pcmSamples: wav.count,
        archiveReads: record.archiveReads, mappingRows: record.mappings.length });
    }
    assert.equal(nativeEnd, firstSample); assert.equal(pcmEnd, model.count);
    const restart = e.records.find((r: any) => r.mode === 'restart');
    assert(restart); assert.equal(restart.jobId, e.records[0].jobId);
    assert(e.apiWires.filter((w: any) => w.mode !== 'initial').every((w: any) => w.method === 'GET'));
    assert.equal(e.apiWires.filter((w: any) => w.method === 'POST').length, selections.length);
    const unknown = e.decisions.filter((d: any) => d.mode === 'unknown');
    if (unknown.length) {
      let stateReads = 0, unmapped = 0;
      for (const d of unknown) for (const i of d.inputs.filter((i: any) => i.textSha256)) {
        const tool = n.tool(i.callId), s = toolText(wireFor(d.wireSha256), i.callId), page = wireJson(s);
        if (tool.d.name === 'get_perception_result') {
          assert.equal(page.status, 'unknown'); assert.equal(page.result, undefined);
          assert(!s.includes('fixture-pcm-peak-point')); stateReads++;
        }
        if (tool.raw.arguments.audioObservation) {
          assert.equal(page.status, 'unmapped'); assert.deepEqual(page.rows, []); unmapped++;
        }
      }
      assert.equal(stateReads, 1); assert.equal(unmapped, 1);
      assert(e.apiWires.filter((w: any) => w.mode === 'unknown').every((w: any) => JSON.parse(w.response).status === 'unknown'));
    }
    let pagedArchive = 0;
    for (const d of e.decisions.filter((d: any) => d.mode === 'archive-audit')) {
      if (d.call?.name !== 'read_tool_result') continue;
      const t = n.tool(d.call.id), source = n.details.find(s => s.id === t.raw.arguments.ref); assert(source);
      const sourceText = text(n.tool(source.toolCallId).raw.result.content), s = text(t.raw.result.content);
      const match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(match);
      const header = JSON.parse(match[0]), fragment = s.slice(match.index + match[0].length + 1);
      assert.equal(header.offset, d.call.args.offset); assert.equal(header.textSha256, sha(sourceText));
      assert.equal(fragment, sourceText.slice(header.offset, header.offset + d.call.args.limit));
      assert.equal(header.nextOffset, header.offset + fragment.length < sourceText.length ? header.offset + fragment.length : null);
      const before = e.wires.slice(0, e.wires.findIndex((w: any) => w.sha256 === d.wireSha256) + 1)
        .filter((w: any) => w.kind === 'main').flatMap((w: any) => JSON.parse(w.body).messages)
        .filter((m: any) => m.role === 'tool').map((m: any) => text(m.content));
      if (!header.offset) assert(before.some((s: string) => s.includes('详情引用 ' + header.ref)));
      else assert(before.some((s: string) => {
        const h = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s);
        if (!h) return false; const p = JSON.parse(h[0]);
        return p.ref === header.ref && p.nextOffset === header.offset && p.textSha256 === header.textSha256;
      }), 'Every continuation offset must come from an actual page already received by Main');
      pagedArchive++;
    }
    if (current) assert(pagedArchive > 1);
    cases.push({ path: resolve(path), kind: e.kind, currentSourceAuthenticated: current,
      traces: n.events.length, archives: n.details.length,
      mainRequests: chats.length, audioRequests: audios.length, selections: selections.length,
      originalNativeSamples: firstSample, originalModelSamples: model.count, proofs,
      wholeFrameOrderSubmitted: true, nativeRestartReusesOriginal: true,
      unknownStateReadWithoutStaleObservations: unknown.length > 0, originalArchivePages: pagedArchive });
  } finally { local.close(); cloud.close(); }
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
await writeFile(values.output!, JSON.stringify({
  protocol: 'main-audio-observation-independent-audit-v1', verified: true, cases,
  originalsUnchanged: true, originalFiles: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  paidCalls: 0, semantics: 'explicit-unbilled-pcm-measurement-fixture',
  semanticSynchronization: 'unverified', fullGoalComplete: false, grantsAcceptance: false,
}, null, 2));
console.log('Independent Main audio observation audit: ' + resolve(values.output!));
