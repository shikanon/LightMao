import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Builtin-only, read-only audit. No production mapper, context, Store, decoder
// wrapper, provider, game input, task submitter or model is imported or called.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, godot: { type: 'string' }, decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const b = await readFile(path), h = sha(b);
  if (originals.has(path)) assert.equal(h, originals.get(path)); else originals.set(path, h); return b;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
const text = (v: any): string => typeof v === 'string' ? v : v.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
function records(path: string, owner: string) {
  const db = new DatabaseSync(path, { readOnly: true }); db.exec('BEGIN');
  try {
    const entries = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
      .map(r => ({ kind: String(r.kind), id: String(r.id), value: JSON.parse(String(r.data)) }));
    return { list: (kind: string) => entries.filter(r => r.kind === kind).map(r => r.value),
      get: (kind: string, id: string) => { const found = entries.filter(r => r.kind === kind && r.id === id);
        assert.equal(found.length, 1, kind + ':' + id); return found[0].value; } };
  } finally { db.exec('ROLLBACK'); db.close(); }
}
type Records = ReturnType<typeof records>;
function trace(r: Records) {
  const events = r.list('trace-event'), details = r.list('tool-detail');
  const payload = (ev: any) => { const p = r.get('trace-payload', ev.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, ev.payloadSha256); return JSON.parse(p.text); };
  let count = 0;
  for (const h of r.list('trace-head')) {
    const chain = events.filter(e => e.traceId === h.id).sort((a, b) => a.sequence - b.sequence); let previous = '';
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e; assert.equal(digest(body), hash);
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous); previous = hash; count++;
      if (e.payloadRef) payload(e);
    }
    assert.equal(h.sequence, chain.length); assert.equal(h.lastHash, previous);
  }
  assert.equal(count, events.length);
  const tool = (callId: string) => {
    const d = details.find(d => d.toolCallId === callId); assert(d);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const p = r.get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    const terminal = events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id);
    assert.equal(terminal.length, 1); assert.equal(terminal[0].name, d.name);
    const raw = JSON.parse(p.text); return { d, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.toolCallId);
  return { events, details, payload, tool };
}
function pcm(b: Buffer) {
  assert.equal(b.toString('ascii', 0, 4), 'RIFF'); assert.equal(b.toString('ascii', 8, 12), 'WAVE');
  let rate = 0, channels = 0, data: Buffer | undefined;
  for (let at = 12; at + 8 <= b.length;) {
    const n = b.readUInt32LE(at + 4), end = at + 8 + n; assert(end <= b.length);
    const kind = b.toString('ascii', at, at + 4);
    if (kind === 'fmt ') { assert.equal(b.readUInt16LE(at + 8), 1); channels = b.readUInt16LE(at + 10);
      rate = b.readUInt32LE(at + 12); assert.equal(b.readUInt16LE(at + 22), 16); }
    if (kind === 'data') { assert(!data); data = b.subarray(at + 8, end); } at = end + n % 2;
  }
  assert(data && channels && rate); assert.equal(data.length % (channels * 2), 0);
  return { data, rate, channels, frameCount: data.length / (channels * 2) };
}
const decoder = resolve(values.decoder); await original(decoder); await original(fileURLToPath(import.meta.url));
function decode(path: string, args: string[]) {
  const command = ['-y', '-xerror', '-copyts', '-i', path, ...args];
  const r = spawnSync(decoder, command, { timeout: 60000, maxBuffer: 24 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr.toString().slice(-2000));
  return { bytes: r.stdout, log: r.stderr.toString(), command, logSha256: sha(r.stderr) };
}
function deliveredTimes(path: string) {
  const result = decode(path, ['-map', '0:v:0', '-an', '-vf', 'showinfo', '-vsync', '0', '-f', 'null', '/dev/null']);
  return [...result.log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:([.\d-]+)/gu)].map((m, i) => {
    assert.equal(Number(m[1]), i); return Number(m[3]);
  });
}
function verifyVideoWindow(path: string, window: any, originalPts: number[]) {
  const times = deliveredTimes(path); assert.equal(times.length, window.mp4.frameSeconds.length);
  times.forEach((t, i) => assert(Math.abs(t - window.mp4.frameSeconds[i]) < .00002));
  const selected = originalPts.filter(t => t >= window.window.startSeconds - 1e-9 &&
    t < window.window.startSeconds + window.window.durationSeconds - 1e-9);
  assert.equal(selected.length, window.sourceFrameSeconds.length);
  selected.forEach((t, i) => {
    assert(Math.abs(t - window.sourceFrameSeconds[i]) < .00002);
    assert(Math.abs(t - window.offsetSeconds - times[i]) < .00002);
  });
}
function pageRows(pages: any[]) {
  let offset = 0; const rows: any[] = [];
  for (const [i, p] of pages.entries()) {
    assert.equal(p.status, 'mapped'); assert.equal(p.offset, offset);
    p.rows.forEach((r: any, j: number) => assert.equal(r.index, offset + j));
    rows.push(...p.rows); offset = rows.length;
    assert.equal(p.nextOffset, offset < p.total ? offset : null); assert.equal(p.nextOffset === null, i === pages.length - 1);
  }
  assert(pages.length); assert.equal(offset, pages[0].total); return rows;
}
const cases: any[] = [];
for (const [path, enhanced] of [[values.before, false], [values.after, true]] as const) {
  const e = await json(path), owner = e.ownerId;
  assert.equal(e.protocol, 'audiovisual-event-offset-main-native-v1'); assert.equal(e.passed, enhanced);
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.semanticSynchronization, 'unverified');
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (enhanced) for (const s of e.sourceAtStart) assert.equal(sha(await original(s.path)), s.sha256);
  for (const p of ['local.sqlite', 'server.sqlite']) await original(join(e.root, p));
  const local = records(join(e.root, 'local.sqlite'), owner), cloud = records(join(e.root, 'server.sqlite'), owner), n = trace(local);
  assert.equal(local.list('playtest').length, 1); assert.equal(cloud.list('perception-job').length, 2);
  for (const kind of ['generation', 'agent-goal', 'goal-completion-candidate'])
    assert.equal(local.list(kind).length + cloud.list(kind).length, 0);
  const usedRequests = new Set<string>(), usedGateway = new Set<number>();
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); const body = JSON.parse(w.body);
    const request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
      digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(request); usedRequests.add(request.id);
    for (const ev of n.events.filter(ev => ev.kind === 'model.http_request' && ev.spanId === request.spanId && ev.traceId === request.traceId)) {
      const receipt = n.payload(ev).requestBody, index = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === receipt.sha256);
      assert(index >= 0); usedGateway.add(index); const g = e.gatewayWires[index]; assert.equal(sha(g.body), g.sha256);
      assert.equal(g.bytes, Buffer.byteLength(g.body)); assert.equal(g.bytes, receipt.bytes);
      const actual = JSON.parse(g.body); assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
    }
    if (!w.reply) { assert(!enhanced); continue; }
    assert.equal(sha(w.reply.body), w.reply.sha256);
    const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {')).slice(6)).choices[0].delta;
    const finish = n.events.find(ev => ev.kind === 'model.attempt.finished' && ev.spanId === request.spanId && ev.traceId === request.traceId);
    assert(finish);
    for (const call of delta.tool_calls ?? []) {
      const t = n.tool(call.id); assert.equal(t.d.name, call.function.name);
      assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
      assert(n.payload(finish).content.some((p: any) => p.type === 'toolCall' && p.id === call.id && digest(p.arguments) === digest(t.raw.arguments)));
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  for (const a of e.archives) {
    const d = n.details.find(d => d.id === a.ref); assert(d); const value = n.tool(d.toolCallId).result;
    assert.equal(sha(value), a.sha256); assert.deepEqual(JSON.parse(value), a.value);
    let assembled = '', terminal = false;
    for (const w of e.wires) {
      const body = JSON.parse(w.body);
      for (const m of body.messages.filter((m: any) => m.role === 'tool')) {
        const s = text(m.content), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s);
        if (!match) continue; const h = JSON.parse(match[0]); if (h.ref !== a.ref || h.offset !== assembled.length || terminal) continue;
        const fragment = s.slice(match.index + match[0].length + 1); assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
        assembled += fragment; if (h.nextOffset === null) terminal = true;
      }
    }
    assert(terminal); assert.equal(assembled, value, 'Main must read the complete original archive');
  }
  const play = local.get('playtest', e.played.id); assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
  const folder = join(e.root, 'playtests', owner, play.id), v = play.videoCapture.samples[0], a = play.audioCapture.samples[0];
  const parent = await original(join(folder, v.id + '.webm')), raw = await original(join(folder, v.id + '.audio-source.wav'));
  const model = await original(join(folder, a.id + '.wav'));
  assert.equal(sha(parent), v.webm.sha256); assert.equal(sha(raw), v.audio.rawPcm.sha256); assert.equal(sha(model), a.sha256);
  for (const m of [v, a]) { const { manifestSha256, ...body } = m; assert.equal(digest(body), manifestSha256);
    assert.deepEqual(await json(join(folder, m.id + '.json')), m); }
  assert.equal(a.audiovisualParent.containerSha256, sha(parent)); assert.equal(a.audiovisualParent.videoManifestSha256, v.manifestSha256);
  const decoded = decode(join(folder, v.id + '.webm'), ['-map', '0:v:0', '-an', '-vf', 'showinfo', '-vsync', '0', '-f', 'null', '/dev/null',
    '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']);
  assert(decoded.bytes.equals(pcm(raw).data)); const times: number[] = [], frames: any[] = []; let firstSample = 0;
  for (const line of decoded.log.split('\n')) {
    const picture = line.includes('Parsed_showinfo_') && /\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:([.\d-]+)/u.exec(line);
    if (picture) { assert.equal(Number(picture[1]), times.length); times.push(Number(picture[3])); }
    const audioFrame = line.includes('Parsed_ashowinfo_') && /\bn:(\d+)\s+pts:(-?\d+).*?\brate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
    if (audioFrame) { assert.equal(Number(audioFrame[1]), frames.length); assert.equal(Number(audioFrame[3]), 48000);
      const frameCount = Number(audioFrame[4]); frames.push({ ptsSamples: Number(audioFrame[2]), firstSample, frameCount }); firstSample += frameCount; }
  }
  assert.deepEqual(times, v.timeline.frameSeconds); assert.deepEqual(frames, v.audio.frames);
  const resampled = decode(join(folder, v.id + '.audio-source.wav'), ['-map', '0:a:0', '-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1']);
  assert(resampled.bytes.equals(pcm(model).data));
  const inputTrace = await json(join(folder, 'trace.json')); assert.equal(inputTrace.filter((r: any) => r.executed === 'PRESS_KEY').length, 1);
  assert.equal((await original(join(e.project.root, 'index.html'))).toString(), e.source);
  const jobs = cloud.list('perception-job');
  for (const j of jobs) {
    const input = cloud.get('perception-input', j.id).input, output = cloud.get('perception-output', j.id);
    assert.equal(digest({ ...input, requestId: undefined }), j.inputSha256); assert.equal(sha(output.text), j.outputSha256);
    const expectedResult = JSON.parse(output.text);
    for (const observation of expectedResult.observations) {
      if (observation.timeBasis !== 'clip-relative') continue;
      const clip = j.inputManifest.find((m: any) => m.id === observation.evidenceId); assert(clip);
      if (observation.startSeconds !== undefined) observation.startSeconds += clip.seconds;
      if (observation.endSeconds !== undefined) observation.endSeconds += clip.seconds;
      observation.timeBasis = 'source-absolute';
    }
    assert.deepEqual(expectedResult, j.result); assert.equal(j.status, 'completed');
    const requests = cloud.list('perception-request').filter(p => p.jobId === j.id); assert.equal(requests.length, 1);
    const r = requests[0], { sha256, ...rbody } = r; assert.equal(digest(rbody), sha256);
    const w = e.perceptions.find((w: any) => w.sha256 === r.requestBodySha256); assert(w);
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply.body), w.reply.sha256);
    const response = cloud.list('perception-response').find(p => p.jobId === j.id); assert(response);
    const { sha256: responseHash, ...responseBody } = response; assert.equal(digest(responseBody), responseHash);
    assert.equal(response.requestArchiveSha256, r.sha256); assert.equal(response.rawOutput.sha256, j.outputSha256);
    assert.equal(JSON.parse(w.reply.body).choices[0].message.content, output.text);
  }
  const call = e.decisions.find((d: any) => d.call?.args?.eventPair); assert(call);
  const t = n.tool(call.call.id);
  assert.equal(call.call.args.eventPair.video.jobId, e.videoJob.id); assert.equal(call.call.args.eventPair.audio.jobId, e.audioJob.id);
  assert.equal(e.videoIndex, e.videoJob.result.observations.findIndex((o: any) => o.evidenceId === 'actual-video'));
  assert.equal(e.audioIndex, e.audioJob.result.observations.findIndex((o: any) => o.evidenceId === 'actual-audio'));
  let proof: any;
  if (!enhanced) { assert(t.raw.isError); assert(t.result.includes('eventPair') && t.result.includes('unrecognized_keys')); }
  else {
    const p = JSON.parse(t.result), vr = pageRows(p.mappingPages.video), ar = pageRows(p.mappingPages.audio);
    const vi = local.list('video-observation-intent')[0], ai = local.list('playtest-audio-observation-intent')[0];
    assert.equal(vi.jobId, e.videoJob.id); assert.equal(ai.jobId, e.audioJob.id); assert.equal(vi.originalSha256, sha(parent));
    const windowId = digest({ version: 'continuous-video-window-v2', sourceSha256: sha(parent),
      decoderSha256: sha(await original(decoder)), window: vi.window });
    const windowPath = join(e.root, 'video-observations', owner, windowId), window = await json(windowPath + '.json');
    const mp4 = await original(windowPath + '.mp4'); assert.equal(sha(mp4), window.mp4.sha256);
    verifyVideoWindow(windowPath + '.mp4', window, times);
    const { manifestSha256, ...windowBody } = window; assert.equal(digest(windowBody), manifestSha256);
    assert.equal(manifestSha256, vi.windowManifestSha256);
    const vobs = e.videoJob.result.observations[e.videoIndex], aobs = e.audioJob.result.observations[e.audioIndex];
    const selected = window.sourceFrameSeconds.filter((pts: number) => pts >= vobs.startSeconds - 1e-9 && pts < vobs.endSeconds - 1e-9);
    assert.deepEqual(vr.map(r => r.sourceSeconds), selected); assert(selected.every((pts: number) => times.includes(pts)));
    const input = cloud.get('perception-input', e.videoJob.id).input;
    assert.equal(sha(Buffer.from(input.videos[0].data, 'base64')), sha(mp4));
    const audioInput = cloud.get('perception-input', e.audioJob.id).input, ab = Buffer.from(audioInput.audios[0].data, 'base64');
    assert(pcm(ab).data.equals(pcm(model).data.subarray(ai.actualAudioWindow.window.startSample * 2, ai.actualAudioWindow.window.endSample * 2)));
    const from = Math.round((aobs.startSeconds - a.offsetSeconds) * 24000), to = Math.round((aobs.endSeconds - a.offsetSeconds) * 24000);
    const expected = frames.flatMap((f, frameIndex) => {
      const start = f.firstSample / 2, end = (f.firstSample + f.frameCount) / 2;
      if (from >= end || to <= start) return [];
      const s = Math.max(start, from), finish = Math.min(end, to);
      return [{ frameIndex, seconds: (f.ptsSamples + s * 2 - f.firstSample) / 48000,
        endSeconds: (f.ptsSamples + finish * 2 - f.firstSample) / 48000 }];
    });
    assert.deepEqual(ar.map(r => ({ frameIndex: r.frameIndex, seconds: r.seconds, endSeconds: r.endSeconds })), expected);
    const range = [Math.min(...expected.map(r => r.seconds)) - Math.max(...selected),
      Math.max(...expected.map(r => r.endSeconds)) - Math.min(...selected)];
    assert.deepEqual(p.mappedDeltaRangeSeconds, range); assert.deepEqual(e.report.mappedDeltaRangeSeconds, range);
    for (const [kind, job, index] of [['video', e.videoJob, e.videoIndex], ['audio', e.audioJob, e.audioIndex]] as const) {
      assert.deepEqual(p[kind].observation, job.result.observations[index]);
      assert.equal(p[kind].observationSha256, digest(job.result.observations[index]));
      assert.equal(p[kind].mappingSha256, digest(p.mappingPages[kind]));
    }
    assert.equal(p.semanticSynchronization, 'unverified'); assert.equal(p.acceptance, false); assert.equal(p.modelTimingAccuracy, 'unknown');
    assert.deepEqual(e.archives.find((a: any) => a.kind === 'association').value, p);
    proof = { range, deliveredVideoFrames: selected.length, mappedAudioRows: ar.length, originalSegments: p.audio.segments,
      modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false };
  }
  cases.push({ path, enhanced, traceEvents: n.events.length, toolArchives: n.details.length,
    mainRequests: e.wires.length, gatewayAttempts: e.gatewayWires.length, perceptionRequests: jobs.length,
    videoFrames: times.length, audioFrames: frames.length, decodeLogSha256: decoded.logSha256, resampleLogSha256: resampled.logSha256, proof });
}
if (values.godot) {
  const e = await json(values.godot); assert.equal(e.protocol, 'audiovisual-event-offset-godot-native-v1');
  assert(e.passed); assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
  for (const name of ['local.sqlite', 'cloud.sqlite']) await original(join(e.root, name));
  const local = records(join(e.root, 'local.sqlite'), e.owner), cloud = records(join(e.root, 'cloud.sqlite'), e.owner), play = local.get('playtest', e.played.id);
  const movie = play.nativeMedia.movie, folder = join(e.root, 'engine-jobs', sha(e.owner), play.engineJobId, 'movie');
  const avi = await original(join(folder, 'original.avi')), mix = await original(join(folder, 'mix.wav'));
  assert.equal(sha(avi), movie.container.sha256); assert.equal(sha(mix), movie.pcm.sha256);
  assert.deepEqual(await json(join(folder, 'receipt.json')), movie);
  const { manifestSha256, ...body } = movie; assert.equal(digest(body), manifestSha256);
  assert.equal(e.report.parent.parentManifestSha256, manifestSha256);
  assert.equal(avi.toString('ascii', 0, 4), 'RIFF'); assert.equal(avi.toString('ascii', 8, 12), 'AVI ');
  const chunks: { tag: string; offset: number; bytes: number; relative: number }[] = []; let indexed = false;
  for (let at = 12; at < avi.length;) {
    const n = avi.readUInt32LE(at + 4), end = at + 8 + n; assert(end <= avi.length);
    const tag = avi.toString('ascii', at, at + 4);
    if (tag === 'LIST' && avi.toString('ascii', at + 8, at + 12) === 'movi') {
      for (let q = at + 12; q < end;) {
        const size = avi.readUInt32LE(q + 4), kind = avi.toString('ascii', q, q + 4);
        assert(['00db', '01wb'].includes(kind)); assert(q + 8 + size <= end);
        chunks.push({ tag: kind, offset: q + 8, bytes: size, relative: q - at - 8 }); q += 8 + size + size % 2;
      }
    }
    if (tag === 'idx1') {
      assert(!indexed); indexed = true; assert.equal(n, chunks.length * 16); assert.equal(end, avi.length);
      chunks.forEach((c, i) => { const q = at + 8 + i * 16;
        assert.equal(avi.toString('ascii', q, q + 4), c.tag); assert.equal(avi.readUInt32LE(q + 8), c.relative);
        assert.equal(avi.readUInt32LE(q + 12), c.bytes + c.bytes % 2); });
    } at = end + n % 2;
  }
  assert(indexed); const pictures = chunks.filter(c => c.tag === '00db'), audioBlocks = chunks.filter(c => c.tag === '01wb');
  assert.equal(pictures.length, movie.video.frameCount); assert.equal(audioBlocks.length, pictures.length);
  assert(Buffer.concat(audioBlocks.map(c => avi.subarray(c.offset, c.offset + c.bytes))).equals(pcm(mix).data));
  const decoded = decode(join(folder, 'original.avi'), ['-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']);
  assert(decoded.bytes.equals(pcm(mix).data)); assert.equal(pcm(mix).frameCount, movie.pcm.frameCount);
  const playFolder = join(e.root, 'playtests', e.owner, play.id), model = await original(join(playFolder, 'native-audio-0.wav'));
  assert.equal(sha(model), play.nativeMedia.audioSamples[0].sha256);
  const resampled = decode(join(folder, 'mix.wav'), ['-map', '0:a:0', '-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1']);
  assert(resampled.bytes.equals(pcm(model).data));
  for (const [path, text] of Object.entries(e.files)) assert.equal((await original(join(e.project.root, path))).toString(), text);
  const vr = pageRows(e.report.mappingPages.video), ar = pageRows(e.report.mappingPages.audio);
  for (const [kind, job] of [['video', e.video], ['audio', e.audio]] as const) {
    const j = cloud.get('perception-job', job.id), input = cloud.get('perception-input', job.id).input;
    assert.equal(digest({ ...input, requestId: undefined }), j.inputSha256);
    const { ownerId, key: _, ...publicJob } = j; assert.equal(ownerId, e.owner); assert.deepEqual(job, publicJob);
    const output = cloud.get('perception-output', job.id); assert.equal(sha(output.text), job.outputSha256);
    const r = cloud.get('perception-request', job.id), response = cloud.get('perception-response', job.id);
    const { sha256: h, ...rbody } = r; assert.equal(digest(rbody), h);
    const { sha256: rh, ...responseBody } = response; assert.equal(digest(responseBody), rh);
    const w = e.requests.find((w: any) => w.sha256 === r.requestBodySha256); assert(w);
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply), w.replySha256);
    assert.equal(JSON.parse(w.reply).choices[0].message.content, output.text); assert.equal(response.rawOutput.sha256, job.outputSha256);
    assert.deepEqual(e.report[kind].observation, job.result.observations[0]);
    assert.equal(e.report[kind].mappingSha256, digest(e.report.mappingPages[kind]));
    if (kind === 'video') {
      const intent = local.list('video-observation-intent').find(i => i.jobId === job.id); assert(intent);
      assert.equal(intent.originalSha256, sha(avi));
      const id = digest({ version: 'continuous-video-window-v2', sourceSha256: sha(avi),
        decoderSha256: sha(await original(decoder)), window: intent.window });
      const windowPath = join(e.root, 'video-observations', e.owner, id), window = await json(windowPath + '.json'), mp4 = await original(windowPath + '.mp4');
      verifyVideoWindow(windowPath + '.mp4', window, pictures.map((_, i) => i / 60));
      assert.equal(window.manifestSha256, intent.windowManifestSha256); assert.equal(sha(mp4), window.mp4.sha256);
      assert.equal(sha(Buffer.from(input.videos[0].data, 'base64')), sha(mp4));
      const obs = job.result.observations[0];
      assert.deepEqual(vr.map(r => r.sourceSeconds), window.sourceFrameSeconds.filter((t: number) => t >= obs.startSeconds - 1e-9 && t < obs.endSeconds - 1e-9));
      for (const row of vr) {
        assert(Math.abs(row.sourceSeconds - row.sourceFrameIndex / 60) < 1e-9);
        const picture = pictures[row.sourceFrameIndex]; assert.equal(row.nativeFrame.dataOffset, picture.offset);
        assert.equal(row.nativeFrame.bytes, picture.bytes); assert.equal(row.nativeFrame.sha256, sha(avi.subarray(picture.offset, picture.offset + picture.bytes)));
      }
    } else {
      const intent = local.list('playtest-audio-observation-intent').find(i => i.jobId === job.id); assert(intent);
      const selection = intent.actualAudioWindow.window, submitted = pcm(Buffer.from(input.audios[0].data, 'base64'));
      assert(submitted.data.equals(pcm(model).data.subarray(selection.startSample * 2, selection.endSample * 2)));
      const obs = job.result.observations[0], start = Math.round(obs.startSeconds * 24000), end = Math.round(obs.endSeconds * 24000);
      const expected = audioBlocks.flatMap((block, i) => {
        assert.equal(block.bytes, 800 * 4); const from = Math.max(start * 2, i * 800), to = Math.min(end * 2, (i + 1) * 800);
        return from >= to ? [] : [{ frameIndex: i, seconds: from / 48000, endSeconds: to / 48000 }];
      });
      assert.deepEqual(ar.map(r => ({ frameIndex: r.frameIndex, seconds: r.seconds, endSeconds: r.endSeconds })), expected);
    }
  }
  const range = [Math.min(...ar.map(r => r.seconds)) - Math.max(...vr.map(r => r.sourceSeconds)),
    Math.max(...ar.map(r => r.endSeconds)) - Math.min(...vr.map(r => r.sourceSeconds))];
  assert.deepEqual(e.report.mappedDeltaRangeSeconds, range); assert.equal(e.report.parent.clock, 'fixed-engine-time');
  assert.equal(e.report.semanticSynchronization, 'unverified'); assert.equal(e.report.acceptance, false);
  cases.push({ path: values.godot, enhanced: true, engine: 'Godot', mainHttpAuthentication: false,
    directReceiptOnly: true, videoFrames: pictures.length, audioBlocks: audioBlocks.length,
    perceptionRequests: e.requests.length, originalMovieSha256: sha(avi), originalPcmSha256: sha(mix),
    proof: { range, deliveredVideoFrames: vr.length, mappedAudioRows: ar.length,
      semanticSynchronization: 'unverified', acceptance: false } });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
await writeFile(resolve(values.output), JSON.stringify({ version: 'audiovisual-event-offset-independent-audit-v1',
  passed: true, cases, originals: [...originals].map(([path, sha256]) => ({ path, sha256 })),
  paidCalls: 0, fullGoalComplete: false, semanticSynchronization: 'unverified' }, null, 2) + '\n');
console.log(JSON.stringify({ passed: true, cases, originals: originals.size, output: values.output }));
