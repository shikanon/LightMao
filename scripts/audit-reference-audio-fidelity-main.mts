import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';

// Independent read-only audit. No Store, selector, mapper, verdict reader,
// coverage builder, perception submitter or input driver is imported.
const { values } = parseArgs({ options: { main: { type: 'string' }, output: { type: 'string' } } });
assert(values.main && values.output);
const root = resolve(values.main!), outputPath = resolve(values.output!);
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const json = async (p: string) => JSON.parse(await readFile(p, 'utf8'));
async function records(path: string) {
  const hash = sha(await readFile(path)), db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare('SELECT kind,owner,data FROM records ORDER BY rowid').all() as {
    kind: string; owner: string; data: string;
  }[];
  db.close(); assert.equal(sha(await readFile(path)), hash);
  const all = rows.map(r => ({ ...r, value: JSON.parse(r.data) }));
  return { path, sha256: hash,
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
    const n = bytes.readUInt32LE(at + 4), chunk = bytes.subarray(at + 8, at + 8 + n);
    assert.equal(chunk.length, n);
    if (bytes.toString('ascii', at, at + 4) === 'fmt ') fmt = chunk;
    if (bytes.toString('ascii', at, at + 4) === 'data') data = chunk;
    at += 8 + n + n % 2;
  }
  assert(fmt && data); assert.equal(fmt.readUInt16LE(0), 1); assert.equal(fmt.readUInt16LE(14), 16);
  const sampleRate = fmt.readUInt32LE(4), channels = fmt.readUInt16LE(2);
  assert.equal(data.length % (2 * channels), 0);
  return { data, sampleRate, channels, frameCount: data.length / (2 * channels) };
}
function union(rows: { startSample: number; endSample: number }[]) {
  const result: typeof rows = [];
  for (const row of rows.toSorted((a, b) => a.startSample - b.startSample || a.endSample - b.endSample)) {
    const last = result.at(-1);
    if (last && row.startSample <= last.endSample) last.endSample = Math.max(last.endSample, row.endSample);
    else result.push({ ...row });
  }
  return result;
}
const r = await json(join(root, 'receipt.json'));
assert.equal(r.version, 'reference-audio-fidelity-main-native-v1');
assert.equal(r.nativeCapture, true); assert.equal(r.protocolJudgmentsOnly, true);
assert.equal(r.paidCalls, 0); assert.equal(r.gameFidelityAcceptance, false);
const runtime = await authenticateReferenceRuntime(r.runtime.root, r.runtime.sha256);
const local = await records(join(root, 'agent/local.sqlite')), cloud = await records(join(root, 'api/server.sqlite'));
const owner = r.owner, directory = await newVerificationRun('audit-reference-audio-fidelity');
const executor = new IsolatedExecutor(join(directory, 'sandbox'));
assert.equal((await executor.ready()).available, true);
const binary = await detectFfmpeg(); assert(binary);
try {
  const reference = local.get('reference-media', r.referenceId, owner);
  assert.equal(reference.status, 'ready'); assert.equal(reference.sha256, r.original.sha256);
  const referenceFolder = join(root, 'agent/reference-media', sha(owner), reference.id);
  const original = await readFile(join(referenceFolder, 'original'));
  assert.equal(sha(original), reference.sha256); assert(original.equals(await readFile(r.original.path)));
  const receipt = local.list('reference-audio-timeline', owner)[0];
  assert.equal(local.list('reference-audio-timeline', owner).length, 1);
  const { manifestSha256, ...receiptBody } = receipt;
  assert.equal(digest(receiptBody), manifestSha256);
  const timeline = receipt.timeline;
  assert.equal(timeline.decoderSha256, binary.sha256);
  const sealedReference = await readFile(join(referenceFolder, 'audio-container-v2/audio.wav'));
  assert.equal(sha(sealedReference), timeline.pcmSha256);
  const framesFile = await json(join(referenceFolder, 'audio-container-v2/native-frames.json'));
  async function decodeAudio(name: string, original: Buffer, canonicalReference: boolean) {
    const folder = join(directory, name); await mkdir(folder);
    await writeFile(join(folder, 'original'), original, { flag: 'wx', mode: 0o600 });
    const lines: string[] = [];
    await runMediaProcess(executor, binary!, folder, [
      '-xerror', '-copyts', '-i', 'original', '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_s16le', 'native.wav',
    ], undefined, 30000, { maxOutputBytes: 1024 * 1024, stderrLine: line => lines.push(line) });
    await writeFile(join(folder, 'decode.log'), lines.join('\n'), { flag: 'wx', mode: 0o600 });
    let count = 0, sr = 0, channels = 0;
    const frames: { ptsSamples: number; firstSample: number; frameCount: number }[] = [];
    for (const line of lines) {
      const f = line.includes('Parsed_ashowinfo_') &&
        /\bn:(\d+)\s+pts:(-?\d+).*?\bchannels:(\d+).*?\brate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
      if (!f) continue;
      assert.equal(Number(f[1]), frames.length);
      sr ||= Number(f[4]); channels ||= Number(f[3]);
      assert.equal(Number(f[4]), sr); assert.equal(Number(f[3]), channels);
      frames.push({ ptsSamples: Number(f[2]), firstSample: count, frameCount: Number(f[5]) }); count += Number(f[5]);
    }
    const native = wave(await readFile(join(folder, 'native.wav')));
    assert.equal(native.sampleRate, sr); assert.equal(native.channels, channels); assert.equal(native.frameCount, count);
    await runMediaProcess(executor, binary!, folder, canonicalReference ? [
      '-xerror', '-err_detect', 'explode', '-copyts', '-i', 'original', '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono',
      '-c:a', 'pcm_s16le', 'model.wav',
    ] : ['-xerror', '-i', 'native.wav', '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', 'model.wav']);
    const model = wave(await readFile(join(folder, 'model.wav')));
    assert.equal(model.sampleRate, 24000); assert.equal(model.channels, 1);
    return { frames, native, model };
  }
  const source = await decodeAudio('reference', original, true);
  assert.deepEqual(source.frames, framesFile.frames); assert.equal(digest(source.frames), timeline.decodedFramesSha256);
  assert.deepEqual(union(source.frames.map(f => ({ startSample: f.ptsSamples, endSample: f.ptsSamples + f.frameCount }))),
    framesFile.intervals);
  assert.equal(source.native.sampleRate, 44100); assert.equal(source.frames.length, 2);
  assert.equal(timeline.native.overlaps, 1); assert.equal(source.native.frameCount, 1764);
  assert(source.model.data.equals(wave(sealedReference).data));
  const play = local.get('playtest', r.playtestId, owner);
  assert.equal(local.list('playtest', owner).length, 1); assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
  assert.equal(play.videoCapture.samples.length, 1); assert.equal(play.audioCapture.samples.length, 1);
  const v = play.videoCapture.samples[0], a = play.audioCapture.samples[0];
  const folder = join(root, 'agent/playtests', owner, play.id);
  for (const m of [v, a]) {
    const { manifestSha256, ...body } = m;
    assert.equal(digest(body), manifestSha256); assert.deepEqual(await json(join(folder, m.id + '.json')), m);
    assert.equal(m.sourceSha256, r.sourceSha256); assert.equal(m.acceptance, false);
  }
  const capturedOriginal = await readFile(join(folder, v.id + '.webm'));
  assert.equal(sha(capturedOriginal), v.webm.sha256);
  const actual = await decodeAudio('actual-browser', capturedOriginal, false);
  assert.deepEqual(actual.frames, v.audio.frames); assert.equal(digest(actual.frames), v.audio.timelineSha256);
  assert(actual.native.data.equals(wave(await readFile(join(folder, v.id + '.audio-source.wav'))).data));
  const sealedActual = await readFile(join(folder, a.id + '.wav'));
  assert.equal(sha(sealedActual), a.sha256); assert(actual.model.data.equals(wave(sealedActual).data));
  assert.equal(a.silent, false); assert.equal(a.captureSessionId, v.source.captureId);
  assert.equal(a.offsetSeconds, v.offsetSeconds + v.audio.firstSeconds);
  assert.deepEqual(a.audiovisualParent, { videoClipId: v.id, videoManifestSha256: v.manifestSha256,
    containerSha256: v.webm.sha256, containerBytes: v.webm.bytes,
    rawPcmSha256: v.audio.rawPcm.sha256, rawPcmBytes: v.audio.rawPcm.bytes,
    rawSampleRate: v.audio.rawPcm.sampleRate, rawChannels: v.audio.rawPcm.channels,
    rawTimelineSha256: v.audio.timelineSha256, conversion: v.audio.conversion });
  const inputTrace = await json(join(folder, 'trace.json'));
  assert.equal(inputTrace.filter((e: any) => e.executed === 'PRESS_KEY').length, 1);
  const intents = local.list('playtest-audio-observation-intent', owner);
  assert.equal(JSON.stringify(intents), r.originalIntents); assert.equal(intents.length, 2);
  assert.equal(cloud.list('perception-job', owner).length, 2); assert.equal(cloud.list('perception-request', owner).length, 2);
  const reviews: any[] = [];
  for (const [i, selection] of r.selections.entries()) {
    const n = selection.native, length = n.endPtsSample - n.startPtsSample;
    assert.equal(n.timelineReceiptId, receipt.id); assert.equal(n.timelineReceiptSha256, receipt.manifestSha256);
    assert.equal(n.sampleRate, source.native.sampleRate);
    const f = source.frames[i]; assert.equal(n.firstSample, f.firstSample);
    assert.equal(n.startPtsSample, f.ptsSamples); assert.equal(length, f.frameCount);
    assert.equal(source.frames[i].ptsSamples - source.frames[i].firstSample, n.startPtsSample - n.firstSample);
    const job = cloud.get('perception-job', r.observedJobs[i], owner), intent = intents.find(t => t.jobId === job.id);
    assert(intent); assert.deepEqual(job, r.originalJobs[i]); assert.equal(job.status, 'completed');
    assert.deepEqual(intent.reference.sample.window, selection);
    const referenceSample = intent.reference.sample, window = intent.actualAudioWindow;
    assert.deepEqual(window.window, { startSample: 100, endSample: 650 });
    const begin = Math.floor((2 * n.firstSample * 24000 + n.sampleRate) / (2 * n.sampleRate));
    const end = Math.floor((2 * (n.firstSample + length) * 24000 + n.sampleRate) / (2 * n.sampleRate));
    const mapping = [{ firstSample: 0, frameCount: end - begin, parentStartSample: begin, parentEndSample: end,
      ptsSamples: n.startPtsSample, endPtsSamples: n.endPtsSample }];
    assert.deepEqual(referenceSample.segments, mapping); assert.equal(referenceSample.mappingSha256, digest(mapping));
    const input = cloud.get('perception-input', job.id, owner).input;
    assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
    assert.equal(input.audios.length, 2);
    const wireRaw = await readFile(join(root, `audio-request-${i + 1}.json`), 'utf8');
    assert.equal(wireRaw, r.audioRequests[i].body); assert.equal(sha(wireRaw), r.audioRequests[i].sha256);
    const wire = JSON.parse(wireRaw), parts = wire.messages[1].content.filter((p: any) => p.type === 'input_audio');
    assert.equal(parts.length, 2);
    const bytes = parts.map((p: any) => Buffer.from(p.input_audio.data, 'base64'));
    assert(wave(bytes[0]).data.equals(actual.model.data.subarray(200, 1300)));
    assert(wave(bytes[1]).data.equals(source.model.data.subarray(begin * 2, end * 2)));
    for (const [j, clip] of input.audios.entries()) assert(Buffer.from(clip.data, 'base64').equals(bytes[j]));
    assert.equal(sha(bytes[0]), window.actual.sha256); assert.equal(sha(bytes[1]), referenceSample.audio.sha256);
    assert.deepEqual(input.audios[1].clock, job.inputManifest[1].clock);
    assert.equal(job.inputManifest[1].clock.mappingSha256, digest(mapping));
    const assessment = local.get('audio-assessment', job.requestId, owner), c = assessment.context;
    assert.equal(job.inputSha256, assessment.inputSha256); assert.equal(job.audioFidelityReview.contextSha256, digest(c));
    assert.deepEqual(c, intent.audioFidelityReview);
    assert.equal(c.actual.offsetSeconds, a.offsetSeconds + 100 / 24000);
    assert.equal(c.actual.durationSeconds, 550 / 24000); assert.equal(c.reference.offsetSeconds, 0);
    const result = cloud.get('perception-output', job.id, owner);
    assert.equal(sha(result.text), job.outputSha256); assert.deepEqual(JSON.parse(result.text).audioFidelityReview, job.result.audioFidelityReview);
    const verdict = job.result.audioFidelityReview;
    assert.equal(verdict.decision, 'faithful'); assert.equal(verdict.version, 'game-audio-fidelity-v2-frame-order');
    assert.deepEqual(verdict.criteria.map((c: any) => c.criterion).sort(), ['music', 'effects', 'speech', 'mix', 'timing'].sort());
    for (const criterion of verdict.criteria) for (const side of ['actual', 'reference']) {
      assert.equal(criterion.status, 'matched'); assert(criterion.confidence >= .85);
      assert.equal(criterion[side].startSeconds, c[side].offsetSeconds);
      assert.equal(criterion[side].endSeconds, c[side].offsetSeconds + c[side].durationSeconds);
    }
    // Request identity is independently linked to the original durable intent
    // rather than re-created with a current serializer or host identity helper.
    assert.equal(job.requestId, 'playtest-audio-observation:' + intent.id);
    assert.equal(intent.runId, job.runId); assert.equal(intent.sessionId, r.sessionId);
    const requestRecord = cloud.list('perception-request', owner).find(q => q.jobId === job.id || q.id === job.id);
    assert(requestRecord); const { sha256: requestSha, ...requestBody } = requestRecord;
    assert.equal(digest(requestBody), requestSha); assert.equal(requestRecord.requestBodySha256, sha(wireRaw));
    reviews.push({ jobId: job.id, native: { startSample: n.firstSample, endSample: n.firstSample + length },
      model: { startSample: begin, endSample: end }, pts: {
        startSample: Math.floor(n.startPtsSample * 24000 / n.sampleRate),
        endSample: Math.ceil(n.endPtsSample * 24000 / n.sampleRate) },
      actualPcmDataSha256: sha(wave(bytes[0]).data), referencePcmDataSha256: sha(wave(bytes[1]).data) });
  }
  const aggregate = local.list('audio-fidelity-coverage', owner)[0];
  assert.equal(local.list('audio-fidelity-coverage', owner).length, 1);
  const { id, ...body } = aggregate; assert.equal(digest(body), id);
  assert.equal(aggregate.version, 'audio-fidelity-coverage-v3-frame-order');
  assert.deepEqual(union(reviews.map(r => r.native)), [aggregate.nativeFrameOrderRequired]);
  assert.deepEqual(union(reviews.map(r => r.model)), [aggregate.parentPcmRequired]);
  assert.deepEqual(union(reviews.map(r => r.pts)), aggregate.requiredIntervals);
  assert.deepEqual(aggregate.reviews.map((a: any) => a.jobId).sort(), r.observedJobs.toSorted());
  const usedGateways = new Set<number>(), usedResponses = new Set<number>(), details: string[] = [];
  const signature = (b: any) => digest([b.messages, b.tools]);
  for (const run of r.runs) {
    const chain = local.list('trace-event', owner).filter(e => e.traceId === run.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous); assert.equal(digest(body), hash); previous = hash;
      if (event.payloadRef) assert.equal(sha(local.get('trace-payload', event.payloadRef, owner).text), event.payloadSha256);
    }
    const head = local.get('trace-head', run.id, owner); assert.equal(head.lastHash, previous); assert.equal(head.sequence, chain.length);
    const models = chain.filter(e => e.kind === 'model.request'), requests = r.requests.filter((q: any) => q.phase === run.phase);
    assert.equal(models.length, requests.length);
    for (const [i, m] of models.entries()) {
      const actual = JSON.parse(requests[i].body), declared = JSON.parse(local.get('trace-payload', m.payloadRef, owner).text);
      assert.equal(sha(requests[i].body), requests[i].sha256); assert.equal(signature(actual), signature(declared));
      const http = chain.filter(e => e.kind === 'model.http_request' && e.spanId === m.spanId);
      for (const [attempt, h] of http.entries()) {
        const p = JSON.parse(local.get('trace-payload', h.payloadRef, owner).text);
        assert.equal(p.attempt, attempt + 1);
        const index = r.gateway.findIndex((g: any, i: number) => !usedGateways.has(i) && g.sha256 === p.requestBody.sha256);
        assert(index >= 0); usedGateways.add(index);
        const gateway = r.gateway[index]; assert.equal(sha(gateway.body), gateway.sha256);
        assert.equal(Buffer.byteLength(gateway.body), p.requestBody.bytes); assert.equal(signature(JSON.parse(gateway.body)), signature(actual));
        const responseIndex = r.gatewayResponses.findIndex((g: any, i: number) => !usedResponses.has(i) &&
          g.phase === run.phase && g.bodySha256 === digest(JSON.parse(gateway.body)));
        assert(responseIndex >= 0); usedResponses.add(responseIndex);
        const response = r.gatewayResponses[responseIndex];
        assert.equal(response.statusCode, attempt === http.length - 1 ? 200 : 429);
        if (response.statusCode === 429) {
          const rejected = chain.filter(e => e.kind === 'model.http_response' && e.spanId === m.spanId)
            .map(e => JSON.parse(local.get('trace-payload', e.payloadRef, owner).text)).find(p => p.attempt === attempt + 1);
          assert.equal(rejected.body.receipt.submission, 'not_started');
        }
      }
    }
    for (const d of local.list('tool-detail', owner).filter(d => d.runId === run.id)) {
      const expectedFailure = run.phase === 'changed-parent' && d.name === 'inspect_playtest_capture';
      details.push(d.id); assert.equal(d.state, expectedFailure ? 'failed' : 'completed');
      assert.equal(d.isError, expectedFailure);
      const payload = local.get('tool-payload', d.id, owner); assert.equal(sha(payload.text), d.sha256);
      const raw = JSON.parse(payload.text), visible = r.visible.find((v: any) => v.toolCallId === d.toolCallId);
      assert(visible); assert.deepEqual(raw.arguments, visible.args);
      const wire = JSON.parse(r.requests[visible.request - 1].body).messages.find((m: any) => m.tool_call_id === d.toolCallId);
      assert.equal(wire.content, visible.text);
      if (!visible.page || d.isError) continue;
      const p = visible.page, full = JSON.parse(raw.result.content[0].text);
      assert(JSON.stringify(p).length <= 1580); assert.equal(p.wholeGameAcceptance, false);
      if (p.version === 'playtest-audio-review-context-v1') {
        assert.equal(p.observation.id, full.observation.id); assert.equal(p.observation.status, full.observation.status);
        assert.deepEqual(p.referenceAudio.window, full.referenceAudio.window);
        assert.deepEqual(p.actualWindow, { ...full.audioWindow.window,
          offsetSeconds: full.audioWindow.actual.offsetSeconds, durationSeconds: full.audioWindow.actual.durationSeconds });
        assert.equal(p.fidelityVerdict?.decision, run.phase === 'unknown' ? undefined : full.fidelityVerdict.decision);
      } else if (p.version === 'audio-fidelity-coverage-context-v1') {
        assert.equal(p.completeRecordedAudio, full.completeRecordedAudio); assert.equal(p.audioAssessmentRef, full.audioAssessmentRef);
        assert.equal(p.totalMissingIntervals, full.totalMissingIntervals);
        for (const key of ['native', 'parentPcm']) {
          assert.equal(p.frameOrderCoverage[key].totalMissingIntervals, full.frameOrderCoverage[key].totalMissingIntervals);
          assert.deepEqual(p.frameOrderCoverage[key].missingIntervals, full.frameOrderCoverage[key].missingIntervals.slice(0, p.frameOrderCoverage[key].missingIntervals.length));
        }
        if (run.phase === 'first') {
          assert.deepEqual(full.missingIntervals, []); assert.equal(full.completeRecordedAudio, false);
          assert.deepEqual(full.frameOrderCoverage.native.missingIntervals, [{ startSample: 1024, endSample: 1764 }]);
          assert.deepEqual(full.frameOrderCoverage.parentPcm.missingIntervals, [{ startSample: 557, endSample: 960 }]);
        }
        if (run.phase === 'unknown') {
          assert.equal(full.completeRecordedAudio, false); assert.equal(full.blockingReviewCount, 1);
          assert(full.reviews.some((v: any) => v.status === 'unverified'));
        }
      }
    }
  }
  assert.deepEqual(details, r.toolDetailIds); assert.equal(usedGateways.size, r.gateway.length);
  assert.equal(usedResponses.size, r.gatewayResponses.length);
  assert.equal(r.transport.filter((t: any) => t.method === 'POST').length, 2);
  assert(r.transport.filter((t: any) => ['unknown', 'restored', 'changed-parent'].includes(t.phase)).every((t: any) => t.method === 'GET'));
  for (const db of [local, cloud]) assert.equal(sha(await readFile(db.path)), db.sha256);
  await authenticateReferenceRuntime(r.runtime.root, r.runtime.sha256);
  await writeFile(outputPath, JSON.stringify({
    version: 'reference-audio-fidelity-main-independent-audit-v1', verified: true, root, directory, runtime, decoder: binary,
    databases: [local, cloud].map(({ path, sha256 }) => ({ path, sha256 })), originalDatabasesUnchanged: true,
    originalSha256: sha(original), nativeReferenceFrames: source.frames, nativeActualFrameCount: actual.frames.length,
    actualNativePcmDataSha256: sha(actual.native.data), actualModelPcmDataSha256: sha(actual.model.data),
    referenceModelPcmDataSha256: sha(source.model.data), reviews, aggregateId: id, mainRequests: r.requests.length,
    twoClipRequests: 2, restartsAndUnknownReadsNeverResubmit: true, parentChangeRejected: true,
    paidCalls: 0, realModelQualityVerified: false, semanticSynchronization: 'unverified', fullGameFidelityAcceptance: false,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ output: outputPath, verified: true, twoRealInputRequests: 2 }));
} finally { await executor.close(); }
