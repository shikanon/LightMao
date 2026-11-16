// Independent original-byte/PTS/SQLite/HTTP audit. No production mapper,
// parser, context formatter, SDK, Agent or model call is imported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { source: { type: 'string' }, built: { type: 'string' },
  sourceLog: { type: 'string' }, builtLog: { type: 'string' },
  decoder: { type: 'string' }, original: { type: 'string' }, output: { type: 'string' } } });
assert(values.source && values.built && values.sourceLog && values.builtLog && values.decoder && values.original && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { path: string; sha256: string; bytes: number }>();
async function read(path: string) {
  path = resolve(path); const bytes = await readFile(path), old = originals.get(path);
  if (old) assert.equal(sha(bytes), old.sha256);
  else originals.set(path, { path, sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const json = async (path: string) => JSON.parse((await read(path)).toString());
async function records(path: string, owner: string) {
  await read(path);
  assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const db = new DatabaseSync(path, { readOnly: true }); let rows: any[];
  try { rows = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
    .map((r: any) => ({ ...r, value: JSON.parse(r.data) })); } finally { db.close(); }
  const list = (kind: string) => rows.filter(r => r.kind === kind).map(r => r.value);
  const get = (kind: string, id: string) => {
    const all = rows.filter(r => r.kind === kind && r.id === id); assert.equal(all.length, 1); return all[0].value;
  };
  const events = list('trace-event'); let checked = 0;
  for (const head of list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of chain.entries()) {
      const { hash: expected, ...body } = e; assert.equal(hash(body), expected);
      assert.equal(e.previousHash, previous); assert.equal(e.sequence, i + 1); previous = expected; checked++;
      if (e.payloadRef) {
        const p = get('trace-payload', e.payloadRef); assert.equal(sha(p.text), p.sha256);
        assert.equal(e.payloadSha256, p.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(checked, events.length);
  const archives = list('tool-detail').map(d => {
    const p = get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
    return { detail: d, payload: JSON.parse(p.text) };
  });
  return { list, get, events, archives };
}
async function processMedia(args: string[]) {
  const child = spawn(resolve(values.decoder!), ['-nostdin', '-hide_banner', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout.on('data', b => out.push(b)); child.stderr.on('data', b => err.push(b));
  return new Promise<{ bytes: Buffer; log: string }>((done, reject) => {
    child.once('error', reject); child.once('close', (code, signal) => {
      try { assert.equal(code, 0); assert.equal(signal, null); done({ bytes: Buffer.concat(out), log: Buffer.concat(err).toString() }); }
      catch (e) { reject(e); }
    });
  });
}
async function videoPts(path: string) {
  const { log } = await processMedia(['-copyts', '-i', path, '-map', '0:v:0', '-vf', 'showinfo',
    '-vsync', '0', '-an', '-f', 'null', '-']);
  const bases = [...log.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)];
  assert(bases.length); assert.equal(new Set(bases.map(m => m[1] + '/' + m[2])).size, 1);
  const num = Number(bases[0][1]), den = Number(bases[0][2]);
  const frames = [...log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+\s+duration:\s*(-?\d+)/g)];
  assert(frames.length); return frames.map((m, i) => { assert.equal(Number(m[1]), i); return Number(m[2]) * num / den; });
}
function wav(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  let rate = 0, channels = 0, data: Buffer | undefined, at = 12;
  while (at + 8 <= bytes.length) {
    const n = bytes.readUInt32LE(at + 4), start = at + 8; assert(start + n <= bytes.length);
    const tag = bytes.toString('ascii', at, at + 4);
    if (tag === 'fmt ') {
      assert.equal(bytes.readUInt16LE(start), 1); assert.equal(bytes.readUInt16LE(start + 14), 16);
      channels = bytes.readUInt16LE(start + 2); rate = bytes.readUInt32LE(start + 4);
      assert.equal(bytes.readUInt16LE(start + 12), channels * 2);
    }
    if (tag === 'data') { assert(!data); data = bytes.subarray(start, start + n); }
    at = start + n + n % 2;
  }
  assert.equal(at, bytes.length); assert(data && rate && channels);
  return { rate, channels, data, count: data.length / (channels * 2) };
}
async function audioDecode(path: string, model: boolean) {
  const filter = 'asettb=1/sr,ashowinfo,asetpts=N' + (model
    ? ',aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono,asettb=1/24000,asetpts=N,ashowinfo' : '');
  const { bytes, log } = await processMedia(['-xerror', '-err_detect', 'explode', '-copyts', '-i', path,
    '-map', '0:a:0', '-vn', '-af', filter, '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']);
  let firstSample = 0;
  const frames = [...log.matchAll(/Parsed_ashowinfo_1\b[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\bchannels:(\d+)[^\n]*?\brate:(\d+)\s+nb_samples:(\d+)/g)]
    .map((m, i) => { assert.equal(Number(m[1]), i);
      const f = { ptsSamples: Number(m[2]), firstSample, frameCount: Number(m[5]) }; firstSample += f.frameCount; return f; });
  assert(frames.length); return { bytes, frames };
}
function nativeSegments(sample: any, frames: any[], sr: number, modelCount: number) {
  assert.equal(sample.pipelineVersion, 'reference-audio-window-v2');
  const first = Math.ceil(Math.round(sample.window.startSeconds * 1000) * sr / 1000);
  const end = Math.ceil(Math.round((sample.window.startSeconds + sample.window.durationSeconds) * 1000) * sr / 1000);
  const segments: any[] = [];
  for (const f of frames) {
    const a = Math.max(first, f.ptsSamples), b = Math.min(end, f.ptsSamples + f.frameCount); if (a >= b) continue;
    const startSample = f.firstSample + a - f.ptsSamples, endSample = startSample + b - a;
    const modelStart = Math.min(modelCount, Math.round(startSample * 24000 / sr));
    const modelEnd = Math.min(modelCount, Math.round(endSample * 24000 / sr)); if (modelStart >= modelEnd) continue;
    const previous = segments.at(-1);
    if (previous && previous.modelEnd === modelStart && previous.ptsEnd === a) {
      previous.continuous &&= previous.endSample === startSample; previous.endSample = endSample;
      previous.ptsEnd = b; previous.modelEnd = modelEnd;
    } else segments.push({ startSample, endSample, pts: a, ptsEnd: b, modelStart, modelEnd, continuous: true });
  }
  let cursor = 0;
  assert.deepEqual(sample.segments, segments.map(s => {
    const row = { firstSample: cursor, frameCount: s.modelEnd - s.modelStart,
      parentStartSample: s.modelStart, parentEndSample: s.modelEnd, ptsSamples: s.pts, endPtsSamples: s.ptsEnd };
    cursor += row.frameCount; return row;
  }));
  assert.equal(cursor, sample.audio.frameCount); return segments;
}
const decoder = await read(values.decoder!), supplied = await read(values.original!), reports: any[] = [];
await read(new URL(import.meta.url).pathname);
for (const [runtime, path] of [['source', values.source!], ['dist', values.built!]] as const) {
  const e = await json(path); assert.equal(e.runtime, runtime); assert(e.passed); assert.deepEqual(e.errors, []);
  const testLog = (await read(runtime === 'source' ? values.sourceLog! : values.builtLog!)).toString();
  for (const [key, n] of [['tests', 1], ['pass', 1], ['fail', 0], ['cancelled', 0], ['skipped', 0]] as const) {
    assert(new RegExp(`(?:^|\\n)ℹ ${key} ${n}(?:\\n|$)`).test(testLog), key);
  }
  const capture = JSON.parse(testLog.split('\n').find(l => l.startsWith('{"evidence"'))!);
  assert.equal(resolve(capture.evidence), resolve(path)); assert(capture.passed); assert.deepEqual(capture.errors, []);
  assert(e.fixtureAuthored && !e.realProviderCalls && !e.evaluatedCaseWrites && !e.fullGoalComplete && !e.grantsAcceptance);
  assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  for (const p of e.sourceAtStart) assert.equal(sha(await read(p.path)), p.sha256);
  assert.equal(e.reference.sha256, sha(supplied)); assert.deepEqual(e.savedBefore, e.savedAfter);
  const local = await records(join(e.root, 'agent/local.sqlite'), e.owner);
  const api = await records(join(e.root, 'api/server.sqlite'), e.owner);
  const rateWaitResponses = local.events.filter(event => event.kind === 'model.http_response').map(event =>
    JSON.parse(local.get('trace-payload', event.payloadRef).text)).filter(response => response.status === 429);
  assert(rateWaitResponses.length);
  for (const response of rateWaitResponses) {
    assert.equal(response.body.receipt.code, 'MODEL_RATE_WAIT');
    assert.equal(response.body.receipt.submission, 'not_started');
    assert(response.body.receipt.retryAfterMs >= 50 && response.body.receipt.retryAfterMs <= 60000);
    assert.equal(response.body.complete, true); assert.equal(response.grantsAcceptance, false);
  }
  for (const r of e.savedAfter.records) assert.deepEqual(local.list(r.kind).sort((a, b) => a.id.localeCompare(b.id)), r.records);
  assert.deepEqual(api.list('perception-job'), e.savedAfter.jobs); assert.deepEqual(api.list('asset'), e.savedAfter.assets);
  for (const f of e.savedAfter.files) { const b = await read(f.path); assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes); }
  assert.deepEqual(e.readPhaseExecutions, []);
  assert(e.effects.slice(e.restartEffectOffset).every((f: any) => f.method === 'GET'));
  assert.equal(e.perceptions.length, 7); assert.equal(local.list('playtest').length, 0); assert.equal(api.list('generation').length, 0);
  assert.equal(e.runs.length, 5);
  for (const run of e.runs) { assert.equal(run.status, 'completed'); assert(!run.error); assert(run.toolCount <= 11); }
  assert.equal(e.runs[1].sessionId, e.runs[2].sessionId);
  assert.equal(e.runs[2].sessionId, e.runs[3].sessionId);
  for (const wire of [...e.wires, ...e.perceptions]) {
    assert.equal(sha(wire.body), wire.sha256); assert.equal(sha(wire.reply), wire.replySha256);
  }
  for (const wire of e.gatewayWires) { assert.equal(sha(wire.body), wire.sha256); assert.equal(Buffer.byteLength(wire.body), wire.bytes); }
  const design = e.design; assert(design);
  const stock = api.get('skill', design.stock.id); assert.deepEqual(stock, design.stock);
  assert.deepEqual(api.list('permissions'), design.permissionsBefore); assert.deepEqual(design.permissionsAfter, design.permissionsBefore);
  assert.deepEqual(api.list('plugin'), design.pluginsBefore); assert.deepEqual(design.pluginsAfter, design.pluginsBefore);
  assert.deepEqual(local.list('agent-goal'), design.stageStateBefore); assert.deepEqual(design.stageStateAfter, design.stageStateBefore);
  assert.equal(design.stageStateBefore.length, 0);
  const discoveryWire = e.wires.find((w: any) => w.sha256 === design.discovery.wireSha256); assert(discoveryWire);
  const discoveryBody = JSON.parse(discoveryWire.body);
  const system = discoveryBody.messages.filter((m: any) => m.role === 'system').map((m: any) =>
    typeof m.content === 'string' ? m.content : m.content.map((p: any) => p.text ?? '').join('\n')).join('\n');
  const discovery = /<available_skills[^>]*>\n([\s\S]*?)\n<\/available_skills>/u.exec(system); assert(discovery);
  assert.deepEqual(JSON.parse(discovery[1]).find((r: any[]) => r[0] === stock.id), design.discovery.entry);
  assert.equal(design.discovery.entry[1], stock.name); assert(!system.includes(stock.content));
  const skillRequests = design.skillHttp.filter((h: any) => h.url === '/api/skills/' + stock.id);
  assert.equal(skillRequests.length, 1); assert.equal(skillRequests[0].method, 'GET'); assert.equal(skillRequests[0].status, 200);
  const skillResponse = JSON.parse(skillRequests[0].response);
  assert.equal(skillResponse.content, stock.content);
  assert.equal(skillResponse.sha256, hash([stock.name, stock.description, stock.category, stock.content]));
  assert.equal(design.skillReads.length, 1);
  const skillRead = design.skillReads[0], skillPage = skillRead.page;
  const skillWire = e.wires.find((w: any) => w.sha256 === skillRead.wireSha256); assert(skillWire);
  const received = JSON.parse(skillWire.body).messages.find((m: any) => m.role === 'tool' && m.tool_call_id === skillRead.toolCallId);
  assert(received); assert.equal(received.content, skillRead.text); assert(skillRead.text.includes(JSON.stringify(skillPage)));
  assert.equal(skillPage.data.text, stock.content); assert.equal(skillPage.data.nextOffset, null);
  assert.equal(skillPage.data.offset, 0); assert.equal(skillPage.data.totalChars, stock.content.length); assert(stock.content.length <= 4000);
  assert.equal(skillPage.version, skillResponse.sha256); assert.equal(skillPage.data.sha256, skillPage.version);
  const skillArchive = local.archives.find(a => a.detail.toolCallId === skillRead.toolCallId); assert(skillArchive);
  assert.deepEqual(JSON.parse(skillArchive.payload.result.content[0].text), skillPage);
  assert.match(stock.content, /video_windows\/audio_windows/); assert.match(stock.content, /video_observations\/audio_observations/);
  assert.match(stock.content, /av_event_coordinates/); assert.match(stock.content, /read_tool_result/);
  assert.match(stock.content, /不补零.*不猜起点/); assert.match(stock.content, /未经事件配对和时间对齐不能直接相减/);
  const completeReads = [...design.observationArchives, { ...design.longCoordinateArchive, kind: 'long-coordinate' }];
  assert.equal(completeReads.length, 3);
  for (const a of completeReads) {
    const originalArchive = local.archives.find(o => o.detail.id === a.ref); assert(originalArchive);
    const originalText = originalArchive.payload.result.content[0].text;
    assert.equal(a.text, originalText); assert.equal(a.sha256, sha(originalText));
    const pages = design.archiveReads.filter((p: any) => p.kind === a.kind); assert(pages.length);
    let cursor = 0, assembled = '';
    for (const p of pages) {
      assert.equal(p.header.ref, a.ref); assert.equal(p.header.view, 'result');
      assert.equal(p.header.offset, cursor); assert.equal(p.header.totalChars, originalText.length);
      assert.equal(p.header.textSha256, sha(originalText)); assert.equal(p.header.archiveSha256, originalArchive.detail.sha256);
      assert.equal(p.fragment, originalText.slice(cursor, cursor + p.fragment.length));
      assert(p.fragment.length <= 4000);
      cursor += p.fragment.length; assembled += p.fragment;
      assert.equal(p.header.nextOffset, cursor < originalText.length ? cursor : null);
      const wire = e.wires.find((w: any) => w.sha256 === p.wireSha256); assert(wire);
      const message = JSON.parse(wire.body).messages.find((m: any) => m.role === 'tool' && m.tool_call_id === p.toolCallId);
      assert(message); assert.equal(message.content, p.text);
      assert(p.text.endsWith('\n' + p.fragment));
      const archive = local.archives.find(o => o.detail.toolCallId === p.toolCallId); assert(archive);
      assert.equal(archive.payload.arguments.ref, a.ref); assert.equal(archive.payload.arguments.offset, p.header.offset);
      assert.equal(archive.payload.arguments.limit, 4000); assert.equal(archive.payload.arguments.view, 'result');
    }
    assert.equal(assembled, originalText); assert.equal(cursor, originalText.length);
    const page = JSON.parse(originalText); assert.deepEqual(a.page, page); assert.equal(page.acceptance, false);
    if (a.kind !== 'long-coordinate') {
      const job = api.get('perception-job', page.jobId);
      assert.equal(page.offset, 0); assert.equal(page.nextOffset, null); assert.equal(page.rows.length, page.total);
      assert.deepEqual(page.rows.filter((r: any) => r.kind === 'observation').map((r: any) => r.observation), job.result.observations);
      assert.deepEqual(page.rows.filter((r: any) => r.kind === 'unknown').map((r: any) => r.text), job.result.unknowns);
      assert.deepEqual(page.rows.filter((r: any) => r.kind === 'normalization').map((r: any) => r.text), job.normalizationNotes ?? []);
      assert.equal(page.inputSha256, job.inputSha256); assert.equal(page.outputSha256, job.outputSha256);
      assert.equal(a.selectionBasis, job.result.observations[a.selected.observationIndex].text);
      assert.deepEqual(design.pair[a.kind + 'Observation'], a.selected);
      const point = design.pointPair[a.kind + 'Observation']; assert.equal(point.jobId, job.id); assert.notEqual(point.observationIndex, 0);
      assert.equal(job.result.observations[point.observationIndex].text, 'Point');
    } else {
      assert.equal(page.eventIdentity, 'unknown'); assert.equal(page.semanticSynchronization, 'unverified');
      assert.deepEqual(page.audio.unknowns, ['Unknown event and timing.']); assert.equal(page.nextOffset, null);
    }
  }
  assert.deepEqual(e.pair, design.pair);
  for (const job of e.savedAfter.jobs) {
    const input = api.get('perception-input', job.id).input, output = api.get('perception-output', job.id).text;
    assert.equal(hash({ ...input, requestId: undefined }), job.inputSha256); assert.equal(sha(output), job.outputSha256);
    const post = e.effects.find((f: any) => f.method === 'POST' && f.url === '/api/perception' &&
      f.request.requestId === job.requestId); assert(post);
    assert.deepEqual(post.request, input);
  }
  let rowCount = 0, packets = 0, signalRows = 0;
  const media = new Map<string, { parent: any; pcm: ReturnType<typeof wav>; frames: any[]; segments: any[]; receipt: any }>();
  for (const control of e.controls) {
    const ref = local.get('reference-media', control.pair.referenceId), folder = join(e.root, 'agent/reference-media', sha(e.owner), ref.id);
    const source = await read(join(folder, 'original')); assert.equal(sha(source), ref.sha256);
    const parent = await json(join(folder, 'reference-original-audio-v1/receipt.json')), { manifestSha256, ...body } = parent;
    assert.equal(hash(body), manifestSha256); assert.equal(parent.decoderSha256, sha(decoder));
    const rawBytes = await read(join(folder, 'reference-original-audio-v1/audio.wav')), rawWav = wav(rawBytes);
    assert.equal(sha(rawBytes), parent.pcmSha256); assert.equal(rawBytes.length, parent.pcmBytes);
    assert.equal(parent.id, hash([e.owner, ref.projectId, ref.id, ref.sha256, parent.version]));
    const frames = await json(join(folder, 'reference-original-audio-v1/frames.json'));
    assert.equal(hash(frames), parent.framesSha256); assert.equal(rawWav.count, parent.frameCount);
    const native = await audioDecode(join(folder, 'original'), false); assert(native.bytes.equals(rawWav.data));
    assert.deepEqual(native.frames, frames);
    const modelBytes = await read(join(folder, 'audio-container-v2/audio.wav')), modelWav = wav(modelBytes);
    const model = await audioDecode(join(folder, 'original'), true); assert(model.bytes.equals(modelWav.data));
    assert.deepEqual(model.frames, frames);
    const container = await json(join(folder, 'audio-container-v2/receipt.json'));
    const { manifestSha256: containerSha, ...cb } = container;
    assert.equal(hash(cb), containerSha); assert.equal(sha(modelBytes), container.timeline.pcmSha256);
    assert.equal(modelBytes.length, container.timeline.pcmBytes); assert.equal(modelWav.rate, 24000);
    assert.equal(modelWav.channels, 1);
    assert.equal(container.timeline.decodedFramesSha256, parent.framesSha256);
    assert.equal(container.timeline.native.sampleRate, rawWav.rate); assert.equal(parent.sampleRate, rawWav.rate);
    const vi = local.list('video-observation-intent').find(i => i.jobId === control.pair.videoObservation.jobId);
    const ai = local.list('reference-window-observation-intent').find(i => i.jobId === control.pair.audioObservation.jobId);
    let receipt: any, videoPath = '';
    for (const f of e.savedAfter.files.filter((f: any) => f.path.includes('video-observations') && f.path.endsWith('.json'))) {
      const r = await json(f.path); if (r.manifestSha256 === vi.windowManifestSha256) { receipt = r; videoPath = f.path.replace(/\.json$/, '.mp4'); }
    }
    assert(receipt); const { manifestSha256: videoSha, ...vb } = receipt; assert.equal(hash(vb), videoSha);
    assert.equal(receipt.decoderSha256, parent.decoderSha256); assert.equal(receipt.sourceSha256, ref.sha256);
    const fullVideo = await videoPts(join(folder, 'original')), delivered = await videoPts(videoPath);
    const end = Number((receipt.window.startSeconds + receipt.window.durationSeconds).toFixed(3));
    assert.deepEqual(fullVideo.filter(t => t >= receipt.window.startSeconds && t < end), receipt.sourceFrameSeconds);
    assert.equal(delivered.length, receipt.sourceFrameSeconds.length);
    delivered.forEach((t, i) => assert(Math.abs(t - receipt.mp4.frameSeconds[i]) < 1e-9 &&
      Math.abs(t + receipt.offsetSeconds - receipt.sourceFrameSeconds[i]) <= .00002));
    assert.equal(sha(await read(videoPath)), receipt.mp4.sha256);
    const segments = nativeSegments(ai.sample, frames, rawWav.rate, modelWav.count);
    const selections = control.pages.flatMap((p: any) => p.rows);
    const first = control.pages[0], vr = selections.filter((r: any) => r.kind === 'video'), ar = selections.filter((r: any) => r.kind === 'audio');
    assert.equal(selections.length, first.total); assert.equal(vr.length, first.videoFrameCount); assert.equal(ar.length, first.audioSegmentCount);
    for (const p of control.pages) {
      assert.equal(p.inventorySha256, first.inventorySha256); assert.equal(p.rowsSha256, hash(selections));
      assert(p.rows.length <= 16); assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
      p.rows.forEach((r: any, i: number) => assert.equal(r.index, p.offset + i));
    }
    const { inventorySha256: inv, rowsSha256, offset: _, total: __, rows: ___, nextOffset: ____, ...header } = first;
    assert.equal(hash({ header, rowsSha256 }), inv);
    for (const b of [first.video, first.audio]) {
      const j = api.get('perception-job', b.jobId); assert.deepEqual(b.observation, j.result.observations[b.observationIndex]);
      assert.equal(hash(b.observation), b.observationSha256); assert.deepEqual(b.unknowns, j.result.unknowns);
      assert.deepEqual(b.normalizationNotes, j.normalizationNotes ?? []);
    }
    const observation = first.video.observation;
    const start = observation.startSeconds, last = observation.endSeconds ?? start;
    const points = receipt.sourceFrameSeconds.flatMap((t: number, i: number) =>
      t >= start - 1e-9 && t < last - 1e-9 ? [i] : []);
    assert.deepEqual(vr.map((r: any) => r.deliveredFrameIndex), points);
    vr.forEach((r: any) => { assert.equal(r.sourceSeconds, receipt.sourceFrameSeconds[r.deliveredFrameIndex]);
      assert.equal(r.deliveredSeconds, receipt.mp4.frameSeconds[r.deliveredFrameIndex]); });
    const a = first.audio.observation, from = Math.floor(a.startSeconds * 24000), to = Math.ceil(a.endSeconds * 24000);
    assert.equal(ar.length, segments.length);
    ar.forEach((r: any, i: number) => {
      const s = segments[i], m = ai.sample.segments[i], sr = rawWav.rate;
      const ms = Math.max(from, m.firstSample), me = Math.min(to, m.firstSample + m.frameCount);
      const ps = Math.min(s.ptsEnd, Math.floor(s.pts + (ms - m.firstSample) * sr / 24000));
      const pe = Math.min(s.ptsEnd, Math.ceil(s.pts + (me - m.firstSample) * sr / 24000));
      assert.equal(r.ptsStartSample, ps); assert.equal(r.ptsEndSample, pe);
      if (s.continuous) {
        assert.equal(r.status, 'mapped'); assert(!r.reason);
        assert.equal(r.audioSignal.startSample, s.startSample + ps - s.pts);
        assert.equal(r.audioSignal.endSample, s.startSample + pe - s.pts);
        assert.equal(r.audioSignal.parentReceiptId, parent.id); assert.equal(r.audioSignal.parentReceiptSha256, parent.manifestSha256);
      } else {
        assert.equal(r.status, 'unmapped'); assert.equal(r.reason, 'native-segment-not-uniquely-bound');
        assert(!r.audioSignal);
      }
      assert.equal(r.deltaFromPreviousSegmentSamples, i ? s.pts - segments[i - 1].ptsEnd : null);
    });
    const low = Math.min(...ar.map((r: any) => r.ptsStartSample / rawWav.rate)) - vr.at(-1).sourceSeconds;
    const high = Math.max(...ar.map((r: any) => r.ptsEndSample / rawWav.rate)) - vr[0].sourceSeconds;
    if (control.name === 'partially-unmapped-native') {
      assert.equal(first.status, 'unavailable'); assert.equal(first.reason, 'audio:partially-unmapped-native-branches');
      assert(!first.mappedDeltaRangeSeconds); assert.equal(ar.length, 2);
      assert(!segments[0].continuous && segments[1].continuous);
      // The original container itself contains the omitted frame and return.
      assert.deepEqual(frames, [
        { ptsSamples: 96000, firstSample: 0, frameCount: 1 },
        { ptsSamples: 105600, firstSample: 1, frameCount: 1 },
        { ptsSamples: 96001, firstSample: 2, frameCount: 1 },
        { ptsSamples: 96002, firstSample: 3, frameCount: 2997 },
        { ptsSamples: 99383, firstSample: 3000, frameCount: 2760 },
      ]);
    } else {
      assert.equal(first.status, 'bounded'); assert.deepEqual(first.mappedDeltaRangeSeconds, [low, high]);
    }
    assert.equal(first.eventIdentity, 'unknown');
    assert.equal(first.onsetAccuracy, 'unknown'); assert.equal(first.acceptance, false);
    if (control.name === 'nonzero-gap-overlap') {
      assert(fullVideo[0] >= 2); assert(frames[0].ptsSamples / rawWav.rate >= 2);
      assert(ar.some((r: any) => r.deltaFromPreviousSegmentSamples > 0));
      assert(ar.some((r: any) => r.deltaFromPreviousSegmentSamples < 0));
    }
    media.set(ref.id, { parent, pcm: rawWav, frames, segments, receipt });
    rowCount += selections.length; packets += control.pages.length;
  }
  assert.equal(e.boundaries.length, 1);
  const legacy = e.boundaries[0]; assert.equal(legacy.name, 'legacy-v1');
  const oldIntent = local.list('reference-window-observation-intent').find(i => i.jobId === legacy.pair.audioObservation.jobId);
  assert(oldIntent); const sample = oldIntent.sample; assert.equal(sample.pipelineVersion, 'reference-audio-window-v1');
  const oldJob = api.get('perception-job', oldIntent.jobId), oldInput = api.get('perception-input', oldIntent.jobId).input;
  const modelClip = Buffer.from(oldInput.audios[0].data, 'base64'), clip = wav(modelClip);
  assert.equal(sha(modelClip), sample.audio.sha256); assert.equal(modelClip.length, sample.audio.bytes);
  assert.equal(clip.count, sample.audio.frameCount); assert.equal(clip.rate, 24000); assert.equal(clip.channels, 1);
  const { window } = sample, from = window.startSeconds.toFixed(3),
    to = (window.startSeconds + window.durationSeconds).toFixed(3);
  const oldFolder = join(e.root, 'agent/reference-media', sha(e.owner), legacy.pair.referenceId);
  const oldDecoded = await processMedia(['-copyts', '-start_at_zero', '-ss', from, '-i', join(oldFolder, 'original'),
    '-map', '0:a:0', '-vn', '-af',
    `aresample=24000,aformat=sample_fmts=s16:channel_layouts=mono,atrim=start=${from}:end=${to},asettb=1/24000,ashowinfo`,
    '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']);
  assert(oldDecoded.bytes.equals(clip.data));
  const legacyFrames = [...oldDecoded.log.matchAll(/\bn:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:[^\n]*?\bnb_samples:(\d+)/g)];
  assert(legacyFrames.length); assert.equal(Number(legacyFrames[0][1]) / 24000, sample.audio.offsetSeconds);
  assert.equal(legacyFrames.reduce((n, f) => n + Number(f[2]), 0), sample.audio.frameCount);
  const oldPage = legacy.result; assert.equal(oldPage.status, 'unavailable');
  assert.equal(oldPage.reason, 'audio:legacy-input-without-native-map'); assert(!oldPage.mappedDeltaRangeSeconds);
  assert.equal(oldPage.audioSegmentCount, 0); assert(oldPage.rows.length && oldPage.rows.every((r: any) => r.kind === 'video'));
  assert.deepEqual(oldPage.audio.observation, oldJob.result.observations[0]);
  assert.equal(oldPage.audio.observationSha256, hash(oldJob.result.observations[0]));
  assert.equal(oldPage.audio.inputSha256, oldJob.inputSha256); assert.equal(oldPage.audio.outputSha256, oldJob.outputSha256);
  assert.deepEqual(oldPage.audio.unknowns, oldJob.result.unknowns); assert(!oldPage.lineage.audio.modelMapping);
  const visibleLegacy = e.visible.find((v: any) => v.toolCallId === 'read-legacy'); assert(visibleLegacy);
  assert.equal(visibleLegacy.page.reason, oldPage.reason); assert(!visibleLegacy.page.mappedDeltaRangeSeconds);
  const partialControl = e.controls.find((c: any) => c.name === 'partially-unmapped-native'); assert(partialControl);
  const visiblePartial = e.visible.filter((v: any) => v.page.referenceId === partialControl.pair.referenceId);
  assert(visiblePartial.length > 1);
  assert.deepEqual(visiblePartial.flatMap((v: any) => v.page.rows), e.partialVisibleRows);
  assert.deepEqual(e.partialVisibleRows.map((r: any) => r.index), Array.from({ length: 10 }, (_, i) => i));
  assert(e.partialVisibleRows.some((r: any) => r.kind === 'audio' && r.status === 'unmapped' && !r.audioSignal));
  assert(e.partialVisibleRows.some((r: any) => r.kind === 'audio' && r.status === 'mapped' && r.audioSignal));
  for (const v of visiblePartial) {
    assert.equal(v.page.status, 'unavailable'); assert.equal(v.page.reason, 'audio:partially-unmapped-native-branches');
    assert(!v.page.mappedDeltaRangeSeconds); assert.equal(v.page.acceptance, false);
  }
  for (const p of e.pages) {
    const a = api.get('perception-job', p.audio.jobId).result.observations[p.audio.observationIndex];
    const v = api.get('perception-job', p.video.jobId).result.observations[p.video.observationIndex];
    assert.deepEqual(p.audio.observation, a); assert.deepEqual(p.video.observation, v);
    assert.equal(p.audio.observationSha256, hash(a)); assert.equal(p.video.observationSha256, hash(v));
    if ([1, 4].includes(p.audio.observationIndex)) {
      const original = media.get(p.referenceId)!, row = p.rows.find((r: any) => r.kind === 'audio');
      assert.equal(row.ptsStartSample, original.segments[0].pts); assert.equal(row.ptsEndSample, row.ptsStartSample);
      assert.equal(row.audioSignal.startSample, original.segments[0].startSample);
      assert.equal(row.audioSignal.endSample, row.audioSignal.startSample + 1);
      assert.deepEqual(p.mappedDeltaRangeSeconds, [
        row.ptsStartSample / original.pcm.rate - original.receipt.sourceFrameSeconds[0],
        row.ptsStartSample / original.pcm.rate - original.receipt.sourceFrameSeconds[0],
      ]);
    } else { assert.equal(p.status, 'unavailable'); assert(!p.mappedDeltaRangeSeconds); }
  }
  const pointExpected = e.pages.find((p: any) => p.audio.observationIndex === design.pointPair.audioObservation.observationIndex &&
    p.video.observationIndex === design.pointPair.videoObservation.observationIndex); assert(pointExpected);
  const pointArchive = local.archives.find(a => a.detail.toolCallId === 'calibrate-point'); assert(pointArchive);
  assert.deepEqual(JSON.parse(pointArchive.payload.result.content[0].text), pointExpected);
  assert.equal(design.pointCoordinates.at(-1).nextOffset, null);
  assert.deepEqual(design.pointCoordinates.flatMap((p: any) => p.rows).map((r: any) => r.index), [0, 1]);
  for (const p of design.pointCoordinates) {
    assert.equal(p.eventIdentity, 'unknown'); assert.equal(p.semanticSynchronization, 'unverified'); assert.equal(p.acceptance, false);
    assert.deepEqual(p.mappedDeltaRangeSeconds, pointExpected.mappedDeltaRangeSeconds);
  }
  const long = design.longCoordinateArchive.page;
  assert.deepEqual(long.video.observation, api.get('perception-job', long.video.jobId).result.observations[long.video.observationIndex]);
  assert.deepEqual(long.audio.observation, api.get('perception-job', long.audio.jobId).result.observations[long.audio.observationIndex]);
  const full = e.controls.find((c: any) => c.name === 'supplied').pages.flatMap((p: any) => p.rows);
  assert.deepEqual(long.rows.filter((r: any) => r.kind === 'video'), full.filter((r: any) => r.kind === 'video'));
  const longAudio = long.rows.find((r: any) => r.kind === 'audio'), longExpected = e.pages.find((p: any) => p.audio.observationIndex === 4);
  assert.deepEqual({ ...longAudio, index: 1 }, longExpected.rows.find((r: any) => r.kind === 'audio'));
  const signalArchive = local.archives.find(a => a.detail.toolCallId === 'read-signal'); assert(signalArchive);
  const signalPage = JSON.parse(signalArchive.payload.result.content[0].text);
  const sm = media.get(signalPage.parent.referenceId)!; assert(sm);
  assert.equal(signalPage.parent.rawPcmSha256, sm.parent.pcmSha256);
  assert.equal(signalPage.parent.rawTimelineSha256, sm.parent.framesSha256);
  assert.equal(hash(signalPage.rows), signalPage.rowsSha256); assert.equal(signalPage.rows.length, signalPage.total);
  let cursor = signalPage.selection.startSample;
  for (const [i, r] of signalPage.rows.entries()) {
    const f = sm.frames[r.frameIndex], { pcm } = sm;
    assert.equal(r.index, i); assert.equal(r.startSample, cursor);
    assert.equal(r.endSample, Math.min(cursor + signalPage.selection.blockSamples,
      f.firstSample + f.frameCount, signalPage.selection.endSample));
    assert.equal(r.ptsStartSample, f.ptsSamples + cursor - f.firstSample);
    assert.equal(r.ptsEndSample, r.ptsStartSample + r.endSample - cursor);
    const square = Array(pcm.channels).fill(0), peak = Array(pcm.channels).fill(0), n = r.endSample - cursor;
    for (let s = cursor; s < r.endSample; s++) for (let c = 0; c < pcm.channels; c++) {
      const v = pcm.data.readInt16LE((s * pcm.channels + c) * 2) / 32768;
      square[c] += v * v; peak[c] = Math.max(peak[c], Math.abs(v));
    }
    assert.equal(r.rms, Math.sqrt(square.reduce((a, b) => a + b, 0) / (n * pcm.channels)));
    assert.equal(r.peak, Math.max(...peak));
    assert.deepEqual(r.channels, square.map((s, c) => ({ rms: Math.sqrt(s / n), peak: peak[c] })));
    assert.equal(r.aboveThreshold, r.rms >= signalPage.selection.rmsThreshold);
    const previous = signalPage.rows[i - 1];
    const adjacency = !previous ? 'unobserved' : previous.ptsEndSample === r.ptsStartSample ? 'contiguous'
      : previous.ptsEndSample < r.ptsStartSample ? 'gap' : 'overlap';
    assert.equal(r.previous, adjacency);
    assert.equal(r.transition, !previous ? r.aboveThreshold ? 'already-above' : 'initial'
      : adjacency !== 'contiguous' ? 'discontinuous' : previous.aboveThreshold === r.aboveThreshold ? 'none'
        : r.aboveThreshold ? 'rising' : 'falling');
    cursor = r.endSample; signalRows++;
  }
  assert.equal(cursor, signalPage.selection.endSample);
  for (const v of e.visible) {
    assert(JSON.stringify(v.page).length <= 1580);
    const wire = e.wires.find((w: any) => w.sha256 === v.wireSha256); assert(wire);
    const body = JSON.parse(wire.body), m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === v.toolCallId);
    const text = typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
    assert.equal(text, v.text);
    const archive = local.archives.find(a => a.detail.toolCallId === v.toolCallId); assert(archive);
    if (v.page.version === 'reference-event-coordinates-v1') {
      const raw = JSON.parse(archive.payload.result.content[0].text);
      assert.equal(v.page.inventorySha256, raw.inventorySha256);
      assert.equal(v.page.status, raw.status); assert.equal(v.page.reason, raw.reason);
      assert.equal(v.page.nextOffset, v.page.rows.length ? v.page.offset + v.page.rows.length < v.page.total
        ? v.page.offset + v.page.rows.length : null : raw.rows.length ? v.page.offset : raw.nextOffset);
      if (v.page.rows.length) {
        assert.deepEqual(v.page.mappedDeltaRangeSeconds, raw.mappedDeltaRangeSeconds);
        assert.deepEqual(v.page.audio.observation, raw.audio.observation); assert.deepEqual(v.page.video.observation, raw.video.observation);
        assert.deepEqual(v.page.audio.unknowns, raw.audio.unknowns); assert.deepEqual(v.page.video.unknowns, raw.video.unknowns);
        const expectedRows = raw.rows.slice(0, v.page.rows.length).map((r: any) => r.kind === 'video' ? r : ({
          kind: r.kind, index: r.index, segmentIndex: r.segmentIndex, ptsStartSample: r.ptsStartSample,
          ptsEndSample: r.ptsEndSample, deltaFromPreviousSegmentSamples: r.deltaFromPreviousSegmentSamples,
          status: r.status, ...(r.reason ? { reason: r.reason } : {}),
          ...(r.audioSignal ? { audioSignal: { startSample: r.audioSignal.startSample, endSample: r.audioSignal.endSample } } : {}),
        }));
        assert.deepEqual(v.page.rows, expectedRows);
        if (v.page.referenceId === e.reference.id && v.page.audio.observationIndex === e.pair.audioObservation.observationIndex &&
            v.page.rows.some((r: any) => r.kind === 'audio')) assert.deepEqual(e.signal, {
          ...v.page.signalParent, ...v.page.rows.find((r: any) => r.kind === 'audio').audioSignal, blockSamples: 1024, rmsThreshold: .02,
        });
      } else { assert(v.page.observationsInArchive); assert.equal(v.page.nextOffset, 0); }
    } else if (v.page.protocol?.includes('reference-')) {
      const raw = JSON.parse(archive.payload.result.content[0].text);
      assert.equal(v.page.inventorySha256, raw.inventorySha256); assert.equal(v.page.offset, raw.offset);
      assert.deepEqual(v.page.rows, raw.rows.slice(0, v.page.rows.length));
      assert.equal(v.page.nextOffset, v.page.offset + v.page.rows.length < v.page.total ? v.page.offset + v.page.rows.length : null);
    }
  }
  assert.equal(e.negative.length, 27); assert(e.negative.every((p: any) => p.result.error || p.result.status === 'unavailable'));
  for (const kind of ['video', 'audio']) {
    const c = e.negative.find((n: any) => n.name === 'different-' + kind + '-evidence'); assert(c?.authoredCounterfactual);
    const originalJob = api.get('perception-job', c.alteredJob.id), altered = structuredClone(originalJob);
    altered.result.observations[0].evidenceId = 'explicit-other-evidence';
    assert.equal(c.originalJobSha256, hash(originalJob)); assert.deepEqual(c.alteredJob, altered);
    assert.equal(c.alteredJobSha256, hash(altered)); assert.equal(c.result[kind].observationSha256, hash(altered.result.observations[0]));
    assert.deepEqual(c.result[kind].observation, altered.result.observations[0]);
    assert(!c.result.mappedDeltaRangeSeconds);
    const gets = e.effects.filter((f: any) => f.method === 'GET' && f.url === '/api/perception/' + altered.id &&
      f.response && JSON.parse(f.response).result?.observations?.[0]?.evidenceId === 'explicit-other-evidence');
    assert.equal(gets.length, 1); assert.equal(gets[0].status, 200);
    const { ownerId: _owner, key: _key, ...publicJob } = altered;
    assert.deepEqual(JSON.parse(gets[0].response), publicJob);
  }
  reports.push({ runtime, evidence: resolve(path), evidenceSha256: originals.get(resolve(path))!.sha256,
    pins: e.sourceAtStart.length, requests: e.wires.length, packets, rows: rowCount, signalRows,
    traces: local.events.length + api.events.length, archives: local.archives.length, refusalUnknownControls: e.negative.length,
    rawOutputShaVerified: true, nativeOriginalVideoAudioRedecoded: true, legacyModelWavRedecoded: true,
    partialNativeBranchesIndependentlyVerified: true, partialRowsVisibleToMain: e.partialVisibleRows.length,
    authoredDifferentEvidenceCounterfactuals: 2, counterfactualOriginalGetBodiesVerified: true,
    gameplaySkillHttpAndMainBodyVerified: true, completeObservationArchivesRead: design.observationArchives.length,
    longCoordinateArchiveRead: true, nonzeroIndexSelectedFromDescription: true,
    gameplaySkillChars: stock.content.length, gameplaySkillContentSha256: sha(stock.content),
    semanticSynchronization: 'unverified', stageCompletionGranted: false,
    rateWaitResponses: rateWaitResponses.length, originalRateLimitPreserved: true,
    ordinaryRuns: e.runs.length, testFrameworkCancelled: 0, fullGoalComplete: false });
}
await writeFile(values.output!, JSON.stringify({ protocol: 'independent-reference-event-coordinates-audit-v1',
  reports, originals: [...originals.values()], fixtureAuthored: true, realProviderCalls: 0,
  grantsAcceptance: false, fullGoalComplete: false }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), originals: originals.size, reports }));
