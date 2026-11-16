// Builtin-only read-only audit: no production controller, mapper, formatter,
// Store, Agent, media wrapper or model is imported or invoked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { source: { type: 'string' }, built: { type: 'string' },
  log: { type: 'string' }, decoder: { type: 'string' }, output: { type: 'string' } } });
assert(values.source && values.built && values.log && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function read(path: string) {
  path = resolve(path); const bytes = await readFile(path), old = originals.get(path);
  if (old) assert.equal(sha(bytes), old.sha256);
  else originals.set(path, { path, sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const json = async (path: string) => JSON.parse((await read(path)).toString());
const text = (v: any): string => typeof v === 'string' ? v : v.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
async function records(path: string, owner: string) {
  await read(path); assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const db = new DatabaseSync(path, { readOnly: true }); let entries: any[];
  try { entries = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
    .map((r: any) => ({ ...r, value: JSON.parse(r.data) })); } finally { db.close(); }
  const list = (kind: string) => entries.filter(e => e.kind === kind).map(e => e.value);
  const get = (kind: string, id: string) => {
    const found = entries.filter(e => e.kind === kind && e.id === id); assert.equal(found.length, 1, kind + ':' + id); return found[0].value;
  };
  const events = list('trace-event'), details = list('tool-detail');
  const payload = (e: any) => {
    const p = get('trace-payload', e.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, e.payloadSha256); return JSON.parse(p.text);
  };
  let count = 0;
  for (const h of list('trace-head')) {
    const chain = events.filter(e => e.traceId === h.id).sort((a, b) => a.sequence - b.sequence); let previous = '';
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e; assert.equal(digest(body), hash);
      assert.equal(e.previousHash, previous); assert.equal(e.sequence, i + 1); previous = hash; count++;
      if (e.payloadRef) payload(e);
    }
    assert.equal(h.sequence, chain.length); assert.equal(h.lastHash, previous);
  }
  assert.equal(count, events.length);
  const tool = (callId: string) => {
    const d = details.find(d => d.toolCallId === callId); assert(d);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const p = get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    const terminal = events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id);
    assert.equal(terminal.length, 1); const raw = JSON.parse(p.text);
    return { d, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.toolCallId);
  return { list, get, events, details, payload, tool };
}
function wav(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  let rate = 0, channels = 0, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const n = bytes.readUInt32LE(at + 4), start = at + 8; assert(start + n <= bytes.length);
    const tag = bytes.toString('ascii', at, at + 4);
    if (tag === 'fmt ') {
      assert.equal(bytes.readUInt16LE(start), 1); assert.equal(bytes.readUInt16LE(start + 14), 16);
      channels = bytes.readUInt16LE(start + 2); rate = bytes.readUInt32LE(start + 4);
    }
    if (tag === 'data') { assert(!data); data = bytes.subarray(start, start + n); }
    at = start + n + n % 2;
  }
  assert(data && channels && rate); return { rate, channels, data, count: data.length / channels / 2 };
}
const decoder = resolve(values.decoder!), decodes: any[] = [];
await read(decoder); await read(new URL(import.meta.url).pathname);
function decode(path: string, args: string[]) {
  const command = ['-nostdin', '-hide_banner', '-copyts', '-i', path, ...args];
  const r = spawnSync(decoder, command, { timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr.toString().slice(-2000));
  const log = r.stderr.toString();
  decodes.push({ path, command, outputBytes: r.stdout.length, outputSha256: sha(r.stdout), logSha256: sha(log) });
  return { bytes: r.stdout, log };
}
function videoPts(path: string) {
  const { log } = decode(path, ['-map', '0:v:0', '-an', '-vf', 'showinfo', '-vsync', '0', '-f', 'null', '/dev/null']);
  const bases = [...log.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)];
  assert(bases.length); assert.equal(new Set(bases.map(m => m[1] + '/' + m[2])).size, 1);
  const frames = [...log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+/g)];
  assert(frames.length);
  return frames.map((m, i) => { assert.equal(Number(m[1]), i); return Number(m[2]) * Number(bases[0][1]) / Number(bases[0][2]); });
}
function audioPts(path: string, model = false) {
  const filter = 'asettb=1/sr,ashowinfo' + (model ? ',asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono' : '');
  const { bytes, log } = decode(path, ['-map', '0:a:0', '-vn', '-af', filter, '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']);
  let firstSample = 0, sampleRate = 0;
  const frames = [...log.matchAll(/Parsed_ashowinfo_\d+[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\brate:(\d+)\s+nb_samples:(\d+)/g)]
    .map((m, i) => {
      assert.equal(Number(m[1]), i); if (sampleRate) assert.equal(Number(m[3]), sampleRate); else sampleRate = Number(m[3]);
      const f = { ptsSamples: Number(m[2]), firstSample, frameCount: Number(m[4]) }; firstSample += f.frameCount; return f;
    });
  assert(frames.length && sampleRate); return { bytes, frames, sampleRate };
}
function rows(pages: any[]) {
  let offset = 0; const all: any[] = [];
  for (const [i, p] of pages.entries()) {
    assert.equal(p.offset, offset); p.rows.forEach((r: any, j: number) => assert.equal(r.index, offset + j));
    all.push(...p.rows); offset = all.length;
    assert.equal(p.nextOffset, offset < p.total ? offset : null);
    assert.equal(p.nextOffset === null, i === pages.length - 1);
  }
  assert.equal(offset, pages[0].total); return all;
}
const testLog = (await read(values.log!)).toString();
for (const [key, n] of [['tests', 2], ['pass', 2], ['fail', 0], ['cancelled', 0], ['skipped', 0]] as const)
  assert(new RegExp(`(?:^|\\n)ℹ ${key} ${n}(?:\\n|$)`).test(testLog), key);
const cases: any[] = [];
for (const [runtime, path] of [['source', values.source!], ['built', values.built!]] as const) {
  const e = await json(path); assert.equal(e.runtime, runtime); assert(e.passed); assert.deepEqual(e.errors, []);
  assert(testLog.includes('Paired event Main evidence: ' + path));
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd); assert.deepEqual(e.savedBefore, e.savedAfter);
  for (const p of e.sourceAtStart) assert.equal(sha(await read(p.path)), p.sha256);
  for (const p of e.savedBefore.files) { const b = await read(p.path); assert.equal(sha(b), p.sha256); assert.equal(b.length, p.bytes); }
  const local = await records(join(e.root, 'agent/local.sqlite'), e.owner), cloud = await records(join(e.root, 'api/server.sqlite'), e.owner);
  const jobs = cloud.list('perception-job'); assert.equal(jobs.length, 2);
  assert.equal(local.list('playtest').length, 1); assert.equal(cloud.list('generation').length, 0);
  assert.equal(local.list('agent-goal').length, 0); assert.equal(local.list('subagent-task').length, 0);
  for (const saved of e.savedAfter.records) assert.deepEqual(local.list(saved.kind), saved.records);
  assert.deepEqual(e.readExecutions, []); assert(e.sourceReadExecutions.length > 0);
  assert(e.sourceReadExecutions.every((p: any) => p.binary.endsWith('/node') && p.args.length === 0));
  const mediaReads = e.effects.slice(e.readOffset).filter((p: any) => p.url.startsWith('/api/perception/'));
  const firstBoundary = e.boundaries[0].effects.length;
  assert(firstBoundary > 0);
  assert.deepEqual(mediaReads.slice(0, 2), [
    { method: 'GET', url: '/api/perception/' + e.videoJob.id }, { method: 'GET', url: '/api/perception/' + e.audioJob.id },
  ]);
  assert(mediaReads.every((p: any) => p.method === 'GET'));
  for (const b of e.boundaries) assert(b.effects.every((p: any) => p.method === 'GET'));
  assert.equal(e.boundaries.find((b: any) => b.name === 'wrong-reference').effects.length, 0);
  assert.equal(e.boundaries.find((b: any) => b.name === 'video-seal-changed-before-get').effects.length, 0);
  assert.equal(e.boundaries.find((b: any) => b.name === 'current-source-changed').effects.length, 0);
  assert.equal(e.boundaries.find((b: any) => b.name === 'first-video-seal-changed-during-audio-get').effects.length, 2);
  const unknown = e.boundaries.find((b: any) => b.name === 'unknown-audio').result;
  assert.equal(unknown.status, 'unavailable');
  for (const kind of ['actualAudio', 'referenceAudio']) {
    assert(!unknown.observations[kind].observation); assert.deepEqual(unknown.observations[kind].unknowns, []);
    assert.deepEqual(rows(unknown.mappingPages[kind]), []);
  }
  const usedRequests = new Set<string>(), usedGateways = new Set<number>();
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply.body), w.reply.sha256);
    const body = JSON.parse(w.body);
    const request = local.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
      digest([local.payload(ev).messages, local.payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(request); usedRequests.add(request.id);
    for (const ev of local.events.filter(ev => ev.kind === 'model.http_request' && ev.traceId === request.traceId && ev.spanId === request.spanId)) {
      const p = local.payload(ev).requestBody;
      const i = e.gatewayWires.findIndex((g: any, i: number) => !usedGateways.has(i) && g.sha256 === p.sha256);
      assert(i >= 0); usedGateways.add(i); const g = e.gatewayWires[i];
      assert.equal(sha(g.body), g.sha256); assert.equal(Buffer.byteLength(g.body), g.bytes); assert.equal(g.bytes, p.bytes);
      const gateway = JSON.parse(g.body); assert.equal(digest([gateway.messages, gateway.tools]), digest([body.messages, body.tools]));
    }
    const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {'))!.slice(6)).choices[0].delta;
    for (const call of delta.tool_calls ?? []) {
      const t = local.tool(call.id); assert.equal(t.d.name, call.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments)); assert.equal(t.d.isError, false);
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateways.size, e.gatewayWires.length);
  for (const a of e.archives) {
    const d = local.details.find(d => d.id === a.ref); assert(d); const t = local.tool(d.toolCallId);
    assert.equal(sha(t.result), a.sha256); assert.deepEqual(JSON.parse(t.result), a.value);
    let assembled = '', complete = false;
    for (const w of e.wires) for (const m of JSON.parse(w.body).messages.filter((m: any) => m.role === 'tool')) {
      const s = text(m.content), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s);
      if (!match) continue; const h = JSON.parse(match[0]);
      if (h.ref !== a.ref || h.offset !== assembled.length || complete) continue;
      const fragment = s.slice(match.index + match[0].length + 1);
      assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset); assembled += fragment;
      complete = h.nextOffset === null;
    }
    assert(complete); assert.equal(assembled, t.result);
  }
  for (const j of jobs) {
    const input = cloud.get('perception-input', j.id).input, output = cloud.get('perception-output', j.id);
    assert.equal(digest({ ...input, requestId: undefined }), j.inputSha256); assert.equal(sha(output.text), j.outputSha256);
    const normalized = JSON.parse(output.text);
    for (const o of normalized.observations) if (o.timeBasis === 'clip-relative') {
      const clip = j.inputManifest.find((m: any) => m.id === o.evidenceId); assert(clip);
      if (o.startSeconds !== undefined) o.startSeconds += clip.seconds;
      if (o.endSeconds !== undefined) o.endSeconds += clip.seconds;
      o.timeBasis = 'source-absolute';
    }
    assert.deepEqual(normalized, j.result);
    const request = cloud.get('perception-request', j.id), response = cloud.get('perception-response', j.id);
    const { sha256: rh, ...rb } = request, { sha256: sh, ...sb } = response;
    assert.equal(digest(rb), rh); assert.equal(digest(sb), sh); assert.equal(response.requestArchiveSha256, rh);
    const wire = e.perceptions.find((w: any) => w.sha256 === request.requestBodySha256); assert(wire);
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply.body), wire.reply.sha256);
    assert.equal(JSON.parse(wire.reply.body).choices[0].message.content, output.text);
  }
  const p = e.packet, { inventorySha256, ...packetBody } = p;
  assert.equal(digest(packetBody), inventorySha256); assert.equal(p.acceptance, false);
  assert.equal(p.eventIdentity, 'unknown'); assert.equal(p.clockAlignment, 'unverified'); assert.equal(p.semanticSynchronization, 'unverified');
  assert.equal('mappedDeltaRangeSeconds' in p, false);
  const play = local.get('playtest', e.played.id), video = play.videoCapture.samples[0], audio = play.audioCapture.samples[0];
  assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
  const folder = join(e.root, 'agent/playtests', e.owner, play.id), parentPath = join(folder, video.id + '.webm');
  const parent = await read(parentPath), rawAudio = wav(await read(join(folder, video.id + '.audio-source.wav')));
  const modelAudio = wav(await read(join(folder, audio.id + '.wav')));
  assert.equal(sha(parent), video.webm.sha256);
  const actualPts = videoPts(parentPath), actualAudio = audioPts(parentPath);
  assert.deepEqual(actualPts, video.timeline.frameSeconds); assert.deepEqual(actualAudio.frames, video.audio.frames);
  assert(actualAudio.bytes.equals(rawAudio.data));
  const actualModel = decode(join(folder, video.id + '.audio-source.wav'), ['-map', '0:a:0', '-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1']);
  assert(actualModel.bytes.equals(modelAudio.data));
  const refFolder = join(e.root, 'agent/reference-media', sha(e.owner), e.reference.id), originalPath = join(refFolder, 'original');
  assert.equal(sha(await read(originalPath)), e.reference.sha256);
  assert.equal(e.reference.sha256, sha(await read('examples/游戏录屏.mp4')));
  const originalPts = videoPts(originalPath), originalAudio = audioPts(originalPath), originalModel = audioPts(originalPath, true);
  const receipt = await json(join(refFolder, 'audio-container-v2/receipt.json'));
  const frames = await json(join(refFolder, 'audio-container-v2/native-frames.json'));
  assert.deepEqual(frames.frames, originalAudio.frames); assert.equal(digest(originalAudio.frames), receipt.timeline.decodedFramesSha256);
  const referencePcm = wav(await read(join(refFolder, 'audio-container-v2/audio.wav')));
  assert(originalModel.bytes.equals(referencePcm.data));
  const vi = local.list('video-observation-intent').find(i => i.jobId === e.videoJob.id);
  const ai = local.list('playtest-audio-observation-intent').find(i => i.jobId === e.audioJob.id); assert(vi && ai);
  const videoInput = cloud.get('perception-input', e.videoJob.id).input;
  const audioInput = cloud.get('perception-input', e.audioJob.id).input;
  let totalRows = 0;
  for (const kind of ['actualVideo', 'referenceVideo', 'actualAudio', 'referenceAudio']) {
    const b = p.observations[kind], pages = p.mappingPages[kind], rr = rows(pages);
    assert.equal(b.mappingPagesSha256, digest(pages)); assert.equal(b.rowCount, rr.length); totalRows += rr.length;
    const job = kind.endsWith('Video') ? e.videoJob : e.audioJob;
    assert.deepEqual(b.observation, job.result.observations[b.observationIndex]);
    assert.equal(b.observationIndex, job.result.observations.findIndex((o: any) => o.evidenceId === b.evidenceId && o.text === 'Unpaid selected ' + b.evidenceId));
    assert(b.observationIndex > 0); assert.equal(b.observationSha256, digest(b.observation)); assert.deepEqual(b.unknowns, job.result.unknowns);
    if (kind.endsWith('Video')) {
      const actual = kind === 'actualVideo', manifest = actual ? vi.windowManifestSha256 : vi.referenceWindowManifestSha256;
      let seal: any, stem = '';
      for (const f of e.savedBefore.files.filter((f: any) => f.path.endsWith('.json') && f.path.includes('/video-observations/'))) {
        const j = await json(f.path); if (j.manifestSha256 === manifest) { seal = j; stem = f.path.slice(0, -5); }
      }
      assert(seal); const { manifestSha256, ...sealBody } = seal; assert.equal(digest(sealBody), manifestSha256);
      const input = videoInput.videos.find((c: any) => c.id === b.evidenceId); assert(input);
      assert.equal(sha(Buffer.from(input.data, 'base64')), sha(await read(stem + '.mp4')));
      const pts = videoPts(stem + '.mp4');
      pts.forEach((t, i) => assert(Math.abs(t - seal.mp4.frameSeconds[i]) < .00002));
      const selected = (actual ? actualPts : originalPts).filter(t => t >= seal.window.startSeconds - 1e-9 &&
        t < seal.window.startSeconds + seal.window.durationSeconds - 1e-9);
      assert.deepEqual(selected, seal.sourceFrameSeconds);
      const expected = selected.filter(t => t >= b.observation.startSeconds - 1e-9 && t < b.observation.endSeconds - 1e-9);
      assert.deepEqual(rr.map((r: any) => r.sourceSeconds), expected);
    } else if (kind === 'actualAudio') {
      const input = wav(Buffer.from(audioInput.audios.find((a: any) => a.id === 'actual-audio').data, 'base64'));
      const window = ai.actualAudioWindow.window;
      assert(input.data.equals(modelAudio.data.subarray(window.startSample * 2, window.endSample * 2)));
      const from = Math.round((b.observation.startSeconds - audio.offsetSeconds) * 24000), to = Math.round((b.observation.endSeconds - audio.offsetSeconds) * 24000);
      const expected = actualAudio.frames.flatMap((f, frameIndex) => {
        const start = Math.round(f.firstSample * 24000 / actualAudio.sampleRate), end = Math.round((f.firstSample + f.frameCount) * 24000 / actualAudio.sampleRate);
        if (from >= end || to <= start) return [];
        const s = Math.max(from, start), t = Math.min(to, end);
        return [{ frameIndex, seconds: (f.ptsSamples + Math.floor(s * actualAudio.sampleRate / 24000) - f.firstSample) / actualAudio.sampleRate,
          endSeconds: (f.ptsSamples + Math.ceil(t * actualAudio.sampleRate / 24000) - f.firstSample) / actualAudio.sampleRate }];
      });
      assert.deepEqual(rr.map((r: any) => ({ frameIndex: r.frameIndex, seconds: r.seconds, endSeconds: r.endSeconds })), expected);
    } else {
      const sample = ai.reference.sample, input = wav(Buffer.from(audioInput.audios.find((a: any) => a.id === 'reference-audio').data, 'base64'));
      const sr = originalAudio.sampleRate, from = Math.round(b.observation.startSeconds * 24000), to = Math.round(b.observation.endSeconds * 24000);
      assert.equal(sample.pipelineVersion, 'reference-audio-window-v2');
      const first = Math.ceil(Math.round(sample.window.startSeconds * 1000) * sr / 1000);
      const last = Math.ceil(Math.round((sample.window.startSeconds + sample.window.durationSeconds) * 1000) * sr / 1000);
      const selectedNative: any[] = [];
      for (const f of originalAudio.frames) {
        const start = Math.max(first, f.ptsSamples), end = Math.min(last, f.ptsSamples + f.frameCount);
        if (start >= end) continue;
        const rawStart = f.firstSample + start - f.ptsSamples, rawEnd = rawStart + end - start;
        const modelStart = Math.min(referencePcm.count, Math.round(rawStart * 24000 / sr));
        const modelEnd = Math.min(referencePcm.count, Math.round(rawEnd * 24000 / sr));
        if (modelStart >= modelEnd) continue;
        const previous = selectedNative.at(-1);
        if (previous && previous.modelEnd === modelStart && previous.ptsEnd === start) {
          previous.rawEnd = rawEnd; previous.ptsEnd = end; previous.modelEnd = modelEnd;
        } else selectedNative.push({ rawStart, rawEnd, pts: start, ptsEnd: end, modelStart, modelEnd });
      }
      let cursor = 0;
      const independentSegments = selectedNative.map(s => {
        const row = { firstSample: cursor, frameCount: s.modelEnd - s.modelStart,
          parentStartSample: s.modelStart, parentEndSample: s.modelEnd, ptsSamples: s.pts, endPtsSamples: s.ptsEnd };
        cursor += row.frameCount; return row;
      });
      assert.deepEqual(independentSegments, sample.segments);
      const selected = Buffer.concat(independentSegments.map(s => referencePcm.data.subarray(s.parentStartSample * 2, s.parentEndSample * 2)));
      assert(input.data.equals(selected)); assert.equal(digest(independentSegments), sample.mappingSha256);
      const expected = independentSegments.flatMap((s, segmentIndex: number) => {
        const start = Math.max(from, s.firstSample), end = Math.min(to, s.firstSample + s.frameCount);
        if (start >= end) return [];
        return [{ segmentIndex, seconds: Math.floor(s.ptsSamples + (start - s.firstSample) * sr / 24000) / sr,
          endSeconds: Math.min(s.endPtsSamples, Math.ceil(s.ptsSamples + (end - s.firstSample) * sr / 24000)) / sr }];
      });
      assert.deepEqual(rr.map((r: any) => ({ segmentIndex: r.segmentIndex, seconds: r.seconds, endSeconds: r.endSeconds })), expected);
    }
  }
  assert.equal((await read(join(e.project.root, 'index.html'))).toString(), e.source);
  cases.push({ runtime, root: e.root, ordinaryRuns: e.runs.length, mainRequests: e.wires.length, gatewayAttempts: e.gatewayWires.length,
    traceEvents: local.events.length, archives: local.details.length, sourcePins: e.sourceAtStart.length,
    mediaJobs: jobs.length, snapshotJobGETs: 2, originalRows: totalRows, boundaryCases: e.boundaries.length,
    inventorySha256: p.inventorySha256, originalReferenceSha256: e.reference.sha256, paidCalls: 0, fullGoalComplete: false });
}
for (const p of originals.values()) assert.equal(sha(await readFile(p.path)), p.sha256);
const report = { protocol: 'paired-event-evidence-independent-audit-v1', passed: true, cases, decodes,
  originals: [...originals.values()], independentBuiltinOnly: true, originalBytesUnchanged: true,
  readProcessEvidence: 'Original probe records Node path and empty argv; injected Buffer program digest was not captured. No decoder launch was observed.',
  observationSemantics: 'explicit-unpaid-fixture', eventIdentity: 'unknown', clockAlignment: 'unverified',
  semanticSynchronization: 'unverified', fullGoalComplete: false };
await writeFile(resolve(values.output!), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output: resolve(values.output!), passed: true, cases, originals: originals.size }));
