import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { inspectPcm16Wav } from '../packages/shared/wav.ts';

// Read-only independent evidence audit. It imports no observation mapper,
// Store, task submitter or input driver. Decode only into a fresh private folder.
const { values } = parseArgs({ options: {
  main: { type: 'string', multiple: true }, tools: { type: 'string' }, output: { type: 'string' },
} });
assert.equal(values.main?.length, 2); assert(values.tools && values.output);
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
async function records(path: string) {
  const before = sha(await readFile(path)), db = new DatabaseSync(path, { readOnly: true });
  let rows: { kind: string; owner: string; data: string }[];
  db.exec('BEGIN');
  try { rows = db.prepare('SELECT kind,owner,data FROM records ORDER BY rowid').all() as typeof rows; db.exec('COMMIT'); }
  finally { db.close(); }
  assert.equal(sha(await readFile(path)), before);
  const all = rows.map(r => ({ ...r, data: JSON.parse(r.data) }));
  return { path, sha256: before,
    list: (kind: string, owner?: string) => all.filter(r => r.kind === kind && (!owner || owner === r.owner)).map(r => r.data),
    get: (kind: string, id: string, owner?: string) => {
      const row = all.find(r => r.kind === kind && r.data.id === id && (!owner || owner === r.owner));
      assert(row, `Missing original ${kind}:${id}`); return row.data;
    },
  };
}
function data(bytes: Buffer) {
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(at + 4);
    if (bytes.toString('ascii', at, at + 4) === 'data') return bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + size % 2;
  }
  throw Error('No PCM data');
}
const directory = await newVerificationRun('audit-audiovisual-times');
const executor = new IsolatedExecutor(join(directory, 'sandbox'));
assert.equal((await executor.ready()).available, true);
const binary = (await detectFfmpeg())!; assert(binary);
let decodedCount = 0;
async function media(base: string, play: any) {
  assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
  assert.equal(play.videoCapture.samples.length, 1); assert.equal(play.audioCapture.samples.length, 1);
  const v = play.videoCapture.samples[0], a = play.audioCapture.samples[0];
  const folder = join(base, 'playtests', play.ownerId, play.id);
  const original = await readFile(join(folder, v.id + '.webm'));
  const raw = await readFile(join(folder, v.id + '.audio-source.wav'));
  const model = await readFile(join(folder, a.id + '.wav'));
  for (const m of [v, a]) {
    const { manifestSha256, ...body } = m;
    assert.equal(digest(body), manifestSha256);
    assert.deepEqual(await json(join(folder, m.id + '.json')), m);
    assert.equal(m.playtestId, play.id); assert.equal(m.sourceSha256, play.sourceSha256);
    assert.equal(m.acceptance, false);
  }
  assert.equal(sha(original), v.webm.sha256); assert.equal(original.length, v.webm.bytes);
  assert.equal(sha(raw), v.audio.rawPcm.sha256); assert.equal(raw.length, v.audio.rawPcm.bytes);
  assert.equal(sha(model), a.sha256); assert.equal(model.length, a.bytes);
  assert(model.equals(await readFile(join(folder, v.id + '.audio-model.wav'))));
  const derived = await readFile(join(folder, a.id + '.webm'));
  assert.equal(sha(derived), a.webm.sha256); assert.equal(derived.length, a.webm.bytes);
  assert.deepEqual(a.audiovisualParent, {
    videoClipId: v.id, videoManifestSha256: v.manifestSha256,
    containerSha256: v.webm.sha256, containerBytes: v.webm.bytes,
    rawPcmSha256: v.audio.rawPcm.sha256, rawPcmBytes: v.audio.rawPcm.bytes,
    rawSampleRate: v.audio.rawPcm.sampleRate, rawChannels: v.audio.rawPcm.channels,
    rawTimelineSha256: v.audio.timelineSha256, conversion: v.audio.conversion,
  });
  assert.equal(a.offsetSeconds, v.offsetSeconds + v.audio.firstSeconds);
  const decodeFolder = join(directory, 'decode-' + ++decodedCount); await mkdir(decodeFolder);
  await writeFile(join(decodeFolder, 'original.webm'), original, { flag: 'wx', mode: 0o600 });
  const lines: string[] = [];
  await runMediaProcess(executor, binary, decodeFolder, [
    '-xerror', '-copyts', '-i', 'original.webm', '-map', '0:v:0', '-an',
    '-vf', 'showinfo,scale=1:1:flags=area', '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pixels.rgb',
    '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_s16le', 'actual.wav',
  ], undefined, 30000, { maxOutputBytes: 1024 * 1024, stderrLine: line => lines.push(line) });
  await writeFile(join(decodeFolder, 'decode.log'), lines.join('\n'), { flag: 'wx', mode: 0o600 });
  const video: number[] = [], audio: { firstSample: number; ptsSamples: number; frameCount: number }[] = [];
  let count = 0;
  for (const line of lines) {
    const picture = line.includes('Parsed_showinfo_') && line.match(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:([.\d-]+)/);
    if (picture) { assert.equal(Number(picture[1]), video.length); video.push(Number(picture[3])); }
    const frame = line.includes('Parsed_ashowinfo_') && line.match(/\bn:(\d+)\s+pts:(-?\d+).*?\brate:(\d+)\s+nb_samples:(\d+)/);
    if (frame) {
      assert.equal(Number(frame[1]), audio.length); assert.equal(Number(frame[3]), 48000);
      audio.push({ ptsSamples: Number(frame[2]), firstSample: count, frameCount: Number(frame[4]) });
      count += Number(frame[4]);
    }
  }
  assert.deepEqual(video, v.timeline.frameSeconds); assert.deepEqual(audio, v.audio.frames);
  assert.equal(digest(audio), v.audio.timelineSha256);
  const wav = await readFile(join(decodeFolder, 'actual.wav')), pcm = inspectPcm16Wav(wav, 6_000_000, 31);
  assert(data(wav).equals(data(raw))); assert.equal(count, pcm.frameCount);
  assert.equal(pcm.sampleRate, 48000); assert.equal(pcm.channels, 2);
  assert.deepEqual(pcm, Object.fromEntries(Object.entries(v.audio.rawPcm).filter(([k]) => !['sha256', 'bytes'].includes(k))));
  const modelPcm = inspectPcm16Wav(model, 1_800_000, 31);
  for (const [k, value] of Object.entries(modelPcm)) assert.equal(a[k], value);
  assert.equal((await json(join(folder, 'trace.json'))).filter((r: any) => r.executed === 'PRESS_KEY').length, 1);
  const pixels = await readFile(join(decodeFolder, 'pixels.rgb'));
  assert.equal(pixels.length, video.length * 3);
  const flashIndex = video.findIndex((_, i) => pixels[i * 3] > 180); assert(flashIndex > 0);
  const samples = data(wav), block = 480;
  let toneSeconds: number | undefined;
  for (const frame of audio) {
    for (let at = 0; at + block <= frame.frameCount; at += 240) {
      let real = 0, imaginary = 0;
      for (let j = 0; j < block; j++) {
        const sample = samples.readInt16LE((frame.firstSample + at + j) * 4) / 32768;
        const angle = 2 * Math.PI * 880 * j / 48000;
        real += sample * Math.cos(angle); imaginary += sample * Math.sin(angle);
      }
      if (2 * Math.hypot(real, imaginary) / block > .08) {
        toneSeconds = (frame.ptsSamples + at) / 48000; break;
      }
    }
    if (toneSeconds !== undefined) break;
  }
  assert(toneSeconds !== undefined);
  return { v, a, model, audio, proof: {
    playtestId: play.id, containerSha256: sha(original), rawPcmSha256: sha(raw), modelSha256: sha(model),
    audioFrames: audio.length, videoFrames: video.length,
    nonzeroAudioStartPts: audio[0].ptsSamples, gaps: audio.filter((f, i) => i &&
      f.ptsSamples > audio[i - 1].ptsSamples + audio[i - 1].frameCount).length,
    overlaps: audio.filter((f, i) => i && f.ptsSamples < audio[i - 1].ptsSamples + audio[i - 1].frameCount).length,
    flashSeconds: video[flashIndex], toneSeconds, measuredToneMinusFlashSeconds: toneSeconds - video[flashIndex],
  } };
}

function verifyPage(m: Awaited<ReturnType<typeof media>>, p: any, job: any) {
  assert.equal(p.version, 'browser-audiovisual-observation-times-v1');
  assert.equal(p.perception.id, job.id); assert.equal(p.perception.status, job.status);
  assert.equal(p.perception.inputSha256, job.inputSha256); assert.equal(p.perception.outputSha256, job.outputSha256);
  assert.deepEqual(p.parent, m.a.audiovisualParent);
  assert.equal(p.modelTimingAccuracy, 'unknown'); assert.equal(p.semanticSynchronization, 'unverified');
  assert.equal(p.maximumModelSampleRoundingSeconds, 1 / 24000); assert.equal(p.acceptance, false);
  if (job.status !== 'completed') {
    assert.equal(p.status, 'unmapped'); assert.equal(p.reason, 'job-not-completed');
    assert.equal(p.rows.length, 0); assert(!p.observation); return;
  }
  const obs = job.result.observations[p.observationIndex];
  assert.deepEqual(p.observation, obs); assert.equal(p.observationSha256, digest(obs));
  assert.deepEqual(p.unknowns, job.result.unknowns);
  if (p.status === 'unmapped') {
    assert.equal(p.rows.length, 0);
    if (p.reason === 'observation-without-time') assert(obs.startSeconds === undefined && obs.endSeconds === undefined);
    else {
      assert.equal(p.reason, 'point-at-exclusive-window-end');
      assert.equal(obs.startSeconds, p.modelWindow.offsetSeconds + (p.modelWindow.endSample - p.modelWindow.startSample) / 24000);
    }
    return;
  }
  const expected = m.audio.flatMap((f, frameIndex, frames) => {
    const start = Math.round(f.firstSample / 2), end = Math.min(m.a.frameCount, Math.round((f.firstSample + f.frameCount) / 2));
    const point = p.timing.kind === 'point';
    if (point ? p.timing.startSample < start || p.timing.startSample >= end
      : p.timing.startSample >= end || p.timing.endSample <= start) return [];
    const modelStartSample = Math.max(start, p.timing.startSample);
    const modelEndSample = point ? modelStartSample : Math.min(end, p.timing.endSample);
    const ptsStartSample = f.ptsSamples + modelStartSample * 2 - f.firstSample;
    const ptsEndSample = point ? ptsStartSample : f.ptsSamples + modelEndSample * 2 - f.firstSample;
    const previous = frames[frameIndex - 1];
    return [{ frameIndex, modelStartSample, modelEndSample, ptsStartSample, ptsEndSample,
      seconds: ptsStartSample / 48000, endSeconds: ptsEndSample / 48000,
      deltaFromPreviousFrameSamples: previous ? f.ptsSamples - previous.ptsSamples - previous.frameCount : null }];
  }).map((r, index) => ({ index, ...r }));
  const sampleStart = (obs.startSeconds - m.a.offsetSeconds) * 24000;
  assert(Math.abs(p.timing.startSample - sampleStart) < 1e-7);
  if (p.timing.kind === 'interval') assert(Math.abs(p.timing.endSample - (obs.endSeconds - m.a.offsetSeconds) * 24000) < 1e-7);
  assert.equal(p.total, expected.length); assert.deepEqual(p.rows, expected.slice(p.offset, p.offset + p.rows.length));
  assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
}

try {
  const proofs: any[] = [], runtimes: any[] = [], databases: any[] = [];
  for (const rootInput of values.main!) {
    const root = resolve(rootInput), receipt = await json(join(root, 'receipt.json'));
    assert.equal(receipt.version, 'browser-native-observation-times-main-v1');
    // Working-tree receipts are an explicitly different evidence mode. They
    // can prove their original media/HTTP/Trace, but do not authenticate a
    // frozen source snapshot or manufacture an absent historical source SHA.
    let runtime;
    if (receipt.runtime.mode === 'working-tree') {
      assert.equal(receipt.runtime.root, undefined); assert.equal(receipt.runtime.sha256, undefined);
      runtime = { mode: 'working-tree', sourceIdentity: 'not-recorded-in-receipt' };
    } else runtime = await authenticateReferenceRuntime(receipt.runtime.root, receipt.runtime.sha256);
    runtimes.push(runtime); assert.equal(receipt.paidCalls, 0); assert.equal(receipt.gameFidelityAcceptance, false);
    const local = await records(join(root, 'agent/local.sqlite')), cloud = await records(join(root, 'api/server.sqlite'));
    databases.push(local, cloud);
    const play = local.get('playtest', receipt.playtestId, receipt.owner), m = await media(join(root, 'agent'), play);
    assert.equal(local.list('playtest', receipt.owner).length, 1);
    assert.equal(local.list('playtest-audio-observation-intent', receipt.owner).length, 1);
    assert.equal(cloud.list('perception-job', receipt.owner).length, 1);
    const job = cloud.list('perception-job', receipt.owner)[0];
    assert.equal(job.status, 'completed');
    const intent = local.list('playtest-audio-observation-intent', receipt.owner)[0];
    assert.equal(intent.jobId, job.id); assert.equal(intent.requestId, job.requestId);
    assert.equal(intent.audio.sha256, job.inputManifest[0].sha256);
    const window = intent.actualAudioWindow;
    assert.deepEqual(window.parent.audiovisualParent, m.a.audiovisualParent);
    assert.deepEqual(window.window, { startSample: 100, endSample: 20000 });
    const wire = JSON.parse(await readFile(join(root, 'audio-request-1.json'), 'utf8'));
    const transmitted = Buffer.from(wire.messages[1].content.find((p: any) => p.type === 'input_audio').input_audio.data, 'base64');
    assert.equal(sha(transmitted), window.actual.sha256);
    assert(data(transmitted).equals(data(m.model).subarray(200, 40000)));
    const originalInput = cloud.get('perception-input', job.id, receipt.owner).input;
    assert.equal(sha(Buffer.from(originalInput.audios[0].data, 'base64')), sha(transmitted));
    assert.equal(originalInput.audios[0].offsetSeconds, window.actual.offsetSeconds);
    assert.equal(digest({ ...originalInput, requestId: undefined }), job.inputSha256);
    const originalOutput = cloud.get('perception-output', job.id, receipt.owner);
    assert.equal(sha(originalOutput.text), job.outputSha256);
    assert.deepEqual(JSON.parse(originalOutput.text).observations, job.result.observations);
    assert.equal(cloud.list('perception-request', receipt.owner).length, 1);
    const archivedAudio = cloud.list('perception-request', receipt.owner)[0], { sha256, ...requestBody } = archivedAudio;
    assert.equal(digest(requestBody), sha256);
    assert.equal(archivedAudio.requestBodySha256, sha(receipt.perceptionRequests[0].body));
    const chain = local.list('trace-event', receipt.owner).filter(r => r.traceId === receipt.runId).sort((a, b) => a.sequence - b.sequence);
    let previous = '', completedTools = 0;
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash;
      if (event.payloadRef) {
        const payload = local.get('trace-payload', event.payloadRef, receipt.owner);
        assert.equal(sha(payload.text), event.payloadSha256);
      }
      if (event.kind === 'tool.finished') completedTools++;
    }
    const head = local.get('trace-head', receipt.runId, receipt.owner);
    assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    assert.equal(completedTools, 8);
    const calls = chain.filter(r => r.kind === 'model.request'), wirePages: any[] = [];
    assert.equal(calls.length, 9);
    for (const [i, event] of calls.entries()) {
      const raw = await readFile(join(root, 'main-request-' + (i + 1) + '.json'), 'utf8');
      assert.equal(raw, receipt.mainRequests[i].body); assert.equal(sha(raw), receipt.mainRequests[i].sha256);
      const actual = JSON.parse(raw), gateway = receipt.gateway[i];
      assert.equal(sha(gateway.body), gateway.sha256);
      const declared = JSON.parse(local.get('trace-payload', event.payloadRef, receipt.owner).text);
      for (const upstream of [JSON.parse(gateway.body), declared]) {
        assert.equal(digest(upstream.messages), digest(actual.messages));
        assert.equal(digest(upstream.tools), digest(actual.tools));
      }
      if (i < 4) continue;
      const message = actual.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'observation-main-' + i);
      const page = JSON.parse(message.content.split('\n')[1]);
      assert(JSON.stringify(page).length <= 1580);
      const detail = local.list('tool-detail', receipt.owner).find(d => d.toolCallId === 'observation-main-' + i && d.runId === receipt.runId);
      assert(detail); assert.equal(detail.state, 'completed'); assert.equal(detail.isError, false);
      const payload = local.get('tool-payload', detail.id, receipt.owner);
      assert.equal(sha(payload.text), detail.sha256);
      const original = JSON.parse(payload.text), full = JSON.parse(original.result.content[0].text);
      assert.equal(original.arguments.audioObservation.jobId, job.id);
      assert.equal(original.arguments.audioObservation.observationIndex, full.observationIndex);
      verifyPage(m, full, job);
      for (const [k, value] of Object.entries(page.parent)) assert.equal(value, full.parent[k]);
      assert.equal(page.parentFieldsOmitted, 4); assert.equal(page.jobId, job.id);
      assert.equal(page.observationSha256, full.observationSha256);
      assert.equal(page.status, full.status); assert.equal(page.reason, full.reason);
      assert.equal(page.modelTimingAccuracy, 'unknown'); assert.equal(page.semanticSynchronization, 'unverified');
      assert.deepEqual(page.rows, full.rows.slice(0, page.rows.length));
      if (page.status === 'mapped') {
        assert(page.rows.length > 0);
        assert.equal(page.nextOffset, page.offset + page.rows.length < page.total ? page.offset + page.rows.length : null);
      }
      if (i === 5) assert.equal(page.offset, wirePages[0].nextOffset);
      wirePages.push(page);
    }
    assert.deepEqual(wirePages, receipt.visiblePages);
    const measured = m.proof.measuredToneMinusFlashSeconds;
    assert(receipt.observationDelay === 0 ? Math.abs(measured) < .18 : measured > .2 && measured < .55);
    proofs.push({ ...m.proof, root, observationDelay: receipt.observationDelay, traceEvents: chain.length,
      mainRequests: 9, audioRequests: 1, completeArchivedPages: 5, contextPageRows: wirePages.map(p => p.rows.length),
      modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified' });
  }
  const toolsRoot = resolve(values.tools!), tools = await json(join(toolsRoot, 'receipt.json'));
  const local = await records(join(toolsRoot, 'local/local.sqlite')), cloud = await records(join(toolsRoot, 'api.sqlite'));
  databases.push(local, cloud);
  const m = await media(join(toolsRoot, 'local'), local.get('playtest', tools.playtestId));
  const job = cloud.get('perception-job', tools.audioJobId);
  verifyPage(m, tools.observationTimes, job); verifyPage(m, tools.observationTimesNext, job);
  assert.equal(tools.observationTimesNext.offset, tools.observationTimes.nextOffset);
  assert.equal(tools.observationTimesNext.nextOffset, null);
  verifyPage(m, tools.unknownTimes, { ...job, status: 'unknown' });
  assert.equal(tools.protocolCalls, 2); assert.equal(tools.paidProviderCalls, 0);
  assert.equal(tools.runtime.mode, 'working-tree-service-and-desktop');
  for (const db of databases) assert.equal(sha(await readFile(db.path)), db.sha256);
  assert.deepEqual(runtimes[0].sha256, runtimes[1].sha256);
  await writeFile(resolve(values.output!), JSON.stringify({
    protocol: 'lightmao-audiovisual-observation-times-independent-audit-v1', verified: true,
    runtime: runtimes[0], directory, decoder: binary,
    originalDatabasesUnchanged: true, databases: databases.map(d => ({ path: d.path, sha256: d.sha256 })),
    main: proofs, tools: { ...m.proof, root: toolsRoot, completeIntervalSegments: tools.observationTimes.total,
      unknownJobUnmapped: true, runtime: tools.runtime },
    paidProviderCalls: 0, modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified',
    realModelSemanticValidation: false, fullGameFidelityAcceptance: false,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ verified: true, output: resolve(values.output!), decodedCount, paidProviderCalls: 0 }));
} finally { await executor.close(); }
