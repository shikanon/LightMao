import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';

// No Store, reference selector, timing mapper, provider submitter or acceptance
// helper is imported. Original SQLite/files are read only. Decode into a fresh
// private directory, independently inspect native PTS and rebuild submitted PCM.
const { values } = parseArgs({ options: {
  main: { type: 'string', multiple: true }, output: { type: 'string' },
  'saved-read': { type: 'boolean', default: false },
} });
const savedRead = values['saved-read'];
assert.equal(values.main?.length, savedRead ? 2 : 4); assert(values.output);
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const preserved = new Map<string, string>();
async function read(path: string) {
  const bytes = await readFile(path);
  if (savedRead) {
    path = resolve(path);
    const hash = sha(bytes);
    if (preserved.has(path)) assert.equal(hash, preserved.get(path));
    else preserved.set(path, hash);
  }
  return bytes;
}
const json = async (p: string) => JSON.parse((await read(p)).toString('utf8'));
async function records(path: string) {
  const before = sha(await read(path));
  let rows: { kind: string; owner: string; data: string }[];
  if (savedRead) {
    assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
    const result = spawnSync('python3', ['-c', [
      'import sqlite3,json,pathlib,sys',
      'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
      'print(json.dumps([dict(zip(("kind","owner","data"),r)) for r in c.execute("select kind,owner,data from records order by rowid")]))',
      'c.close()',
    ].join('\n'), path], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr);
    rows = JSON.parse(result.stdout);
  } else {
    const db = new DatabaseSync(path, { readOnly: true });
    db.exec('BEGIN');
    try { rows = db.prepare('SELECT kind,owner,data FROM records ORDER BY rowid').all() as typeof rows; db.exec('COMMIT'); }
    finally { db.close(); }
  }
  assert.equal(sha(await readFile(path)), before);
  const all = rows.map(r => ({ ...r, value: JSON.parse(r.data) }));
  return { path, sha256: before,
    list: (kind: string, owner: string) => all.filter(r => r.kind === kind && r.owner === owner).map(r => r.value),
    get: (kind: string, id: string, owner: string) => {
      const row = all.find(r => r.kind === kind && r.owner === owner && r.value.id === id);
      assert(row, `Missing original ${kind}:${id}`); return row.value;
    },
  };
}
function wave(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let fmt: Buffer | undefined, data: Buffer | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const count = bytes.readUInt32LE(at + 4), chunk = bytes.subarray(at + 8, at + 8 + count);
    assert.equal(chunk.length, count);
    if (bytes.toString('ascii', at, at + 4) === 'fmt ') fmt = chunk;
    if (bytes.toString('ascii', at, at + 4) === 'data') data = chunk;
    at += 8 + count + count % 2;
  }
  assert(fmt && data);
  const format = fmt.readUInt16LE(0) === 65534 ? fmt.readUInt16LE(24) : fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2), rate = fmt.readUInt32LE(4), bits = fmt.readUInt16LE(14);
  assert.equal(data.length % (channels * bits / 8), 0);
  return { format, channels, rate, bits, data, count: data.length / (channels * bits / 8) };
}
function union(rows: { startSample: number; endSample: number }[]) {
  const result: typeof rows = [];
  for (const row of rows.toSorted((a, b) => a.startSample - b.startSample || a.endSample - b.endSample)) {
    const previous = result.at(-1);
    if (previous && row.startSample <= previous.endSample) previous.endSample = Math.max(previous.endSample, row.endSample);
    else result.push({ ...row });
  }
  return result;
}
type NativeFrame = { ptsSamples: number; firstSample: number; frameCount: number };
// Prove a selection from independently decoded frames. The PTS/frame-order
// intercept must be identical in every intersected frame, and those frame
// intersections must account for every selected native sample exactly once.
function proveNativeSelection(n: any, frames: NativeFrame[], sr: number, receipt: any) {
  assert.deepEqual(Object.keys(n).sort(), [
    'timelineReceiptId', 'timelineReceiptSha256', 'sampleRate', 'startPtsSample', 'endPtsSample', 'firstSample',
  ].sort());
  assert.equal(n.timelineReceiptId, receipt.id); assert.equal(n.timelineReceiptSha256, receipt.manifestSha256);
  assert.equal(n.sampleRate, sr);
  for (const key of ['startPtsSample', 'endPtsSample', 'firstSample'])
    assert(Number.isSafeInteger(n[key]) && n[key] >= 0);
  const length = n.endPtsSample - n.startPtsSample, end = n.firstSample + length;
  assert(length > 0 && length <= 12 * sr && Number.isSafeInteger(end));
  const intersections = frames.flatMap((f, index) => {
    const start = Math.max(n.firstSample, f.firstSample), finish = Math.min(end, f.firstSample + f.frameCount);
    return finish > start ? [{ index, start, finish, intercept: f.ptsSamples - f.firstSample }] : [];
  });
  assert(intersections.length > 0);
  assert.equal(intersections[0].start, n.firstSample); assert.equal(intersections.at(-1)!.finish, end);
  assert.equal(intersections.reduce((sum, p) => sum + p.finish - p.start, 0), length);
  intersections.forEach((p, i) => {
    assert.equal(p.intercept, n.startPtsSample - n.firstSample, 'Selection must have one native PTS mapping');
    if (i) assert.equal(p.start, intersections[i - 1].finish);
  });
  return { firstSample: n.firstSample, endSample: end, frameIndexes: intersections.map(p => p.index) };
}
function independentSelections(frames: NativeFrame[], sr: number, receipt: any) {
  // Changes in PTS minus cumulative native sample position identify branch
  // boundaries; splitting those maximal branches at twelve seconds gives the
  // exact copyable selection sequence without consulting the saved selector.
  const boundaries = frames.flatMap((f, i) => !i ||
    f.ptsSamples - f.firstSample !== frames[i - 1].ptsSamples - frames[i - 1].firstSample ? [i] : []);
  boundaries.push(frames.length);
  return boundaries.slice(0, -1).flatMap((index, b) => {
    const first = frames[index], last = frames[boundaries[b + 1] - 1], selections = [];
    const branchEnd = last.firstSample + last.frameCount;
    for (let from = first.firstSample; from < branchEnd; from += 12 * sr) {
      const to = Math.min(branchEnd, from + 12 * sr), pts = first.ptsSamples + from - first.firstSample;
      selections.push({ native: { timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256,
        sampleRate: sr, startPtsSample: pts, endPtsSample: pts + to - from, firstSample: from } });
    }
    return selections;
  });
}
const directory = await newVerificationRun('audit-reference-audio');
const executor = new IsolatedExecutor(join(directory, 'sandbox'));
assert.equal((await executor.ready()).available, true);
const binary = await detectFfmpeg(); assert(binary);
const databases: Awaited<ReturnType<typeof records>>[] = [], proofs: any[] = [], runtimes: any[] = [];
try {
  for (const [caseIndex, input] of values.main!.entries()) {
    const root = resolve(input), r = await json(join(root, 'receipt.json'));
    assert.equal(r.version, 'reference-audio-main-native-v1');
    const runtime = savedRead ? r.runtime : await authenticateReferenceRuntime(r.runtime.root, r.runtime.sha256);
    runtimes.push(runtime);
    if (savedRead) {
      assert.deepEqual(runtime, { mode: caseIndex === 0 ? 'working-tree' : 'dist' });
      assert.equal(r.fixtureAuthored, true); assert.equal(r.kind, 'user-mp4'); assert.equal(r.exactMode, true);
      assert.deepEqual(r.sourceAtStart, r.sourceAtEnd);
      assert.deepEqual(r.sourceAtEnd.map((f: any) => f.path), [
        'apps/agent/reference-media.ts', 'apps/agent/reference-audio-container.ts',
        'apps/agent/reference-window-contract.ts', 'apps/agent/reference-audio-context.ts',
        'apps/agent/media-runtime.ts', 'apps/agent/isolation.ts', 'packages/shared/model-budget.ts',
        'packages/shared/agent-model-routing.ts', 'dist/agent/server.js', 'dist/api/server.js',
        'tests/reference-audio-main-native.test.ts',
      ]);
      for (const file of r.sourceAtEnd) assert.equal(sha(await read(file.path)), file.sha256);
      assert.deepEqual(r.savedAudioRead.before, r.savedAudioRead.after);
      assert.equal(r.savedAudioRead.mode, caseIndex === 0 ? 'missing' : 'changed');
      assert.equal(r.savedAudioRead.executorMethod, 'spawn'); assert.deepEqual(r.savedAudioRead.executions, []);
      assert.equal(r.savedAudioRead.currentDecoderSha256, caseIndex === 0 ? undefined : 'a'.repeat(64));
      assert.equal(r.savedAudioRead.savedDecoderSha256, binary.sha256);
      assert.equal(r.savedAudioRead.originalIntent, r.originalIntent);
      assert.equal(r.runs.filter((run: any) => run.phase === 'saved-read').length, 1);
    }
    assert.equal(r.paidCalls, 0); assert.equal(r.gameFidelityAcceptance, false);
    const local = await records(join(root, 'agent/local.sqlite')), cloud = await records(join(root, 'api/server.sqlite'));
    databases.push(local, cloud);
    const owner = r.owner, reference = local.get('reference-media', r.referenceId, owner);
    assert.equal(reference.status, 'ready'); assert.equal(reference.sha256, r.original.sha256);
    const folder = join(root, 'agent/reference-media', sha(owner), reference.id);
    const original = await read(join(folder, 'original'));
    assert.equal(sha(original), reference.sha256); assert.equal(original.length, reference.bytes);
    assert(original.equals(await read(r.original.path)));
    if (savedRead) {
      assert.equal(resolve(r.original.path), resolve('examples/游戏录屏.mp4'));
      assert.deepEqual(r.savedAudioRead.before.map((f: any) => resolve(f.path)),
        ['original', 'audio-container-v2/receipt.json', 'audio-container-v2/native-frames.json',
          'audio-container-v2/audio.wav'].map(name => resolve(folder, name)));
      for (const file of r.savedAudioRead.before) {
        const bytes = await read(file.path); assert.equal(bytes.length, file.bytes); assert.equal(sha(bytes), file.sha256);
      }
    }
    const receipt = local.list('reference-audio-timeline', owner)[0];
    assert.equal(local.list('reference-audio-timeline', owner).length, 1);
    const { manifestSha256, ...body } = receipt;
    assert.equal(digest(body), manifestSha256);
    assert.deepEqual(await json(join(folder, 'audio-container-v2/receipt.json')), receipt);
    const timeline = receipt.timeline;
    assert.equal(timeline.pipelineVersion, 'reference-audio-container-v2');
    assert.equal(timeline.sourceSha256, reference.sha256); assert.equal(timeline.decoderSha256, binary.sha256);
    assert.equal(timeline.clock, 'original-container-pts'); assert.equal(timeline.pcmClock, 'decoded-frame-order');
    assert.equal(timeline.semanticSynchronization, 'unverified');
    const framesFile = await json(join(folder, 'audio-container-v2/native-frames.json'));
    const sealed = await read(join(folder, 'audio-container-v2/audio.wav'));
    assert.equal(sha(sealed), timeline.pcmSha256); assert.equal(sealed.length, timeline.pcmBytes);
    const decode = join(directory, `decode-${caseIndex}`); await mkdir(decode);
    await writeFile(join(decode, 'original'), original, { flag: 'wx', mode: 0o600 });
    const lines: string[] = [];
    await runMediaProcess(executor, binary, decode, [
      '-xerror', '-err_detect', 'explode', '-copyts', '-i', 'original',
      '-map', '0:v:0', '-an', '-vf', 'settb=1/1000000,showinfo,scale=1:1:flags=area',
      '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pixels.rgb',
    ], undefined, 120000, { maxOutputBytes: 128 * 1024 * 1024, stderrLine: line => lines.push(line) });
    await runMediaProcess(executor, binary, decode, [
      '-xerror', '-err_detect', 'explode', '-copyts', '-i', 'original',
      '-map', '0:a:0', '-vn', '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_f32le', 'native.wav',
    ], undefined, 120000, { maxOutputBytes: 128 * 1024 * 1024, stderrLine: line => lines.push(line) });
    await writeFile(join(decode, 'decode.log'), lines.join('\n'), { flag: 'wx', mode: 0o600 });
    const video: { pts: number; duration: number }[] = [], audio: { ptsSamples: number; firstSample: number; frameCount: number }[] = [];
    let count = 0, sr = 0, channels = 0;
    for (const line of lines) {
      if (line.includes('Parsed_showinfo_')) {
        const f = /\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\S+\s+duration:\s*(-?\d+)/u.exec(line);
        if (f) { assert.equal(Number(f[1]), video.length); video.push({ pts: Number(f[2]), duration: Number(f[3]) }); }
      }
      if (line.includes('Parsed_ashowinfo_')) {
        const f = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\bchannels:(\d+)\s+chlayout:\S+\s+rate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
        if (f) {
          assert.equal(Number(f[1]), audio.length); sr ||= Number(f[4]); channels ||= Number(f[3]);
          assert.equal(Number(f[4]), sr); assert.equal(Number(f[3]), channels);
          audio.push({ ptsSamples: Number(f[2]), firstSample: count, frameCount: Number(f[5]) }); count += Number(f[5]);
        }
      }
    }
    assert.deepEqual(audio, framesFile.frames);
    const intervals = union(audio.map(f => ({ startSample: f.ptsSamples, endSample: f.ptsSamples + f.frameCount })));
    assert.deepEqual(intervals, framesFile.intervals);
    assert.equal(digest(audio), timeline.decodedFramesSha256); assert.equal(digest(intervals), timeline.intervalsSha256);
    const nativeBytes = await readFile(join(decode, 'native.wav')), native = wave(nativeBytes);
    assert.equal(native.format, 3); assert.equal(native.bits, 32);
    assert.equal(native.rate, sr); assert.equal(native.channels, channels); assert.equal(native.count, count);
    // Preserve the separate float-WAV re-encode as a diagnostic. Its changed
    // decoder frame format/packetization can differ at quantization boundaries;
    // it is not the declared original-container conversion protocol.
    await runMediaProcess(executor, binary, decode, [
      '-xerror', '-i', 'native.wav', '-map', '0:a:0', '-ac', '1', '-ar', '24000',
      '-c:a', 'pcm_s16le', 'alternate-float-model.wav',
    ]);
    // Independently execute the declared conversion directly from original
    // container frames. No reference decoder, saved mapper or Store is called.
    await runMediaProcess(executor, binary, decode, [
      '-xerror', '-err_detect', 'explode', '-copyts', '-i', 'original', '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono',
      '-c:a', 'pcm_s16le', 'independent-model.wav',
    ]);
    const independent = wave(await readFile(join(decode, 'independent-model.wav'))), model = wave(sealed);
    assert.equal(model.format, 1); assert.equal(model.channels, 1); assert.equal(model.rate, 24000); assert.equal(model.bits, 16);
    assert(independent.data.equals(model.data), 'Independent original-container conversion must reproduce every sealed model sample');
    const alternate = wave(await readFile(join(decode, 'alternate-float-model.wav')));
    const differences: { index: number; original: number; alternate: number }[] = [];
    assert.equal(alternate.count, model.count);
    let differenceCount = 0, maximumDelta = 0;
    for (let i = 0; i < model.count; i++) {
      const original = model.data.readInt16LE(i * 2), other = alternate.data.readInt16LE(i * 2);
      if (original !== other) {
        differenceCount++; maximumDelta = Math.max(maximumDelta, Math.abs(original - other));
        if (differences.length < 16) differences.push({ index: i, original, alternate: other });
      }
    }
    const alternateFloatReencode = { exactMatch: !differenceCount, differenceCount, maximumDelta, differences,
      authority: 'diagnostic-only-not-the-original-container-conversion', acceptance: false };
    assert.equal(timeline.frameCount, model.count); assert.equal(timeline.native.frameCount, count);
    assert.equal(timeline.native.sampleRate, sr); assert.equal(timeline.native.channels, channels);
    assert.equal(timeline.native.startSample, intervals[0].startSample);
    assert.equal(timeline.native.endSample, intervals.at(-1)!.endSample);
    const gaps = audio.filter((f, i) => i && f.ptsSamples > audio[i - 1].ptsSamples + audio[i - 1].frameCount).length;
    const overlaps = audio.filter((f, i) => i && f.ptsSamples < audio[i - 1].ptsSamples + audio[i - 1].frameCount).length;
    assert.equal(timeline.native.gaps, gaps); assert.equal(timeline.native.overlaps, overlaps);
    let durationProof: any;
    if (reference.durationEvidence) {
      const d = reference.durationEvidence;
      assert.equal(d.sourceSha256, sha(original)); assert.equal(d.decoderSha256, binary.sha256);
      assert.equal(d.observation, 'decoded-to-eof'); assert.equal(d.clock, 'original-container-pts');
      assert.equal(d.bound, 'maximum-observed-pts-or-known-exclusive-end'); assert.equal(d.continuousCoverage, false);
      assert.equal(d.containerDuration, 'unknown'); assert.equal(d.video.unknownFrameDurations, video.filter(f => !f.duration).length);
      assert.equal(d.video.frameCount, video.length); assert.equal(d.audio.frameCount, audio.length);
      assert.equal(d.video.framesSha256, sha(video.map(f => JSON.stringify(f) + '\n').join('')));
      assert.equal(d.audio.framesSha256, sha(audio.map(f => JSON.stringify({ pts: f.ptsSamples, frameCount: f.frameCount }) + '\n').join('')));
      assert.equal(d.video.firstPts, Math.min(...video.map(f => f.pts))); assert.equal(d.video.endPts, Math.max(...video.map(f => f.pts + f.duration)));
      assert.equal(d.audio.firstPts, intervals[0].startSample); assert.equal(d.audio.endPts, intervals.at(-1)!.endSample);
      assert.equal(d.audio.sampleCount, count); assert.equal(d.audio.sampleRate, sr); assert.equal(d.audio.channels, channels);
      assert.equal(d.durationSeconds, Math.max(d.video.endPts / 1_000_000, d.audio.endPts / sr));
      assert.equal(reference.durationSeconds, d.durationSeconds); durationProof = d;
    }
    const intent = local.get('reference-window-observation-intent', r.intentId, owner), sample = intent.sample;
    assert.equal(JSON.stringify(intent), r.originalIntent); assert.equal(intent.jobId, r.jobId);
    if (savedRead) {
      assert.equal(local.list('reference-window-observation-intent', owner).length, 1);
      assert.equal(local.list('playtest', owner).length, 0);
      assert.equal(reference.projectId, r.projectId); assert.equal(receipt.projectId, r.projectId);
      assert.equal(receipt.referenceId, reference.id);
      assert.equal(intent.ownerId, owner); assert.equal(intent.projectId, r.projectId);
      assert.equal(intent.referenceId, reference.id); assert.equal(intent.sourceVersion, sha(original));
      assert.equal(intent.purpose, 'audio'); assert.equal(intent.requestId, 'reference-window:' + intent.id);
      assert.equal(sample.decoderSha256, timeline.decoderSha256);
    }
    const exact = r.exactMode === true;
    assert.equal(sample.pipelineVersion, exact ? 'reference-audio-window-v3-native-selection' : 'reference-audio-window-v2');
    assert.deepEqual(sample.window, r.window); assert.equal(sample.parent.timelineReceiptId, receipt.id);
    assert.equal(sample.parent.timelineReceiptSha256, receipt.manifestSha256);
    assert.equal(sample.parent.pcmSha256, sha(sealed)); assert.equal(sample.parent.decodedFramesSha256, digest(audio));
    const pieces: any[] = [];
    let at = 0;
    let nativeSelectionProof: ReturnType<typeof proveNativeSelection> | undefined;
    const selections = independentSelections(audio, sr, receipt);
    if (exact) {
      nativeSelectionProof = proveNativeSelection(r.window.native, audio, sr, receipt);
      const n = r.window.native;
      assert((n.endPtsSample - n.startPtsSample) / sr < .1, 'Exact Main case must preserve a sub-0.1s selection');
      if (!r.kind.startsWith('joint-')) {
        assert.equal(sr, 44100);
        assert((n.startPtsSample * 1000) % sr !== 0 && (n.endPtsSample * 1000) % sr !== 0);
      }
      const project = (sample: number) => Math.min(model.count, Math.floor((2 * sample * 24000 + sr) / (2 * sr)));
      const begin = project(nativeSelectionProof.firstSample), end = project(nativeSelectionProof.endSample);
      assert(end > begin);
      at = end - begin;
      pieces.push({ firstSample: 0, frameCount: at, parentStartSample: begin, parentEndSample: end,
        ptsSamples: n.startPtsSample, endPtsSamples: n.endPtsSample });
    } else {
      const windowStart = Math.ceil(Math.round(r.window.startSeconds * 1000) * sr / 1000);
      const windowEnd = Math.ceil(Math.round((r.window.startSeconds + r.window.durationSeconds) * 1000) * sr / 1000);
      for (const f of audio) {
        const first = Math.max(windowStart, f.ptsSamples), last = Math.min(windowEnd, f.ptsSamples + f.frameCount);
        if (last <= first) continue;
        const begin = Math.min(model.count, Math.round((f.firstSample + first - f.ptsSamples) * 24000 / sr));
        const end = Math.min(model.count, Math.round((f.firstSample + last - f.ptsSamples) * 24000 / sr));
        if (begin === end) continue;
        const previous = pieces.at(-1);
        if (previous && previous.parentEndSample === begin && previous.endPtsSamples === first) {
          previous.parentEndSample = end; previous.endPtsSamples = last; previous.frameCount += end - begin;
        } else pieces.push({ firstSample: at, frameCount: end - begin, parentStartSample: begin,
          parentEndSample: end, ptsSamples: first, endPtsSamples: last });
        at += end - begin;
      }
    }
    assert.deepEqual(pieces, sample.segments); assert.equal(digest(pieces), sample.mappingSha256);
    const actualPcm = Buffer.concat(pieces.map(p => model.data.subarray(p.parentStartSample * 2, p.parentEndSample * 2)));
    const wireRaw = (await read(join(root, 'audio-request-1.json'))).toString('utf8'), wire = JSON.parse(wireRaw);
    assert.equal(r.audioRequests.length, 1); assert.equal(sha(wireRaw), r.audioRequests[0].sha256);
    const submitted = Buffer.from(wire.messages[1].content.find((p: any) => p.type === 'input_audio').input_audio.data, 'base64');
    assert(wave(submitted).data.equals(actualPcm)); assert.equal(sha(submitted), sample.audio.sha256);
    assert.equal(wave(submitted).count, at); assert.equal(sample.audio.frameCount, at);
    const job = cloud.get('perception-job', r.jobId, owner); assert.deepEqual(job, r.originalJob);
    assert.equal(job.status, 'completed'); assert.equal(job.requestId, intent.requestId);
    assert.equal(cloud.list('perception-job', owner).length, 1); assert.equal(cloud.list('perception-request', owner).length, 1);
    const originalInput = cloud.get('perception-input', job.id, owner).input;
    assert.equal(sha(Buffer.from(originalInput.audios[0].data, 'base64')), sha(submitted));
    assert.equal(digest({ ...originalInput, requestId: undefined }), job.inputSha256);
    assert.deepEqual(originalInput.audios[0].clock, job.inputManifest[0].clock);
    assert.equal(job.inputManifest[0].clock.mappingSha256, sample.mappingSha256);
    assert.equal(job.inputManifest[0].clock.segmentCount, pieces.length);
    assert.deepEqual(job.inputManifest[0].clock, {
      version: 'audio-frame-order-clock-v1', clock: 'decoded-frame-order', originalClock: 'original-container-pts',
      sourceSha256: sha(original), timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256,
      parentPcmSha256: sha(sealed), decodedFramesSha256: digest(audio), mappingSha256: digest(pieces),
      nativeSampleRate: sr, sampleRate: 24000, frameCount: at, segmentCount: pieces.length,
      maximumModelSampleRoundingSeconds: 1 / 24000, semanticSynchronization: 'unverified',
    });
    const output = cloud.get('perception-output', job.id, owner);
    assert.equal(sha(output.text), job.outputSha256);
    assert.deepEqual(JSON.parse(output.text).observations, job.result.observations);
    const requestRecord = cloud.list('perception-request', owner)[0], { sha256: requestHash, ...requestBody } = requestRecord;
    assert.equal(digest(requestBody), requestHash); assert.equal(requestRecord.requestBodySha256, sha(wireRaw));
    assert.equal(r.transport.filter((t: any) => t.method === 'POST' && t.url === '/api/perception').length, 1);
    assert(r.transport.filter((t: any) => t.phase !== 'initial').every((t: any) => t.method === 'GET'));
    if (savedRead) {
      const effects = r.transport.filter((t: any) => t.phase === 'saved-read');
      assert.equal(effects.length, 2);
      assert(effects.every((t: any) => t.method === 'GET' && t.url === '/api/perception/' + job.id));
      assert(Number.isSafeInteger(r.savedAudioRead.effectOffset) && r.savedAudioRead.effectOffset > 0);
      assert.equal(r.transport.findIndex((t: any) => t.phase === 'saved-read'), r.savedAudioRead.effectOffset);
      assert(r.transport.slice(r.savedAudioRead.effectOffset).every((t: any) => t.method === 'GET'));
    }
    const detailIds: string[] = [], pages: any[] = [];
    const gatewayUsed = new Set<number>(), upstreamUsed = new Set<number>(), responsesUsed = new Set<number>();
    const signature = (body: any) => digest([body.messages, body.tools]);
    for (const run of r.runs) {
      if (savedRead) {
        assert.deepEqual(local.get('run', run.id, owner), run.final);
        assert.equal(run.final.status, 'completed');
      }
      const chain = local.list('trace-event', owner).filter(e => e.traceId === run.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...eventBody } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous); assert.equal(digest(eventBody), hash);
        previous = hash;
        if (event.payloadRef) assert.equal(sha(local.get('trace-payload', event.payloadRef, owner).text), event.payloadSha256);
      }
      const head = local.get('trace-head', run.id, owner); assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
      const models = chain.filter(e => e.kind === 'model.request'), received = r.requests.filter((q: any) => q.phase === run.phase);
      assert.equal(models.length, received.length);
      for (const [modelIndex, event] of models.entries()) {
        const declared = JSON.parse(local.get('trace-payload', event.payloadRef, owner).text);
        const wire = received[modelIndex], index = r.requests.indexOf(wire), actual = JSON.parse(wire.body);
        assert(!upstreamUsed.has(index)); upstreamUsed.add(index);
        assert.equal(sha(wire.body), wire.sha256);
        assert.equal((await read(join(root, `main-request-${index + 1}.json`))).toString('utf8'), wire.body);
        assert.equal(signature(declared), signature(actual));
        const http = chain.filter(e => e.kind === 'model.http_request' && e.spanId === event.spanId);
        assert(http.length > 0);
        for (const [attemptIndex, h] of http.entries()) {
          const body = JSON.parse(local.get('trace-payload', h.payloadRef, owner).text);
          assert.equal(body.attempt, attemptIndex + 1);
          const gatewayIndex = r.gateway.findIndex((g: any, i: number) =>
            !gatewayUsed.has(i) && g.sha256 === body.requestBody.sha256);
          assert(gatewayIndex >= 0, 'Every HTTP attempt needs its actual native gateway bytes');
          gatewayUsed.add(gatewayIndex);
          const gateway = r.gateway[gatewayIndex];
          assert.equal(sha(gateway.body), gateway.sha256); assert.equal(Buffer.byteLength(gateway.body), body.requestBody.bytes);
          assert.equal(signature(JSON.parse(gateway.body)), signature(actual));
          const responseIndex = r.gatewayResponses.findIndex((g: any, i: number) =>
            !responsesUsed.has(i) && g.phase === run.phase && g.bodySha256 === digest(JSON.parse(gateway.body)));
          assert(responseIndex >= 0); responsesUsed.add(responseIndex);
          const response = r.gatewayResponses[responseIndex];
          if (attemptIndex === http.length - 1) assert.equal(response.statusCode, 200);
          else {
            assert.equal(response.statusCode, 429);
            const rejection = chain.filter(e => e.kind === 'model.http_response' && e.spanId === event.spanId)
              .map(e => JSON.parse(local.get('trace-payload', e.payloadRef, owner).text))
              .find(p => p.attempt === attemptIndex + 1);
            assert(rejection && rejection.status === 429 && rejection.body.complete);
            assert(['MODEL_RATE_WAIT', 'MODEL_CAPACITY_WAIT'].includes(rejection.body.receipt.code));
            assert.equal(rejection.body.receipt.submission, 'not_started');
          }
        }
      }
      const details = local.list('tool-detail', owner).filter(d => d.runId === run.id);
      for (const d of details) {
        detailIds.push(d.id); assert.equal(d.state, 'completed'); assert.equal(d.isError, false);
        const payload = local.get('tool-payload', d.id, owner); assert.equal(sha(payload.text), d.sha256);
        const originalTool = JSON.parse(payload.text);
        const visible = r.visible.find((v: any) => v.toolCallId === d.toolCallId);
        assert(visible); assert.equal(visible.name, d.name);
        const message = JSON.parse(r.requests[visible.request - 1].body).messages.find((m: any) => m.role === 'tool' && m.tool_call_id === d.toolCallId);
        assert.equal(message.content, visible.text);
        if (d.name !== 'list_references') continue;
        const p = JSON.parse(message.content.split('\n')[1]); assert.deepEqual(p, visible.page);
        const full = JSON.parse(originalTool.result.content[0].text);
        assert(JSON.stringify(p).length <= 1580); assert.equal(p.sourceSha256, sha(original));
        if (p.version !== 'reference-audio-observation-times-v1') {
          if (p.view === 'frames') {
            assert.deepEqual(p.frames, audio.slice(p.offset, p.offset + p.frames.length));
            assert.equal(p.nextOffset, p.offset + p.frames.length < audio.length ? p.offset + p.frames.length : null);
          }
          if (p.view === 'segments') {
            assert(exact); assert.equal(p.totalSelections, selections.length);
            assert.deepEqual(full.selections, selections.slice(full.offset, full.offset + full.selections.length));
            assert.deepEqual(p.selections, selections.slice(p.offset, p.offset + p.selections.length));
            assert(p.selections.length > 0);
            for (const row of p.selections) proveNativeSelection(row.native, audio, sr, receipt);
            assert.equal(p.contextOmittedRows, full.selections.length - p.selections.length);
            assert.equal(p.nextOffset, p.offset + p.selections.length < selections.length ? p.offset + p.selections.length : null);
            const copied = p.selections[0].native, actual = r.window.native;
            assert.equal(actual.timelineReceiptId, copied.timelineReceiptId);
            assert.equal(actual.timelineReceiptSha256, copied.timelineReceiptSha256);
            assert.equal(actual.startPtsSample - copied.startPtsSample, actual.firstSample - copied.firstSample);
            assert(actual.startPtsSample >= copied.startPtsSample && actual.endPtsSample <= copied.endPtsSample);
          }
          continue;
        }
        assert.equal(p.jobId, job.id); assert.equal(p.mappingSha256, digest(pieces));
        assert.equal(p.acceptance, false); assert.equal(p.semanticSynchronization, 'unverified'); assert.equal(p.modelTimingAccuracy, 'unknown');
        assert.equal(full.parent.timelineReceiptSha256, receipt.manifestSha256);
        if (exact) {
          assert.equal(p.parentFieldsOmitted, 2); assert.equal(p.inputSha256Omitted, true);
          assert.equal(full.inputSha256, job.inputSha256);
          assert.equal(p.unknownCount, full.unknowns.length);
          assert.equal(p.contextOmittedRows, full.rows.length - p.rows.length);
        }
        assert.equal(p.status, full.status); assert.equal(p.reason, full.reason); assert.deepEqual(p.rows, full.rows.slice(0, p.rows.length));
        if (run.phase === 'unknown') {
          assert.equal(full.status, 'unmapped'); assert.equal(full.rows.length, 0);
          assert.equal(full.jobStatus, 'unknown'); pages.push(p); continue;
        }
        const obs = job.result.observations[p.observationIndex];
        assert.deepEqual(full.observation, obs); assert.deepEqual(full.unknowns, job.result.unknowns);
        if ([1, 2].includes(p.observationIndex)) {
          assert.equal(p.status, 'unmapped'); assert.equal(p.rows.length, 0);
        } else {
          const point = p.observationIndex === 3;
          const pointSample = Math.min(500, Math.floor(at / 2));
          const start = point ? pointSample : 0, end = point ? pointSample : at;
          assert.equal(p.status, 'mapped'); assert.deepEqual(p.timing, { kind: point ? 'point' : 'interval', startSample: start, endSample: end });
          const expected = pieces.flatMap((piece, segmentIndex) => {
            const finish = piece.firstSample + piece.frameCount;
            if (point ? start < piece.firstSample || start >= finish : end <= piece.firstSample || start >= finish) return [];
            const from = Math.max(start, piece.firstSample), to = point ? from : Math.min(end, finish);
            const a = piece.ptsSamples + (from - piece.firstSample) * sr / 24000;
            const b = piece.ptsSamples + (to - piece.firstSample) * sr / 24000;
            const ptsStartSample = Math.min(piece.endPtsSamples, point ? Math.round(a) : Math.floor(a));
            const ptsEndSample = point ? ptsStartSample : Math.min(piece.endPtsSamples, Math.ceil(b));
            return [{ segmentIndex, modelStartSample: from, modelEndSample: to, ptsStartSample, ptsEndSample,
              seconds: ptsStartSample / sr, endSeconds: ptsEndSample / sr,
              deltaFromPreviousSegmentSamples: segmentIndex ? piece.ptsSamples - pieces[segmentIndex - 1].endPtsSamples : null }];
          }).map((row, index) => ({ index, ...row }));
          assert.equal(full.total, expected.length); assert.deepEqual(full.rows, expected.slice(full.offset, full.offset + full.rows.length));
          assert.equal(p.nextOffset, p.offset + p.rows.length < expected.length ? p.offset + p.rows.length : null);
          assert(p.rows.length > 0);
        }
        pages.push(p);
      }
    }
    assert.equal(upstreamUsed.size, r.requests.length); assert.equal(gatewayUsed.size, r.gateway.length);
    assert.equal(responsesUsed.size, r.gatewayResponses.length);
    assert.deepEqual(detailIds, r.toolDetailIds);
    const intervalPages = pages.filter(p => p.observationIndex === 0 && p.jobStatus === 'completed');
    const initialPages = r.visible.filter((v: any) => v.phase.startsWith('initial') &&
      v.page?.version === 'reference-audio-observation-times-v1' && v.page.observationIndex === 0);
    let cursor = 0;
    for (const v of initialPages) { assert.equal(v.page.offset, cursor); cursor += v.page.rows.length; }
    assert.equal(cursor, pieces.length); assert.equal(initialPages.at(-1).page.nextOffset, null);
    let savedAudioReadProof: any;
    if (savedRead) {
      const phaseTools = r.visible.filter((v: any) => v.phase === 'saved-read');
      assert.deepEqual(phaseTools.map((v: any) => v.name), ['load_capabilities', 'list_references', 'list_references']);
      const shown = phaseTools.filter((v: any) => v.name === 'list_references');
      assert.equal(shown.length, 2);
      assert.deepEqual(shown.map((v: any) => v.page.observationIndex), [0, 3]);
      for (const v of shown) {
        const initial = r.visible.find((candidate: any) => candidate.phase === (v.page.observationIndex === 0 ? 'initial' : 'edge') &&
          candidate.page?.version === v.page.version && candidate.page.observationIndex === v.page.observationIndex);
        assert(initial); assert.deepEqual(v.page, initial.page);
      }
      savedAudioReadProof = { mode: r.savedAudioRead.mode, savedDecoderSha256: timeline.decoderSha256,
        currentDecoderSha256: r.savedAudioRead.currentDecoderSha256 ?? null, executorMethod: 'spawn', executions: 0,
        jobId: job.id, intentId: intent.id, intentSha256: sha(r.originalIntent), files: r.savedAudioRead.before,
        getRequests: 2, observationIndexes: [0, 3], displayedRows: shown.map((v: any) => v.page.rows.length),
        mappingIdenticalBeforeAndAfterRestart: true, discoversUnknownJobs: false,
        sourceSnapshots: r.sourceAtEnd,
        authenticatedEvents: r.runs.reduce((n: number, run: any) => n +
          local.list('trace-event', owner).filter((e: any) => e.traceId === run.id).length, 0),
        archives: detailIds.length };
    }
    let event: any;
    if (r.original.captureRoot) {
      const pixels = await readFile(join(decode, 'pixels.rgb')); assert.equal(pixels.length, video.length * 3);
      const flashIndex = video.findIndex((_, i) => pixels[i * 3] > 180); assert(flashIndex > 0);
      let toneSeconds: number | undefined;
      const block = Math.round(sr * .01), stride = Math.round(sr * .005);
      for (const f of audio) {
        for (let pos = 0; pos + block <= f.frameCount; pos += stride) {
          let real = 0, imaginary = 0;
          for (let j = 0; j < block; j++) {
            const value = native.data.readFloatLE((f.firstSample + pos + j) * channels * 4);
            const angle = 2 * Math.PI * 880 * j / sr; real += value * Math.cos(angle); imaginary += value * Math.sin(angle);
          }
          if (2 * Math.hypot(real, imaginary) / block > .08) { toneSeconds = (f.ptsSamples + pos) / sr; break; }
        }
        if (toneSeconds !== undefined) break;
      }
      assert(toneSeconds !== undefined);
      const flashSeconds = video[flashIndex].pts / 1_000_000, delta = toneSeconds - flashSeconds;
      assert(r.original.delaySeconds === 0 ? Math.abs(delta) < .18 : delta > .2 && delta < .55);
      event = { flashSeconds, toneSeconds, delta, expectedDelaySeconds: r.original.delaySeconds };
    }
    proofs.push({ root, kind: r.kind, originalSha256: sha(original), videoFrames: video.length, audioFrames: audio.length,
      nativeRate: sr, nativeSamples: count, modelSamples: model.count, gaps, overlaps, originalIntervals: intervals.length,
      selectedSegments: pieces.length, submittedSamples: at, contextMappedRows: intervalPages.map(p => p.rows.length),
      mainRequests: r.requests.length, audioRequests: 1, restartsReadOnly: true, durationProof, event,
      independentPcmDataSha256: sha(independent.data), alternateFloatReencode,
      ...(savedRead ? { runtime, savedAudioRead: savedAudioReadProof } : {}),
      ...(exact ? { exactNativeSelection: r.window.native, nativeSelectionProof,
        selectableBranches: selections.length, selectedPcmDataSha256: sha(actualPcm) } : {}) });
  }
  if (savedRead) assert.deepEqual(proofs.map(p => p.kind), ['user-mp4', 'user-mp4']);
  else {
    assert.deepEqual(proofs.map(p => p.kind).sort(), ['joint-delayed', 'joint-same-time', 'nonzero', 'user-mp4'].sort());
    assert(runtimes.every(r => r.sha256 === runtimes[0].sha256));
  }
  assert(proofs.every(p => Boolean(p.exactNativeSelection) === Boolean(proofs[0].exactNativeSelection)));
  for (const db of databases) assert.equal(sha(await readFile(db.path)), db.sha256);
  for (const [path, hash] of preserved) assert.equal(sha(await readFile(path)), hash);
  await writeFile(resolve(values.output!), JSON.stringify({
    version: savedRead ? 'saved-reference-audio-read-independent-audit-v1'
      : proofs[0].exactNativeSelection ? 'reference-audio-main-independent-audit-v2-native-selection'
      : 'reference-audio-main-independent-audit-v1',
    verified: true, directory, decoder: binary, ...(savedRead ? { runtimes,
      decoderIndependence: 'saved-original-only', originalSqliteMode: 'ro-immutable',
      preservedFiles: Array.from(preserved, ([path, sha256]) => ({ path, sha256 })), finalByteRecheck: 'passed',
      auditImportsReferenceSelectors: false, fixtureAuthored: true } : { runtime: runtimes[0] }),
    originalDatabasesUnchanged: true, databases: databases.map(d => ({ path: d.path, sha256: d.sha256 })),
    proofs, paidCalls: 0, realModelAccuracyVerified: false, semanticSynchronization: 'unverified', fullGameFidelityAcceptance: false,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ output: resolve(values.output!), verified: true, originalContainers: proofs.length }));
} finally { await executor.close(); }
