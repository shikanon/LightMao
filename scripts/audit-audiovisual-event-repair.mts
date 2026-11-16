import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Original-evidence, builtin-only audit. No production context, mapper,
// reviewer, Store, decoder wrapper, model or task submitter is used.
const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.before && values.after && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, string>();
async function original(path: string) {
  path = resolve(path); const bytes = await readFile(path), hash = sha(bytes);
  if (originals.has(path)) assert.equal(hash, originals.get(path)); else originals.set(path, hash);
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
function records(path: string, owner: string) {
  const db = new DatabaseSync(path, { readOnly: true }); db.exec('BEGIN');
  try {
    const all = db.prepare('SELECT kind,id,data FROM records WHERE owner=? ORDER BY rowid').all(owner)
      .map(r => ({ kind: String(r.kind), id: String(r.id), value: JSON.parse(String(r.data)) }));
    return { list: (kind: string) => all.filter(r => r.kind === kind).map(r => r.value),
      get: (kind: string, id: string) => {
        const found = all.filter(r => r.kind === kind && r.id === id); assert.equal(found.length, 1, kind + ':' + id);
        return found[0].value;
      } };
  } finally { db.exec('ROLLBACK'); db.close(); }
}
type Records = ReturnType<typeof records>;
function trace(r: Records) {
  const events = r.list('trace-event'), details = r.list('tool-detail');
  const payload = (e: any) => {
    const p = r.get('trace-payload', e.payloadRef); assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, e.payloadSha256); return JSON.parse(p.text);
  };
  let count = 0;
  for (const h of r.list('trace-head')) {
    let previous = '';
    const chain = events.filter(e => e.traceId === h.id).sort((a, b) => a.sequence - b.sequence);
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e; assert.equal(digest(body), hash); assert.equal(e.previousHash, previous);
      assert.equal(e.sequence, i + 1); previous = hash; count++; if (e.payloadRef) payload(e);
    }
    assert.equal(h.lastHash, previous); assert.equal(h.sequence, chain.length);
  }
  assert.equal(count, events.length);
  const tool = (id: string) => {
    const d = details.find(d => d.toolCallId === id); assert(d);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const p = r.get('tool-payload', d.id); assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    const raw = JSON.parse(p.text); assert.equal(raw.isError, d.isError);
    assert.equal(events.filter(e => e.kind === 'tool.finished' && e.toolDetailRef === d.id).length, 1);
    return { d, raw, result: text(raw.result.content) };
  };
  for (const d of details) tool(d.toolCallId);
  return { events, details, payload, tool };
}
function wave(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let rate = 0, channels = 0, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const n = bytes.readUInt32LE(at + 4), end = at + 8 + n; assert(end <= bytes.length);
    if (bytes.toString('ascii', at, at + 4) === 'fmt ') {
      assert.equal(bytes.readUInt16LE(at + 8), 1); assert.equal(bytes.readUInt16LE(at + 22), 16);
      channels = bytes.readUInt16LE(at + 10); rate = bytes.readUInt32LE(at + 12);
    }
    if (bytes.toString('ascii', at, at + 4) === 'data') { assert(!data); data = bytes.subarray(at + 8, end); }
    at = end + n % 2;
  }
  assert(data && rate && channels); assert.equal(data.length % (channels * 2), 0);
  return { data, rate, channels, frames: data.length / (channels * 2) };
}
const decoder = resolve(values.decoder); await original(decoder); await original(fileURLToPath(import.meta.url));
function decode(input: string | Buffer, args: string[]) {
  const command = ['-v', 'info', '-copyts', '-i', typeof input === 'string' ? input : 'pipe:0', ...args];
  const r = spawnSync(decoder, command, { input: typeof input === 'string' ? undefined : input,
    timeout: 30000, maxBuffer: 12 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr.toString().slice(-2000));
  return { bytes: r.stdout, log: r.stderr.toString(), logSha256: sha(r.stderr) };
}
function pictures(input: string | Buffer) {
  const d = decode(input, ['-an', '-vf', 'scale=1:1,showinfo', '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
  const times = [...d.log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:([.\d-]+)/gu)].map((m, i) => {
    assert.equal(Number(m[1]), i); return Number(m[3]);
  });
  assert.equal(d.bytes.length, times.length * 3);
  const rgb = times.map((_, i) => [...d.bytes.subarray(i * 3, i * 3 + 3)]);
  const firstRed = rgb.findIndex(p => p[0] > 200 && p[1] < 30 && p[2] < 30);
  assert(firstRed > 0); assert(rgb.slice(0, firstRed).every(p => p.every(v => v < 30)));
  assert(rgb.slice(firstRed).every(p => p[0] > 200 && p[1] < 30 && p[2] < 30));
  return { times, rgb, firstRed, logSha256: d.logSha256 };
}
function pageRows(pages: any[]) {
  let offset = 0, header = ''; const rows: any[] = [];
  for (const [i, p] of pages.entries()) {
    const { rows: selected, offset: _, nextOffset: __, ...body } = p;
    assert(!header || digest(body) === header); header = digest(body);
    assert.equal(p.status, 'mapped'); assert.equal(p.offset, offset);
    selected.forEach((r: any, j: number) => assert.equal(r.index, offset + j));
    rows.push(...selected); offset = rows.length;
    assert.equal(p.nextOffset, offset < p.total ? offset : null); assert.equal(p.nextOffset === null, i === pages.length - 1);
  }
  assert(pages.length); assert.equal(rows.length, pages[0].total); return rows;
}
const cases: any[] = [];
for (const [path, enhanced] of [[values.before, false], [values.after, true]] as const) {
  const e = await json(path), owner = e.ownerId;
  assert.equal(e.protocol, 'audiovisual-event-repair-main-native-v1'); assert.equal(e.passed, enhanced);
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.realModelAutonomy, false);
  assert.equal(e.semanticSynchronization, 'unverified'); assert.deepEqual(e.sourceAtStart, e.sourceAtEnd);
  if (enhanced) for (const s of e.sourceAtStart) assert.equal(sha(await original(s.path)), s.sha256);
  for (const name of ['local.sqlite', 'server.sqlite']) await original(join(e.root, name));
  const local = records(join(e.root, 'local.sqlite'), owner), cloud = records(join(e.root, 'server.sqlite'), owner), n = trace(local);
  const plays = local.list('playtest'), jobs = cloud.list('perception-job');
  assert.equal(plays.length, enhanced ? 2 : 1); assert.equal(jobs.length, enhanced ? 4 : 2);
  assert.equal(e.apiWires.filter((w: any) => w.method === 'POST' && w.url === '/api/perception').length, jobs.length);
  for (const kind of ['generation', 'agent-goal', 'goal-completion-candidate', 'visual-assessment'])
    assert.equal(local.list(kind).length + cloud.list(kind).length, 0);
  const usedRequests = new Set<string>(), usedGateway = new Set<number>();
  for (const w of e.wires) {
    assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
    const body = JSON.parse(w.body), request = n.events.find(ev => ev.kind === 'model.request' && !usedRequests.has(ev.id) &&
      digest([n.payload(ev).messages, n.payload(ev).tools]) === digest([body.messages, body.tools]));
    assert(request); usedRequests.add(request.id);
    for (const ev of n.events.filter(ev => ev.kind === 'model.http_request' && ev.spanId === request.spanId && ev.traceId === request.traceId)) {
      const receipt = n.payload(ev).requestBody;
      const index = e.gatewayWires.findIndex((g: any, i: number) => !usedGateway.has(i) && g.sha256 === receipt.sha256);
      assert(index >= 0); usedGateway.add(index); const g = e.gatewayWires[index];
      assert.equal(sha(g.body), g.sha256); assert.equal(g.bytes, Buffer.byteLength(g.body)); assert.equal(g.bytes, receipt.bytes);
      const actual = JSON.parse(g.body); assert.equal(digest([actual.messages, actual.tools]), digest([body.messages, body.tools]));
    }
    if (!w.reply) { assert(!enhanced); continue; }
    assert.equal(sha(w.reply.body), w.reply.sha256); assert.equal(Buffer.byteLength(w.reply.body), w.reply.bytes);
    const delta = JSON.parse(w.reply.body.split('\n').find((s: string) => s.startsWith('data: {')).slice(6)).choices[0].delta;
    const finish = n.events.find(ev => ev.kind === 'model.attempt.finished' && ev.spanId === request.spanId && ev.traceId === request.traceId);
    assert(finish);
    for (const call of delta.tool_calls ?? []) {
      const t = n.tool(call.id); assert.equal(t.d.name, call.function.name); assert.deepEqual(t.raw.arguments, JSON.parse(call.function.arguments));
      assert(n.payload(finish).content.some((p: any) => p.type === 'toolCall' && p.id === call.id && digest(p.arguments) === digest(t.raw.arguments)));
    }
  }
  assert.equal(usedRequests.size, e.wires.length); assert.equal(usedGateway.size, e.gatewayWires.length);
  for (const a of e.archives) {
    const d = n.details.find(d => d.id === a.ref); assert(d); const value = n.tool(d.toolCallId).result;
    assert.equal(sha(value), a.sha256); assert.deepEqual(JSON.parse(value), a.value);
    let assembled = '', terminal = false;
    for (const w of e.wires) for (const m of JSON.parse(w.body).messages.filter((m: any) => m.role === 'tool')) {
      const s = text(m.content), match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); if (!match) continue;
      const h = JSON.parse(match[0]); if (terminal || h.ref !== a.ref || h.offset !== assembled.length) continue;
      const fragment = s.slice(match.index + match[0].length + 1); assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
      assembled += fragment; terminal = h.nextOffset === null;
    }
    assert(terminal); assert.equal(assembled, value);
  }
  const stock = cloud.list('skill').find(s => s.slug === 'game-player-testing'); assert(stock);
  assert.equal(e.skillReads.length, 1);
  const skill = e.skillReads[0]; assert.equal(skill.data.text, stock.content); assert.equal(skill.data.nextOffset, null);
  assert(stock.content.length <= 4000);
  assert.equal(skill.version, digest([stock.name, stock.description, stock.category, stock.content]));
  assert.equal(skill.data.sha256, skill.version);
  assert.equal(skill.data.text.includes('eventPair'), enhanced);
  if (!enhanced) {
    assert.equal(sha(skill.data.text), '232d1db51d64470019ed3083aff89eeb6114dca75a56b3c6fec93f627d3d3061');
    assert.deepEqual(e.errors, ['Installed stock has no original event-pair workflow']);
  } else assert.deepEqual(e.errors, []);
  for (const j of jobs) {
    assert.equal(j.status, 'completed');
    const input = cloud.get('perception-input', j.id).input, output = cloud.get('perception-output', j.id);
    assert.equal(digest({ ...input, requestId: undefined }), j.inputSha256); assert.equal(sha(output.text), j.outputSha256);
    const expected = JSON.parse(output.text);
    for (const o of expected.observations) if (o.timeBasis === 'clip-relative') {
      const c = j.inputManifest.find((m: any) => m.id === o.evidenceId); assert(c);
      o.startSeconds += c.seconds; o.endSeconds += c.seconds; o.timeBasis = 'source-absolute';
    }
    assert.deepEqual(j.result, expected);
    const requests = cloud.list('perception-request').filter(p => p.jobId === j.id); assert.equal(requests.length, 1);
    const request = requests[0], { sha256: hash, ...body } = request; assert.equal(digest(body), hash);
    const w = e.perceptions.find((w: any) => w.sha256 === request.requestBodySha256); assert(w);
    assert.equal(sha(w.body), w.sha256); assert.equal(sha(w.reply.body), w.reply.sha256);
    assert.equal(JSON.parse(w.reply.body).choices[0].message.content, output.text);
    const response = cloud.list('perception-response').find(p => p.jobId === j.id); assert(response);
    const { sha256: responseHash, ...responseBody } = response; assert.equal(digest(responseBody), responseHash);
    assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.rawOutput.sha256, j.outputSha256);
  }
  const media: any[] = [];
  for (const play of plays) {
    assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1); assert(play.assertions.every((a: any) => a.passed));
    const folder = join(e.root, 'playtests', owner, play.id), v = play.videoCapture.samples[0], a = play.audioCapture.samples[0];
    const containerPath = join(folder, v.id + '.webm'), container = await original(containerPath);
    const rawPath = join(folder, v.id + '.audio-source.wav'), raw = await original(rawPath);
    const model = await original(join(folder, a.id + '.wav'));
    assert.equal(sha(container), v.webm.sha256); assert.equal(sha(raw), v.audio.rawPcm.sha256); assert.equal(sha(model), a.sha256);
    for (const m of [v, a]) {
      const { manifestSha256, ...body } = m; assert.equal(digest(body), manifestSha256);
      assert.deepEqual(await json(join(folder, m.id + '.json')), m);
    }
    assert.equal(a.audiovisualParent.containerSha256, sha(container)); assert.equal(a.audiovisualParent.videoManifestSha256, v.manifestSha256);
    const pixels = pictures(containerPath); assert.deepEqual(pixels.times, v.timeline.frameSeconds);
    const decoded = decode(containerPath, ['-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo', '-f', 's16le', 'pipe:1']);
    const rawWave = wave(raw); assert.equal(rawWave.rate, 48000); assert.equal(rawWave.channels, 2);
    assert(decoded.bytes.equals(rawWave.data));
    let firstSample = 0;
    const frames = [...decoded.log.matchAll(/\bn:(\d+)\s+pts:(-?\d+).*?\brate:(\d+)\s+nb_samples:(\d+)/gu)].map((m, i) => {
      assert.equal(Number(m[1]), i); assert.equal(Number(m[3]), rawWave.rate);
      const f = { ptsSamples: Number(m[2]), firstSample, frameCount: Number(m[4]) }; firstSample += f.frameCount; return f;
    });
    assert.deepEqual(frames, v.audio.frames); assert.equal(firstSample, rawWave.frames);
    assert(decode(rawPath, ['-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1']).bytes.equals(wave(model).data));
    const atPts = (sample: number) => {
      const f = frames.find(f => sample >= f.firstSample && sample < f.firstSample + f.frameCount); assert(f);
      return (f.ptsSamples + sample - f.firstSample) / rawWave.rate;
    };
    // Independent 1ms RMS threshold and zero crossings, not the fixture's
    // 10ms Fourier blocks. Only this known one-input tone fixture is identified.
    const mono = Array.from({ length: rawWave.frames }, (_, i) =>
      (rawWave.data.readInt16LE(i * 4) + rawWave.data.readInt16LE(i * 4 + 2)) / 65536);
    const block = 48; let toneBlock = -1;
    for (let i = 0; i + block <= mono.length; i += block) {
      const rms = Math.sqrt(mono.slice(i, i + block).reduce((n, v) => n + v * v, 0) / block);
      if (rms > .035) { toneBlock = i; break; }
    }
    assert(toneBlock > 0);
    const crossings: number[] = [];
    for (let i = toneBlock + 500; i < Math.min(mono.length, toneBlock + 5000); i++)
      if (mono[i - 1] <= 0 && mono[i] > 0) crossings.push(i);
    assert(crossings.length > 50);
    const hz = rawWave.rate * (crossings.length - 1) / (crossings.at(-1)! - crossings[0]); assert(Math.abs(hz - 880) < 5);
    const signalDelayBounds = [atPts(toneBlock) - pixels.times[pixels.firstRed],
      atPts(toneBlock + block - 1) - pixels.times[pixels.firstRed - 1]];
    const inputTrace = await json(join(folder, 'trace.json'));
    assert.equal(inputTrace.filter((r: any) => r.executed === 'PRESS_KEY').length, 1);
    const vi = local.list('video-observation-intent').find(i => i.playtestId === play.id); assert(vi);
    const ai = local.list('playtest-audio-observation-intent').find(i => i.actualAudioWindow?.parent?.playtestId === play.id); assert(ai);
    const vj = jobs.find(j => j.id === vi.jobId), aj = jobs.find(j => j.id === ai.jobId); assert(vj && aj);
    const id = digest({ version: 'continuous-video-window-v2', sourceSha256: sha(container),
      decoderSha256: sha(await original(decoder)), window: vi.window });
    const windowPath = join(e.root, 'video-observations', owner, id), window = await json(windowPath + '.json');
    const mp4 = await original(windowPath + '.mp4'), picture = pictures(mp4);
    const { manifestSha256, ...windowBody } = window; assert.equal(digest(windowBody), manifestSha256);
    assert.equal(manifestSha256, vi.windowManifestSha256); assert.equal(sha(mp4), window.mp4.sha256);
    assert.deepEqual(picture.times, window.mp4.frameSeconds);
    const colors = (rgb: number[][]) => rgb.map(p => p[0] > 200 && p[1] < 30 && p[2] < 30 ? 'red' : 'black');
    assert.deepEqual(colors(picture.rgb), colors(pixels.rgb.slice(0, picture.rgb.length)));
    assert.deepEqual(window.sourceFrameSeconds, pixels.times.slice(0, picture.times.length));
    const videoInput = cloud.get('perception-input', vj.id).input, audioInput = cloud.get('perception-input', aj.id).input;
    assert.equal(sha(Buffer.from(videoInput.videos[0].data, 'base64')), sha(mp4));
    const audioBytes = Buffer.from(audioInput.audios[0].data, 'base64');
    assert(wave(audioBytes).data.equals(wave(model).data.subarray(0, 48000 * 2)));
    const vo = vj.result.observations[0], ao = aj.result.observations[0];
    assert.equal(vo.startSeconds, picture.times[picture.firstRed]); assert.equal(vo.endSeconds, vo.startSeconds);
    const mappedModelSample = Math.round((ao.startSeconds - a.offsetSeconds) * 24000);
    assert.equal(ao.endSeconds, ao.startSeconds);
    const selectedSourcePts = window.sourceFrameSeconds[picture.firstRed], audioPts = atPts(mappedModelSample * 2);
    const association = enhanced ? e.archives.find((a: any) => a.kind === 'association' && a.value.parent.playtestId === play.id)?.value : undefined;
    if (enhanced) {
      assert(association); assert.equal(association.parent.sourceSha256, play.sourceSha256);
      assert.equal(association.parent.containerSha256, sha(container)); assert.equal(association.parent.parentManifestSha256, v.manifestSha256);
      const vr = pageRows(association.mappingPages.video), ar = pageRows(association.mappingPages.audio);
      assert.equal(vr.length, 1); assert.equal(ar.length, 1);
      assert.equal(vr[0].sourceSeconds, selectedSourcePts); assert.equal(ar[0].seconds, audioPts); assert.equal(ar[0].endSeconds, audioPts);
      assert.deepEqual(association.mappedDeltaRangeSeconds, [audioPts - selectedSourcePts, audioPts - selectedSourcePts]);
      for (const [kind, job, observation] of [['video', vj, vo], ['audio', aj, ao]] as const) {
        assert.equal(association[kind].jobId, job.id); assert.equal(association[kind].observationIndex, 0);
        assert.deepEqual(association[kind].observation, observation); assert.equal(association[kind].observationSha256, digest(observation));
        assert.equal(association[kind].mappingSha256, digest(association.mappingPages[kind]));
      }
      assert.equal(association.acceptance, false); assert.equal(association.modelTimingAccuracy, 'unknown');
      assert.equal(association.semanticSynchronization, 'unverified');
    }
    media.push({ playtestId: play.id, sourceSha256: play.sourceSha256, videoFrames: pixels.times.length,
      audioFrames: frames.length, measuredToneHz: hz, signalDelayBoundsSeconds: signalDelayBounds,
      associationCoordinateDelta: association?.mappedDeltaRangeSeconds,
      pixelLogSha256: pixels.logSha256, rawDecodeLogSha256: decoded.logSha256 });
  }
  if (enhanced) {
    assert(media[0].signalDelayBoundsSeconds[0] > .4); assert(media[1].signalDelayBoundsSeconds[1] < .15);
    assert(media[0].signalDelayBoundsSeconds[0] - media[1].signalDelayBoundsSeconds[1] > .4);
    const edit = e.decisions.find((d: any) => d.call?.name === 'edit_file'); assert(edit);
    assert.equal(edit.call.args.expectedSha256, sha(e.source)); assert.equal(edit.call.args.oldText, 'const SOUND_DELAY_SECONDS=.65;');
    assert.equal(edit.call.args.newText, 'const SOUND_DELAY_SECONDS=0;');
    assert.equal((await original(join(e.project.root, 'index.html'))).toString(), e.source.replace(edit.call.args.oldText, edit.call.args.newText));
    const replay = e.decisions.find((d: any) => d.call?.args?.replayOf); assert(replay);
    assert.equal(replay.call.args.replayOf, plays[0].id); assert.equal(replay.call.args.expectedSourceSha256, plays[1].sourceSha256);
    assert.notEqual(plays[0].sourceSha256, plays[1].sourceSha256);
    assert.equal(plays[1].replay.baselinePlaytestId, plays[0].id);
    assert.equal(plays[1].replay.baselineSourceSha256, plays[0].sourceSha256);
    for (const field of ['actionRules', 'stopWhen', 'videoSample'])
      assert.deepEqual(plays[0][field], plays[1][field], 'Original browser replay field: ' + field);
    const assertionRecipe = (play: any) => play.assertions.map(({ field, op, value, timing }: any) => ({ field, op, value, timing }));
    assert.deepEqual(assertionRecipe(plays[0]), assertionRecipe(plays[1]));
    for (const play of plays) for (const a of play.assertions) {
      assert.equal(a.sampledObservations.sourceSha256, play.sourceSha256);
      assert.equal(a.observed, 1); assert.equal(a.passed, true);
    }
    assert.deepEqual(plays[0].runtimeDiagnostics.viewportReceipt.requestedViewport, plays[1].runtimeDiagnostics.viewportReceipt.requestedViewport);
    const originalInput = await json(join(e.root, 'playtests', owner, plays[0].id, 'trace.json'));
    const replayInput = await json(join(e.root, 'playtests', owner, plays[1].id, 'trace.json'));
    const actualKeys = (rows: any[]) => rows.filter(r => r.executed === 'PRESS_KEY').map(r => {
      const performed = r.after.recentActions.filter((a: any) => a.operation === 'PRESS_KEY').at(-1); assert(performed);
      const declarations = rows.flatMap(row => row.after?.actions ?? []).filter(a => a.id === performed.actionId);
      assert(declarations.length); const action = declarations[0]; assert.equal(action.key, 'SPACE'); assert.equal(action.holdMs, 20);
      assert.equal(performed.beforeGameState.inputs, 0); assert.equal(performed.afterGameState.inputs, 1);
      return { actionId: performed.actionId, operation: performed.operation, key: action.key, holdMs: action.holdMs };
    });
    assert.equal(actualKeys(originalInput).length, 1); assert.deepEqual(actualKeys(originalInput), actualKeys(replayInput));
    assert(e.archives.some((a: any) => a.kind === 'historical' && a.value.id === e.association.audio.jobId));
  } else assert.equal((await original(join(e.project.root, 'index.html'))).toString(), e.source);
  cases.push({ path, enhanced, traceEvents: n.events.length, toolArchives: n.details.length,
    mainRequests: e.wires.length, gatewayAttempts: e.gatewayWires.length, perceptionRequests: jobs.length,
    stockContentSha256: sha(stock.content), stockChars: stock.content.length, media });
}
for (const [path, hash] of originals) assert.equal(sha(await readFile(path)), hash);
const result = { protocol: 'audiovisual-event-repair-independent-audit-v1', passed: true, cases,
  originals: [...originals].map(([path, sha256]) => ({ path, sha256 })), paidCalls: 0,
  realModelAutonomy: false, semanticSynchronization: 'unverified', acceptance: false, fullGoalComplete: false,
  limitation: 'Independent pixels, PCM, original timestamps, wire and source/replay evidence for one known signal fixture; no general event semantics, exact onset or real-model autonomy.' };
await writeFile(values.output, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ passed: true, originals: originals.size, cases, fullGoalComplete: false }));
