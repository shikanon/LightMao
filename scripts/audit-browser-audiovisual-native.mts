import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { inspectPcm16Wav } from '../packages/shared/wav.ts';
import { inspectEvidenceMp4 } from '../packages/shared/video-evidence.ts';

// Independent reader. No Store, migration, input driver, model or task submitter.
// Fresh decoding writes only into a new private audit directory.
const { values } = parseArgs({ options: {
  main: { type: 'string' }, tools: { type: 'string' },
  events: { type: 'string', multiple: true }, boundaries: { type: 'string' },
  preflights: { type: 'string' }, output: { type: 'string' },
} });
assert(values.main && values.tools && values.boundaries && values.output && values.preflights);
assert.equal(values.events?.length, 2);
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const hashObject = (v: object) => sha(JSON.stringify(v));
async function json(path: string) { return JSON.parse(await readFile(path, 'utf8')); }
function pcmData(bytes: Buffer) {
  for (let at = 12; at + 8 <= bytes.length;) {
    const n = bytes.readUInt32LE(at + 4);
    if (bytes.toString('ascii', at, at + 4) === 'data') return bytes.subarray(at + 8, at + 8 + n);
    at += 8 + n + n % 2;
  }
  throw Error('No actual PCM data');
}
async function records(path: string) {
  const before = sha(await readFile(path)), db = new DatabaseSync(path, { readOnly: true });
  let rows: { kind: string; owner: string; data: string }[];
  db.exec('BEGIN');
  try {
    rows = db.prepare('SELECT kind,owner,data FROM records ORDER BY rowid').all() as typeof rows;
    db.exec('COMMIT');
  } finally { db.close(); }
  assert.equal(sha(await readFile(path)), before, 'Audit changed database: ' + path);
  const decoded = rows.map(r => ({ kind: r.kind, owner: r.owner, data: JSON.parse(r.data) }));
  return {
    path, sha256: before,
    all: (kind: string, owner?: string) => decoded.filter(r => r.kind === kind &&
      (owner === undefined || r.owner === owner)).map(r => r.data),
    get: (kind: string, id: string, owner?: string) => {
      const row = decoded.find(r => r.kind === kind && r.data.id === id &&
        (owner === undefined || r.owner === owner));
      assert(row, `Missing original ${kind}:${id}`); return row.data;
    },
  };
}
const auditDirectory = await newVerificationRun('audit-browser-audiovisual');
const executor = new IsolatedExecutor(join(auditDirectory, 'sandbox'));
assert.equal((await executor.ready()).available, true);
const binary = (await detectFfmpeg())!; assert(binary);
let decodeCount = 0;
async function decode(source: Buffer) {
  const dir = join(auditDirectory, 'decode-' + ++decodeCount); await mkdir(dir);
  await writeFile(join(dir, 'original.webm'), source, { flag: 'wx', mode: 0o600 });
  const lines: string[] = [];
  await runMediaProcess(executor, binary, dir, [
    '-xerror', '-copyts', '-i', 'original.webm',
    '-map', '0:v:0', '-an', '-vf', 'showinfo,scale=1:1:flags=area',
    '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pixels.rgb',
    '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_s16le', 'actual.wav',
  ], undefined, 30000, { maxOutputBytes: 1024 * 1024, stderrLine: s => lines.push(s) });
  await writeFile(join(dir, 'decode.log'), lines.join('\n'), { flag: 'wx', mode: 0o600 });
  const video: number[] = [], audio: { firstSample: number; ptsSamples: number; frameCount: number }[] = [];
  let samples = 0;
  for (const line of lines) {
    if (line.includes('Parsed_showinfo_')) {
      const row = line.match(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:([.\d-]+)/);
      if (row) { assert.equal(Number(row[1]), video.length); video.push(Number(row[3])); }
    }
    if (line.includes('Parsed_ashowinfo_')) {
      const row = line.match(/\bn:(\d+)\s+pts:(-?\d+).*?\brate:(\d+)\s+nb_samples:(\d+)/);
      if (row) {
        assert.equal(Number(row[1]), audio.length); assert.equal(Number(row[3]), 48000);
        audio.push({ firstSample: samples, ptsSamples: Number(row[2]), frameCount: Number(row[4]) });
        samples += Number(row[4]);
      }
    }
  }
  assert(video.length > 0 && audio.length > 0);
  const wav = await readFile(join(dir, 'actual.wav')), pcm = inspectPcm16Wav(wav, 6_000_000, 31);
  const pixels = await readFile(join(dir, 'pixels.rgb')); assert.equal(pixels.length, video.length * 3);
  assert.equal(samples, pcm.frameCount);
  const input = lines.join('\n').split('Stream mapping:')[0];
  assert.equal([...input.matchAll(/Stream #0:\d+[^\n]*Audio:/g)].length, 1);
  assert.equal([...input.matchAll(/Stream #0:\d+[^\n]*Video:/g)].length, 1);
  return { dir, video, audio, pcm, pixels, data: pcmData(wav) };
}
async function media(base: string, job: any) {
  assert.equal(job.status, 'passed'); assert.equal(job.inputActions, 1);
  assert.equal(job.videoSample.includeAudio, true);
  assert.equal(job.videoCapture.samples.length, 1); assert.equal(job.audioCapture.samples.length, 1);
  const v = job.videoCapture.samples[0], a = job.audioCapture.samples[0];
  const dir = join(base, 'playtests', job.ownerId, job.id);
  assert.deepEqual(await json(join(dir, v.id + '.json')), v);
  assert.deepEqual(await json(join(dir, a.id + '.json')), a);
  for (const m of [v, a]) {
    const { manifestSha256, ...body } = m;
    assert.equal(hashObject(body), manifestSha256); assert.equal(m.acceptance, false);
    assert.equal(m.playtestId, job.id); assert.equal(m.sourceSha256, job.sourceSha256);
  }
  const source = await readFile(join(dir, v.id + '.webm'));
  assert.equal(sha(source), v.webm.sha256); assert.equal(source.length, v.webm.bytes);
  assert.equal(v.audioCaptured, true); assert.equal(v.source.hostAudioMuted, true);
  const raw = await readFile(join(dir, v.id + '.audio-source.wav'));
  const model = await readFile(join(dir, a.id + '.wav'));
  const modelParent = await readFile(join(dir, v.id + '.audio-model.wav'));
  const webm = await readFile(join(dir, a.id + '.webm'));
  assert.equal(sha(raw), v.audio.rawPcm.sha256); assert.equal(raw.length, v.audio.rawPcm.bytes);
  assert.equal(sha(model), a.sha256); assert.equal(model.length, a.bytes); assert(model.equals(modelParent));
  assert.equal(sha(webm), a.webm.sha256); assert.equal(webm.length, a.webm.bytes);
  const rawPcm = inspectPcm16Wav(raw, 6_000_000, 31), modelPcm = inspectPcm16Wav(model, 1_800_000, 31);
  for (const [k, value] of Object.entries(rawPcm)) assert.equal(v.audio.rawPcm[k], value);
  for (const [k, value] of Object.entries(modelPcm)) assert.equal(a[k], value);
  assert.deepEqual(a.audiovisualParent, {
    videoClipId: v.id, videoManifestSha256: v.manifestSha256,
    containerSha256: v.webm.sha256, containerBytes: v.webm.bytes,
    rawPcmSha256: v.audio.rawPcm.sha256, rawPcmBytes: v.audio.rawPcm.bytes,
    rawSampleRate: rawPcm.sampleRate, rawChannels: rawPcm.channels,
    rawTimelineSha256: v.audio.timelineSha256, conversion: v.audio.conversion,
  });
  assert.equal(a.captureSessionId, v.source.captureId);
  assert.equal(a.offsetSeconds, v.offsetSeconds + v.audio.firstSeconds);
  const decoded = await decode(source);
  assert.deepEqual(decoded.video, v.timeline.frameSeconds);
  assert.deepEqual(decoded.audio, v.audio.frames);
  assert.equal(hashObject(v.audio.frames), v.audio.timelineSha256);
  assert(decoded.data.equals(pcmData(raw)), 'Sealed raw PCM differs from independent container decode');
  const trace = await json(join(dir, 'trace.json'));
  assert.equal(trace.filter((r: any) => r.executed === 'PRESS_KEY').length, 1);
  return { v, a, model, decoded, proof: {
    playtestId: job.id, containerSha256: sha(source), rawPcmSha256: sha(raw), modelSha256: sha(model),
    videoFrames: decoded.video.length, audioFrames: decoded.audio.length,
    pcmFrames: decoded.pcm.frameCount, inputActions: 1, manifestsVerified: true,
  } };
}
function audioRows(sample: Awaited<ReturnType<typeof media>>, page: any) {
  assert.deepEqual(page.parent, sample.a.audiovisualParent);
  assert.equal(page.acceptance, false); assert.equal(page.semanticSynchronization, 'unverified');
  assert.equal(page.total, sample.decoded.audio.length);
  for (const [i, row] of page.rows.entries()) {
    const index = page.offset + i, raw = sample.decoded.audio[index];
    assert.deepEqual(row, { index, ...raw,
      seconds: raw.ptsSamples / 48000, endSeconds: (raw.ptsSamples + raw.frameCount) / 48000,
      modelStartSample: Math.round(raw.firstSample / 2),
      modelEndSample: Math.min(sample.a.frameCount, Math.round((raw.firstSample + raw.frameCount) / 2)),
    });
  }
  assert.equal(page.nextOffset, page.offset + page.rows.length < page.total ? page.offset + page.rows.length : null);
}
try {
  const mainRoot = resolve(values.main), main = await json(join(mainRoot, 'receipt.json'));
  const runtime = await authenticateReferenceRuntime(main.runtime.root, main.runtime.sha256);
  assert.equal(main.paidCalls, 0); assert.equal(main.gameFidelityAcceptance, false);
  const local = await records(join(mainRoot, 'agent/local.sqlite'));
  const mainJob = local.get('playtest', main.playtestId, main.owner), mainMedia = await media(join(mainRoot, 'agent'), mainJob);
  assert.equal(local.all('playtest', main.owner).length, 1);
  const chain = local.all('trace-event', main.owner).filter(r => r.traceId === main.runId).sort((a,b) => a.sequence - b.sequence);
  let previous = '', finished = 0;
  for (const [i, row] of chain.entries()) {
    const { hash, ...body } = row;
    assert.equal(row.sequence, i + 1); assert.equal(row.previousHash, previous);
    assert.equal(hashObject(body), hash); previous = hash;
    if (row.payloadRef) {
      const payload = local.get('trace-payload', row.payloadRef, main.owner);
      assert.equal(sha(payload.text), payload.sha256); assert.equal(payload.sha256, row.payloadSha256);
    }
    if (row.kind === 'tool.finished') {
      const detail = local.get('tool-detail', row.toolDetailRef, main.owner);
      const payload = local.get('tool-payload', detail.id, main.owner);
      assert.equal(sha(payload.text), detail.sha256); assert.equal(detail.state, 'completed'); assert.equal(detail.isError, false);
      finished++;
    }
  }
  const head = local.get('trace-head', main.runId, main.owner);
  assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous); assert.equal(finished, 5);
  assert.equal(local.get('run', main.runId, main.owner).status, 'completed');
  const modelRequests = chain.filter(r => r.kind === 'model.request');
  assert.equal(modelRequests.length, 6); assert.equal(main.requests.length, 6); assert.equal(main.gateway.length, 6);
  const wirePages: any[] = [];
  for (const [i, row] of modelRequests.entries()) {
    const declared = JSON.parse(local.get('trace-payload', row.payloadRef, main.owner).text);
    const gateway = main.gateway[i], raw = await readFile(join(mainRoot, 'request-' + (i + 1) + '.json'), 'utf8');
    assert.equal(sha(raw), main.requests[i].sha256); assert.equal(raw, main.requests[i].body);
    assert.equal(sha(gateway.body), gateway.sha256);
    const actual = JSON.parse(raw), forwarded = JSON.parse(gateway.body);
    assert.equal(hashObject(actual.messages), hashObject(forwarded.messages), 'Gateway/upstream messages differ');
    assert.equal(hashObject(actual.tools), hashObject(forwarded.tools), 'Gateway/upstream tool schemas differ');
    assert.equal(hashObject(actual.messages), hashObject(declared.messages), 'Trace/upstream messages differ');
    assert.equal(hashObject(actual.tools), hashObject(declared.tools), 'Trace/upstream tool schemas differ');
    if (i >= 4) {
      const message = actual.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'joint-main-' + i);
      const page = JSON.parse(message.content.split('\n')[1]); audioRows(mainMedia, page);
      assert(JSON.stringify(page).length <= 1580); assert(page.contextOmittedRows > 0);
      assert.equal(page.offset, wirePages.length ? wirePages.at(-1).nextOffset : 0);
      const detail = local.all('tool-detail', main.owner).find(d => d.runId === main.runId && d.toolCallId === 'joint-main-' + i);
      const original = JSON.parse(local.get('tool-payload', detail.id, main.owner).text);
      const archived = JSON.parse(original.result.content[0].text);
      audioRows(mainMedia, archived); assert.equal(archived.rows.length, 32);
      assert.equal(archived.offset, page.offset); assert.deepEqual(page.rows, archived.rows.slice(0, page.rows.length));
      wirePages.push(page);
    }
  }
  assert.deepEqual(main.visiblePages, wirePages);
  const toolsRoot = resolve(values.tools), tools = await json(join(toolsRoot, 'receipt.json'));
  assert.equal(tools.protocolCalls, 2); assert.equal(tools.paidProviderCalls, 0);
  assert.equal(tools.runtime.mode, 'working-tree-service-and-desktop');
  const toolDb = await records(join(toolsRoot, 'local/local.sqlite'));
  const play = toolDb.get('playtest', tools.playtestId), replay = toolDb.get('playtest', tools.replayId);
  assert.equal(toolDb.all('playtest').length, 2);
  const toolMedia = await media(join(toolsRoot, 'local'), play);
  const replayMedia = await media(join(toolsRoot, 'local'), replay);
  assert.deepEqual(play.videoSample, replay.videoSample);
  assert.notEqual(toolMedia.v.source.captureId, replayMedia.v.source.captureId);
  audioRows(toolMedia, tools.timeline); audioRows(toolMedia, tools.next);
  assert.equal(tools.next.offset, tools.timeline.nextOffset);
  const cloud = await records(join(toolsRoot, 'api.sqlite')), jobs = cloud.all('perception-job');
  assert.equal(jobs.length, 2); assert.equal(cloud.all('perception-request').length, 2);
  for (let i = 1; i <= 2; i++) {
    const raw = await readFile(join(toolsRoot, 'perception-request-' + i + '.json'), 'utf8'), wire = JSON.parse(raw);
    const parts = wire.messages[1].content;
    const archive = cloud.all('perception-request').find(r => r.requestBodySha256 === sha(raw)); assert(archive);
    const { sha256, ...archiveBody } = archive; assert.equal(hashObject(archiveBody), sha256);
    assert.equal(archive.requestBodyBytes, Buffer.byteLength(raw));
    const job = cloud.get('perception-job', archive.jobId); assert.equal(job.status, 'completed');
    if (i === 1) {
      assert.equal(job.id, tools.audioJobId);
      const transmitted = Buffer.from(parts.find((p: any) => p.type === 'input_audio').input_audio.data, 'base64');
      assert.equal(sha(transmitted), tools.audioWindow.actual.sha256);
      const window = tools.audioWindow.window;
      assert(pcmData(transmitted).equals(pcmData(toolMedia.model).subarray(window.startSample * 2, window.endSample * 2)));
      assert.deepEqual(tools.audioWindow.parent.audiovisualParent, toolMedia.a.audiovisualParent);
      assert.equal(parts.filter((p: any) => p.type === 'video_url').length, 0);
    } else {
      assert.equal(job.id, tools.videoJobId);
      const transmitted = Buffer.from(parts.find((p: any) => p.type === 'video_url').video_url.url.split(',')[1], 'base64');
      assert.equal(inspectEvidenceMp4(transmitted).audioCaptured, false);
      assert.equal(parts.filter((p: any) => p.type === 'input_audio').length, 0);
      assert.equal(sha(transmitted), tools.videoIntent.expectedManifest[0].sha256);
      assert.equal(tools.videoIntent.originalSha256, toolMedia.v.webm.sha256);
      assert.equal(tools.videoIntent.parentManifestSha256, toolMedia.v.manifestSha256);
    }
  }
  const events = [];
  for (const path of values.events!) {
    const root = resolve(path), receipt = await json(join(root, 'receipt.json'));
    assert.equal(receipt.runtime.sha256, runtime.sha256);
    assert.equal(await realpath(receipt.desktopRuntimeDirectory), join(runtime.root, 'dist/agent'));
    const bytes = await readFile(join(root, 'captured.webm'));
    assert.equal(sha(bytes), receipt.original.webmSha256);
    const decoded = await decode(bytes);
    assert.deepEqual(decoded.video, receipt.video.map((r: any) => r.seconds));
    assert.deepEqual(decoded.audio, receipt.audioFrames);
    const flashIndex = decoded.video.findIndex((_p, i) => decoded.pixels[i * 3] > 180); assert(flashIndex > 0);
    const count = 960, coefficient = 2 * Math.cos(2 * Math.PI * 880 / 48000);
    let toneSeconds: number | undefined;
    // Different measurement from the fixture: 20ms Goertzel, 5ms strides.
    for (let start = 0; start + count <= decoded.pcm.frameCount; start += 240) {
      let recent = 0, older = 0;
      for (let i = 0; i < count; i++) {
        const next = decoded.data.readInt16LE((start + i) * decoded.pcm.channels * 2) / 32768 +
          coefficient * recent - older;
        older = recent; recent = next;
      }
      const amplitude = 2 * Math.sqrt(recent ** 2 + older ** 2 - coefficient * recent * older) / count;
      if (amplitude > .06) {
        const frame = decoded.audio.find(r => start >= r.firstSample && start < r.firstSample + r.frameCount)!;
        toneSeconds = (frame.ptsSamples + start - frame.firstSample) / 48000; break;
      }
    }
    assert(toneSeconds !== undefined);
    const delta = toneSeconds - decoded.video[flashIndex];
    assert(Math.abs(delta - receipt.fixtureDelaySeconds) < .09);
    assert.equal(receipt.semanticAcceptance, false);
    events.push({ root, containerSha256: sha(bytes), flashSeconds: decoded.video[flashIndex],
      toneSeconds, measuredDelta: delta, requestedDelay: receipt.fixtureDelaySeconds,
      nativePixelsAndPcmVerified: true, pureToneFixtureOnly: true });
  }
  assert(Math.abs(events[1].measuredDelta - events[0].measuredDelta) > .25);
  const boundaryRoot = resolve(values.boundaries), boundary = await json(join(boundaryRoot, 'receipt.json'));
  assert.equal(boundary.runtime.sha256, runtime.sha256);
  assert.deepEqual(boundary.native, await json(join(boundaryRoot, 'native.json')));
  assert.equal(boundary.native.cases.length, 12);
  const timer = boundary.native.cases.find((c: any) => c.name === 'actual-joint-max-seconds');
  const timerBytes = await readFile(join(boundaryRoot, 'timer.webm'));
  assert.equal(sha(timerBytes), timer.result.webmSha256); assert.equal(timer.result.stopReason, 'max_seconds');
  const timerMedia = await decode(timerBytes); assert(timerMedia.video.length > 20 && timerMedia.audio.length > 10);
  for (const c of boundary.native.cases.filter((c: any) => c !== timer)) {
    assert.equal(c.result.status, 'unavailable'); assert(!('webmBase64' in c.result));
    assert(!('webmSha256' in c.result) && !('audioCaptured' in c.result));
  }
  const ended = boundary.native.cases.find((c: any) => c.name === 'native-source-revocation');
  assert.equal(ended.result.reason, 'VIDEO_TRACK_ENDED');
  assert(ended.events.some((e: any) => e.kind === 'audio' && e.isTrusted && e.readyState === 'ended'));
  const originals = [], preflights = [];
  for (const engine of ['three', 'godot']) {
    const originalRoot = '/private/tmp/lightmao-engine-evaluation-tools/' + engine + '-recording-11';
    const original = await json(join(originalRoot, 'receipt.json'));
    const originalDb = await records(join(originalRoot, 'api/server.sqlite'));
    originals.push({ engine, dbSha256: originalDb.sha256, dbUnchanged: true,
      generationStatuses: originalDb.all('generation', original.owner).map(g => ({ id: g.id, status: g.status })),
    });
    const preflight = await json(join(resolve(values.preflights), engine, 'receipt.json'));
    assert.equal(preflight.preflightPassed, true); assert.equal(preflight.passed, false);
    assert.equal(preflight.invocations[0].evaluatedRuntime.sha256, runtime.sha256);
    assert.deepEqual(preflight.caps, original.caps); assert.equal(preflight.invocations[0].maxMinutes, 45);
    assert.equal(preflight.promptSha256, original.promptSha256);
    assert.equal(preflight.reference.sha256, original.reference.sha256);
    assert(Object.values(preflight.counts).every(n => n === 0)); assert.equal(preflight.requests.length, 0);
    preflights.push({ engine, caps: preflight.caps, promptSha256: preflight.promptSha256,
      referenceSha256: preflight.reference.sha256, counts: preflight.counts, preflightPassed: true });
  }
  await authenticateReferenceRuntime(runtime.root, runtime.sha256);
  await writeFile(resolve(values.output), JSON.stringify({
    protocol: 'lightmao-browser-audiovisual-independent-audit-v1', verified: true, runtime,
    auditDirectory, decoder: binary, originalDatabasesUnchanged: true, originals, preflights,
    main: { root: mainRoot, dbSha256: local.sha256, media: mainMedia.proof, events: chain.length,
      toolArchives: finished, modelFixtureRequests: 6, visibleRows: wirePages.map(p => ({
        offset: p.offset, shown: p.rows.length, omitted: p.contextOmittedRows, nextOffset: p.nextOffset })),
      exactRequestsVerified: true, runtimeScope: 'full-frozen-API-Agent-desktop' },
    ordinaryTools: { root: toolsRoot, dbSha256: toolDb.sha256, apiDbSha256: cloud.sha256,
      media: toolMedia.proof, replay: replayMedia.proof, transmittedMediaRequests: 2,
      runtimeScope: 'working-tree-service-and-desktop; separate from frozen Main' },
    events, boundaries: { root: boundaryRoot, count: 12, actualEndedEvents: ended.events,
      individualAudioVideoClassifierEventsInjected: true, sourceRevocationHostGuardsIsolated: true },
    paidCalls: 0, gameFidelityAcceptance: false, fullGoalComplete: false,
    scope: 'joint-native-container/PCM/PTS, exact local protocol and frozen Main paging; no real-model semantic/full-game verdict',
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ output: resolve(values.output), verified: true,
    independentlyDecodedContainers: decodeCount, mainRequests: 6, paidCalls: 0, fullGoalComplete: false }));
} finally { await executor.close(); }
