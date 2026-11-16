import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Independent, builtin-only, read-only audit of a direct native tool receipt.
// Never import Store, a production mapper, selector, submitter or verifier.
const { values } = parseArgs({ options: {
  native: { type: 'string' }, decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.native && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const originals = new Map<string, { sha256: string; bytes: number }>();
async function original(path: string) {
  path = resolve(path);
  const bytes = await readFile(path), identity = { sha256: sha(bytes), bytes: bytes.length };
  if (originals.has(path)) assert.deepEqual(identity, originals.get(path), path);
  else originals.set(path, identity);
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
function hashed(v: any, key = 'sha256') {
  const { [key]: expected, ...body } = v; assert.equal(digest(body), expected);
}
async function database(path: string, owner: string) {
  await original(path);
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('BEGIN');
  let all: any[];
  try {
    all = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all()
      .map(r => ({ ...r, data: JSON.parse(String(r.data)) }));
  } finally { db.exec('ROLLBACK'); db.close(); }
  all.forEach(r => assert.equal(r.data.id, r.id));
  return {
    list: (kind: string) => all.filter(r => r.kind === kind && r.owner === owner).map(r => r.data),
    get: (kind: string, id: string) => {
      const found = all.find(r => r.kind === kind && r.id === id && r.owner === owner);
      assert(found, `Missing original ${kind}:${id}`); return found.data;
    },
  };
}
type Records = Awaited<ReturnType<typeof database>>;
function authenticateTrace(r: Records) {
  const events = r.list('trace-event'); let checked = 0;
  for (const head of r.list('trace-head')) {
    const chain = events.filter(e => e.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; checked++;
      if (e.payloadRef) {
        const p = r.get('trace-payload', e.payloadRef);
        assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, e.payloadSha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(checked, events.length);
  for (const d of r.list('tool-detail')) {
    const p = r.get('tool-payload', d.id);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(sha(p.text), d.sha256); assert.equal(p.text.length, d.payloadChars);
    assert.equal(events.filter(e => e.toolDetailRef === d.id && e.kind === 'tool.finished').length, 1);
  }
  return { events: checked, archives: r.list('tool-detail').length };
}
function wave(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  let format: Buffer | undefined, data: Buffer | undefined, offset = 0, p = 12;
  for (; p + 8 <= bytes.length;) {
    const tag = bytes.toString('ascii', p, p + 4), n = bytes.readUInt32LE(p + 4), end = p + 8 + n;
    assert(end <= bytes.length);
    if (tag === 'fmt ') { assert(!format); format = bytes.subarray(p + 8, end); }
    if (tag === 'data') { assert(!data); offset = p + 8; data = bytes.subarray(offset, end); }
    p = end + n % 2;
  }
  assert.equal(p, bytes.length); assert(format && data && format.length >= 16);
  assert.equal(format.readUInt16LE(0), 1); assert.equal(format.readUInt16LE(14), 16);
  const channels = format.readUInt16LE(2), rate = format.readUInt32LE(4), block = channels * 2;
  assert.equal(format.readUInt16LE(12), block); assert.equal(format.readUInt32LE(8), rate * block);
  assert.equal(data.length % block, 0);
  return { data, offset, channels, rate, block, count: data.length / block };
}
// Parse every physical Godot AVI media chunk and its terminal index. The outer
// Godot RIFF length is short; every actual chunk must still cover the file.
function avi(bytes: Buffer, pcm: ReturnType<typeof wave>, receipt: any) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'AVI ');
  assert(bytes.readUInt32LE(4) + 8 <= bytes.length);
  const chunks: any[] = []; let p = 12, media = false, indexed = false;
  for (; p + 8 <= bytes.length;) {
    const tag = bytes.toString('ascii', p, p + 4), size = bytes.readUInt32LE(p + 4), end = p + 8 + size;
    assert(end <= bytes.length);
    if (tag === 'LIST' && bytes.toString('ascii', p + 8, p + 12) === 'movi') {
      assert(!media && !indexed); media = true; let q = p + 12;
      for (; q + 8 <= end;) {
        const kind = bytes.toString('ascii', q, q + 4), n = bytes.readUInt32LE(q + 4);
        assert(['00db', '01wb'].includes(kind) && n > 0 && q + 8 + n <= end);
        chunks.push({ tag: kind, indexOffset: q - p - 8, dataOffset: q + 8, bytes: n,
          data: bytes.subarray(q + 8, q + 8 + n) });
        if (n % 2) assert.equal(bytes[q + 8 + n], 0);
        q += 8 + n + n % 2;
      }
      assert.equal(q, end);
    }
    if (tag === 'idx1') {
      assert(media && !indexed && end === bytes.length); indexed = true;
      assert.equal(size, chunks.length * 16);
      chunks.forEach((c, i) => {
        const q = p + 8 + i * 16;
        assert.equal(bytes.toString('ascii', q, q + 4), c.tag);
        assert.equal(bytes.readUInt32LE(q + 8), c.indexOffset);
        assert.equal(bytes.readUInt32LE(q + 12), c.bytes + c.bytes % 2);
      });
    }
    p = end + size % 2;
  }
  assert.equal(p, bytes.length); assert(media && indexed);
  assert.equal(chunks.length, receipt.video.frameCount * 2);
  const frames = Array.from({ length: chunks.length / 2 }, (_, i) => {
    const v = chunks[i * 2], a = chunks[i * 2 + 1];
    assert.equal(v.tag, '00db'); assert.equal(a.tag, '01wb');
    assert.equal(v.data.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.equal(v.data.subarray(-2).toString('hex'), 'ffd9');
    const first = i * pcm.rate / 60, end = (i + 1) * pcm.rate / 60;
    assert(Number.isInteger(first) && Number.isInteger(end));
    assert.equal(a.bytes, (end - first) * pcm.block);
    assert(a.data.equals(pcm.data.subarray(first * pcm.block, end * pcm.block)));
    return { frameIndex: i, seconds: i / 60,
      video: { dataOffset: v.dataOffset, bytes: v.bytes, sha256: sha(v.data) },
      audio: { dataOffset: a.dataOffset, bytes: a.bytes, sha256: sha(a.data),
        pcmDataOffset: pcm.offset + first * pcm.block, ptsSamples: first, firstSample: first,
        frameCount: end - first, endSample: end } };
  });
  assert.equal(pcm.count, frames.length * pcm.rate / 60);
  assert.deepEqual(receipt.video.frameSeconds, frames.map(f => f.seconds));
  return frames;
}
const decoder = resolve(values.decoder), decoderSha256 = sha(await original(decoder));
const auditorPath = resolve(import.meta.filename), auditorSha256 = sha(await original(auditorPath));
function decode(path: string, mode: 'native' | 'model' | 'reference-native' | 'reference-model') {
  const reference = mode.startsWith('reference-');
  const args = ['-hide_banner', '-xerror', '-err_detect', 'explode',
    ...(reference ? ['-copyts'] : []), '-i', path, '-map', '0:a:0', '-vn',
    ...(reference ? ['-af', mode === 'reference-native' ? 'asettb=1/sr,ashowinfo'
      : 'asettb=1/sr,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono']
      : mode === 'model' ? ['-ac', '1', '-ar', '24000'] : []),
    '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'];
  const result = spawnSync(decoder, args, { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  assert.ifError(result.error); assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr.toString().slice(-2000));
  const log = result.stderr.toString(), frames: any[] = []; let firstSample = 0;
  if (mode === 'reference-native') for (const line of log.split('\n')) {
    if (!line.includes('Parsed_ashowinfo_')) continue;
    const m = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\bfmt:\S+\s+channels:(\d+)\s+chlayout:\S+\s+rate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
    assert(m, line); assert.equal(Number(m[1]), frames.length);
    const pts = Number(m[2]), channels = Number(m[3]), rate = Number(m[4]), count = Number(m[5]);
    assert([pts, channels, rate, count].every(Number.isSafeInteger) && pts >= 0 && count > 0);
    frames.push({ ptsSamples: pts, firstSample, frameCount: count, rate, channels }); firstSample += count;
  }
  return { data: result.stdout, frames,
    proof: { args, pcmSha256: sha(result.stdout), bytes: result.stdout.length, logSha256: sha(log) } };
}
const e = await json(values.native);
assert.equal(e.version, 'native-av-timeline-diagnostic-v1'); assert.equal(e.passed, true);
assert.equal(e.failure, ''); assert.equal(e.semanticSynchronization, 'unverified');
assert.equal(e.wholeGameAcceptance, false); assert.deepEqual(e.sourcesAfter, e.sources);
for (const s of e.sources) assert.equal(sha(await original(s.path)), s.sha256, s.path);
const r = await database(join(e.root, 'local.sqlite'), e.owner);
const c = await database(join(e.root, 'cloud.sqlite'), e.owner);
const trace = authenticateTrace(r);
// This direct receipt has no ordinary Main/global tool observer. Authenticate
// its available chains but explicitly report the absent Main chain, never
// equate the evidence.json pages with HTTP-authenticated Main tool returns.
assert.equal(trace.events, 0); assert.equal(trace.archives, 0);
assert.deepEqual(r.list('subagent-task'), []); assert.deepEqual(c.list('generation'), []);
assert.deepEqual(r.list('playtest-audio-observation-intent'), e.audioIntents);
assert.deepEqual(c.list('perception-job'), e.perception);
assert.equal(e.modelRequests.length, 4); assert.equal(e.audioIntents.length, 4);
assert.equal(e.rejected.length, 24); assert(e.rejected.every((v: any) => typeof v.error === 'string' && v.error));
const decisionRequests = new Set<any>(e.requests);
type AuditedMedia = {
  play: any; container: Buffer; pcmBytes: Buffer; pcm: ReturnType<typeof wave>;
  frames: ReturnType<typeof avi>;
  clips: { metadata: any; bytes: Buffer; wav: ReturnType<typeof wave>; first: number }[];
  parent: any; proof: any;
};
const medias: AuditedMedia[] = [];
for (const savedPlay of [e.playtest, e.longPlaytest]) {
  const play = r.get('playtest', savedPlay.id), job = r.get('engine-job', play.engineJobId);
  assert.equal(play.status, 'passed'); assert.equal(play.completionReason, 'stop-when');
  assert.equal(play.sourceSha256, savedPlay.sourceSha256);
  assert.equal(job.status, 'completed'); assert.equal(job.projectId, e.project.id);
  assert.equal(play.sessionId, e.session); assert.equal(play.runId, e.run);
  assert.deepEqual(job.phases.map((v: any) => v.name), ['import', 'capture-setup', 'playtest']);
  assert(job.phases.every((v: any) => v.code === 0 && !v.signal && !v.errorCount));
  const input = r.get('engine-input', job.id); assert.equal(digest(input.files), input.sha256);
  assert.equal(input.sha256, play.sourceSha256); assert.equal(input.sha256, job.snapshot.sha256);
  for (const f of input.files) {
    const bytes = await original(join(e.project.root, f.path));
    assert.equal(sha(bytes), f.sha256); assert.equal(bytes.length, f.bytes);
  }
  const folder = join(e.root, 'playtests', e.owner, play.id);
  const movieFolder = join(e.root, 'engine-jobs', sha(e.owner), job.id, 'movie');
  const receipt = await json(join(movieFolder, 'receipt.json')); hashed(receipt, 'manifestSha256');
  assert.deepEqual(receipt, job.nativeMovie.receipt); assert.deepEqual(receipt, play.nativeMedia.movie);
  assert.deepEqual(await json(join(folder, 'native-media.json')), play.nativeMedia);
  assert.equal(receipt.decoderSha256, decoderSha256); assert.equal(receipt.sourceSha256, play.sourceSha256);
  assert.equal(receipt.clock, 'fixed-engine-time'); assert.equal(receipt.acceptance, false);
  assert.equal(receipt.semanticSynchronization, 'unverified');
  const path = join(movieFolder, 'original.avi'), container = await original(path);
  const pcmBytes = await original(join(movieFolder, 'mix.wav')), pcm = wave(pcmBytes);
  assert.equal(sha(container), receipt.container.sha256); assert.equal(container.length, receipt.container.bytes);
  assert.equal(sha(pcmBytes), receipt.pcm.sha256); assert.equal(pcmBytes.length, receipt.pcm.bytes);
  assert.equal(pcm.rate, 48000); assert.equal(pcm.channels, 2); assert.equal(pcm.count, receipt.pcm.frameCount);
  const frames = avi(container, pcm, receipt), native = decode(path, 'native'), model = decode(path, 'model');
  assert(native.data.equals(pcm.data)); assert.equal(model.data.length, pcm.count);
  const clips: AuditedMedia['clips'] = []; let first = 0;
  for (const a of play.nativeMedia.audioSamples) {
    hashed(a, 'manifestSha256');
    const bytes = await original(join(folder, 'native-' + a.id + '.wav')), wav = wave(bytes);
    assert.equal(sha(bytes), a.sha256); assert.equal(bytes.length, a.bytes);
    assert.equal(wav.rate, 24000); assert.equal(wav.channels, 1); assert.equal(wav.count, a.frameCount);
    assert.equal(a.offsetSeconds, first / 24000); assert.equal(a.sourceSha256, play.sourceSha256);
    assert.equal(a.parent.engineJobId, job.id); assert.equal(a.parent.movieManifestSha256, receipt.manifestSha256);
    assert.deepEqual(a.parent.container, receipt.container);
    assert.deepEqual(a.parent.exactPcm, { sha256: receipt.pcm.sha256, bytes: receipt.pcm.bytes,
      sampleRate: pcm.rate, channels: pcm.channels });
    assert(wav.data.equals(model.data.subarray(first * 2, (first + wav.count) * 2)));
    clips.push({ metadata: a, bytes, wav, first }); first += wav.count;
  }
  assert.equal(first * 2, pcm.count);
  const commands = r.list('godot-playtest-input').filter(v => v.jobId === job.id);
  const observations = r.list('godot-playtest-observation').filter(v => v.jobId === job.id);
  const commandBytes = await original(join(movieFolder, 'commands.json'));
  assert.equal(sha(commandBytes), receipt.commandsSha256); assert.deepEqual(JSON.parse(commandBytes.toString()), commands);
  const observationArtifact = job.artifacts.find((v: any) => v.path === 'playtest-observations.json'); assert(observationArtifact);
  const observationBytes = await original(join(e.root, 'engine-jobs', sha(e.owner), job.id, 'artifacts', observationArtifact.sha256));
  assert.equal(sha(observationBytes), receipt.observationsSha256);
  assert.deepEqual(observations, JSON.parse(observationBytes.toString()).map((v: any) => ({ ...v, id: job.id + ':' + v.id, jobId: job.id })));
  const recipeBytes = await original(join(folder, 'native-recipe.json')), recipe = JSON.parse(recipeBytes.toString());
  assert.equal(sha(recipeBytes), play.nativeInputRecipe.sha256);
  assert.equal(recipe.commandsSha256, receipt.commandsSha256);
  assert.equal(recipe.observationsSha256, receipt.observationsSha256);
  const traceBytes = await original(join(folder, 'trace.json')), nativeTrace = JSON.parse(traceBytes.toString());
  assert.equal(sha(traceBytes), recipe.traceSha256);
  const entries = nativeTrace.filter((v: any) => v.requestId);
  assert.equal(entries.length, commands.length - 1); assert.equal(recipe.commands.length, entries.length);
  assert.deepEqual(entries.map((v: any) => v.requestId), play.requestIds);
  for (const [i, entry] of entries.entries()) {
    const before = observations[i], after = observations[i + 1], command = commands[i];
    assert.equal(before.renderedFrame, before.engineFrame); assert.equal(after.renderedFrame, after.engineFrame);
    assert.equal(command.state, 'completed'); assert.equal(command.quit, false);
    assert.equal(entry.observation.id, before.id); assert.deepEqual(entry.observation.gameState, before.state);
    const operation = command.waitFrames === undefined ? 'PRESS_KEY' : 'WAIT';
    assert.equal(entry.decision.operation, operation); assert.equal(recipe.commands[i].operation, operation);
    assert.equal(after.engineFrame - before.engineFrame, operation === 'WAIT' ? 60 : 3);
    const executed = nativeTrace.filter((v: any) => v.after?.id === after.id);
    assert.equal(executed.length, 1); assert.equal(executed[0].executed, operation);
    assert.deepEqual(executed[0].after.gameState, after.state);
    const sent = [...decisionRequests].find(v => JSON.parse(v.reply).requestId === entry.requestId); assert(sent);
    assert.equal(sha(sent.raw), sent.sha256); assert.equal(sha(sent.reply), sent.replySha256);
    assert.deepEqual(JSON.parse(sent.raw).state.game_state, before.state);
    assert.equal(JSON.parse(sent.reply).answers.operation.choice, operation); decisionRequests.delete(sent);
  }
  const parent = { engineJobId: job.id, movieManifestSha256: receipt.manifestSha256,
    container: receipt.container, exactPcm: receipt.pcm, blocksSha256: digest(frames),
    commandsSha256: receipt.commandsSha256, observationsSha256: receipt.observationsSha256,
    driverSha256: receipt.driverSha256 };
  medias.push({ play, container, pcmBytes, pcm, frames, clips, parent, proof: {
    playtestId: play.id, containerSha256: sha(container), rawPcmSha256: sha(pcmBytes),
    rawPcmSamples: pcm.count, modelSamples: first, audioParents: clips.length,
    completedNativeDecisions: entries.length, blocksSha256: digest(frames),
    nativeDecode: native.proof, modelDecode: model.proof,
  } });
}
assert.equal(decisionRequests.size, 0); assert.equal(e.requests.length, 34);
const findMedia = (id: string) => { const m = medias.find(m => m.play.id === id); assert(m); return m; };
const requests = new Set<any>(e.modelRequests), audioProofs: any[] = [];
for (const job of c.list('perception-job')) {
  assert.equal(job.status, 'completed'); assert.equal(job.purpose, 'audio');
  assert.equal(job.ownerId, e.owner); assert.equal(job.projectId, e.project.id);
  assert.equal(job.sessionId, e.session); assert.equal(job.runId, e.run);
  const input = c.get('perception-input', job.id).input, request = c.get('perception-request', job.id);
  const response = c.get('perception-response', job.id), output = c.get('perception-output', job.id);
  assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256); hashed(request); hashed(response);
  assert.equal(request.inputSha256, job.inputSha256); assert.equal(request.jobId, job.id);
  assert.equal(response.jobId, job.id); assert.equal(response.requestArchiveSha256, request.sha256);
  assert.equal(response.transportOutcome, 'received'); assert.equal(response.httpStatus, 200);
  const sent = [...requests].find(v => v.sha256 === request.requestBodySha256); assert(sent); requests.delete(sent);
  assert.equal(sha(sent.raw), sent.sha256); assert.equal(sha(sent.reply), sent.replySha256);
  assert.equal(Buffer.byteLength(sent.raw), request.requestBodyBytes);
  assert.equal(response.requestBodySha256, sent.sha256);
  const body = JSON.parse(sent.raw), reply = JSON.parse(sent.reply);
  assert.equal(body.model, job.model); assert.equal(body.model, request.parameters.model);
  for (const [key, val] of Object.entries(request.parameters)) if (key !== 'modelSha256') assert.deepEqual(body[key], val);
  assert.equal(sha(body.model), request.parameters.modelSha256);
  assert.equal(body.messages[0].content, request.systemPrompt); assert.equal(sha(request.systemPrompt), request.systemPromptSha256);
  const prompt = body.messages[1].content.find((v: any) => v.type === 'text').text;
  const userText = body.messages[1].content.filter((v: any) => v.type === 'text').map((v: any) => v.text).join('\n');
  assert.equal(sha(userText), request.userTextSha256); assert.equal(userText.length, request.userTextOriginalChars);
  assert.equal(sha(request.sanitizedUserText), request.sanitizedUserTextSha256);
  assert.equal(output.text, reply.choices[0].message.content); assert.equal(sha(output.text), job.outputSha256);
  assert.equal(response.rawOutput.sha256, job.outputSha256); assert.equal(response.rawOutput.bytes, Buffer.byteLength(output.text));
  assert.equal(response.rawOutput.chars, output.text.length); assert.equal(response.providerResponseId, reply.id);
  assert.deepEqual(JSON.parse(output.text), job.result); assert.deepEqual(request.evidenceManifest, job.inputManifest);
  const uploaded = body.messages[1].content.filter((v: any) => v.type === 'input_audio');
  assert.equal(uploaded.length, input.audios.length); assert.equal(uploaded.length, job.inputManifest.length);
  const manifests = input.audios.map((a: any, i: number) => {
    const bytes = Buffer.from(a.data, 'base64');
    assert(bytes.equals(Buffer.from(uploaded[i].input_audio.data, 'base64')));
    return { id: a.id, kind: 'audio', sha256: sha(bytes), bytes: bytes.length,
      seconds: a.offsetSeconds, durationSeconds: a.durationSeconds, ...(a.clock ? { clock: a.clock } : {}) };
  });
  assert.deepEqual(manifests, job.inputManifest);
  assert.deepEqual(JSON.parse(prompt).evidence, manifests.map(({ sha256: _, bytes: __, ...v }: any) => v));
  const intent = e.audioIntents.find((v: any) => v.jobId === job.id); assert(intent);
  assert.equal(intent.requestId, job.requestId); assert.equal(intent.sourceVersion, job.sourceVersion);
  assert.equal(intent.sessionId, e.session); assert.equal(intent.runId, e.run);
  assert.equal(intent.referenceVersion, job.referenceVersion);
  const m = findMedia(intent.audio.playtestId), clip = m.clips.find(a => a.metadata.id === intent.audio.clipId); assert(clip);
  const start = intent.actualAudioWindow?.window.startSample ?? 0, end = intent.actualAudioWindow?.window.endSample ?? clip.wav.count;
  const actual = Buffer.from(input.audios[0].data, 'base64'), selected = wave(actual);
  assert.equal(selected.rate, 24000); assert.equal(selected.channels, 1);
  assert.equal(selected.count, end - start); assert.equal(sha(actual), intent.audio.sha256);
  assert.equal(intent.sha256, intent.audio.sha256);
  assert(selected.data.equals(clip.wav.data.subarray(start * 2, end * 2)));
  assert.equal(input.audios[0].offsetSeconds, clip.metadata.offsetSeconds + start / 24000);
  assert.equal(input.audios[0].durationSeconds, (end - start) / 24000);
  if (intent.actualAudioWindow) {
    const w = intent.actualAudioWindow;
    assert.equal(w.parent.sha256, clip.metadata.sha256);
    assert.deepEqual(w.parent.movie, clip.metadata.parent); assert.equal(w.parent.sourceSha256, m.play.sourceSha256);
    assert.equal(w.actual.sha256, sha(actual)); assert.equal(w.actual.frameCount, selected.count);
  }
  audioProofs.push({ jobId: job.id, intent, input, m, clip, start, end, proof: {
    jobId: job.id, inputSha256: job.inputSha256, requestArchiveSha256: request.sha256,
    requestBodySha256: sent.sha256, responseArchiveSha256: response.sha256, outputSha256: job.outputSha256,
    actualWindow: { startSample: start, endSample: end, samples: end - start, sha256: sha(actual) },
    parentSha256: clip.metadata.sha256, inputAudioCount: uploaded.length,
  } });
}
assert.equal(requests.size, 0); assert.equal(audioProofs.length, 4);
const pairs = audioProofs.filter(v => v.intent.reference); assert.equal(pairs.length, 1);
const paired = pairs[0], sample = paired.intent.reference.sample;
assert.equal(sample.pipelineVersion, 'reference-audio-window-v3-native-selection');
const ref = r.get('reference-media', paired.intent.reference.referenceId);
const folder = join(e.root, 'reference-media', sha(e.owner), ref.id);
const refPath = join(folder, 'original'), refBytes = await original(refPath);
assert.equal(sha(refBytes), ref.sha256); assert.equal(refBytes.length, ref.bytes);
assert.equal(sample.sourceSha256, ref.sha256); assert.equal(sample.decoderSha256, decoderSha256);
assert.equal(paired.intent.referenceVersion, ref.sha256);
assert((await original(join(e.root, 'separate-reference.nut'))).equals(refBytes));
const receipt = await json(join(folder, 'audio-container-v2/receipt.json')); hashed(receipt, 'manifestSha256');
assert.deepEqual(receipt, r.get('reference-audio-timeline', receipt.id));
assert.equal(receipt.referenceId, ref.id); assert.equal(receipt.projectId, e.project.id);
const t = receipt.timeline, evidence = await json(join(folder, 'audio-container-v2/native-frames.json'));
const refPcmBytes = await original(join(folder, 'audio-container-v2/audio.wav')), refPcm = wave(refPcmBytes);
assert.equal(sha(refPcmBytes), t.pcmSha256); assert.equal(refPcmBytes.length, t.pcmBytes);
assert.equal(t.sourceSha256, ref.sha256); assert.equal(t.decoderSha256, decoderSha256);
assert.equal(t.clock, 'original-container-pts'); assert.equal(t.pcmClock, 'decoded-frame-order');
assert.equal(t.semanticSynchronization, 'unverified'); assert.equal(refPcm.rate, 24000); assert.equal(refPcm.channels, 1);
const refNative = decode(refPath, 'reference-native'), refModel = decode(refPath, 'reference-model');
assert(refNative.frames.length);
assert(refNative.frames.every(f => f.rate === 44100 && f.channels === 1));
const nativeFrames = refNative.frames.map(({ rate: _, channels: __, ...v }) => v);
assert.deepEqual(nativeFrames, evidence.frames); assert.equal(digest(nativeFrames), t.decodedFramesSha256);
assert.equal(nativeFrames.length, t.decodedFrameCount);
const nativeCount = nativeFrames.reduce((n, f) => n + f.frameCount, 0);
assert.equal(refNative.data.length, nativeCount * 2); assert.equal(nativeCount, t.native.frameCount);
assert(refModel.data.equals(refPcm.data)); assert.equal(refPcm.count, t.frameCount);
const intervals: any[] = []; let gaps = 0, overlaps = 0;
nativeFrames.forEach((f, i) => {
  if (i) {
    const delta = f.ptsSamples - nativeFrames[i - 1].ptsSamples - nativeFrames[i - 1].frameCount;
    if (delta > 0) gaps++; if (delta < 0) overlaps++;
  }
});
for (const f of [...nativeFrames].sort((a, b) => a.ptsSamples - b.ptsSamples)) {
  const end = f.ptsSamples + f.frameCount, last = intervals.at(-1);
  if (last && last.endSample >= f.ptsSamples) last.endSample = Math.max(last.endSample, end);
  else intervals.push({ startSample: f.ptsSamples, endSample: end });
}
assert.deepEqual(intervals, evidence.intervals); assert.equal(digest(intervals), t.intervalsSha256);
assert.equal(t.native.gaps, gaps); assert.equal(t.native.overlaps, overlaps);
assert.equal(t.native.startSample, intervals[0].startSample); assert.equal(t.native.endSample, intervals.at(-1).endSample);
assert.equal(t.native.sampleRate, 44100); assert.equal(t.native.channels, 1);
assert.equal(t.totalIntervals, intervals.length); assert.equal(t.startSample, Math.floor(t.native.startSample * 24000 / 44100));
assert.equal(t.endSample, Math.ceil(t.native.endSample * 24000 / 44100));
assert.equal(t.durationSeconds, refPcm.count / 24000);
assert.equal(nativeCount, 8820); assert.equal(refPcm.count, 4800); assert.equal(intervals[0].startSample, 220500);
const parent = { timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256,
  pcmSha256: t.pcmSha256, decodedFramesSha256: t.decodedFramesSha256, nativeSampleRate: 44100 };
assert.deepEqual(sample.parent, parent);
const n = sample.window.native, nativeEnd = n.firstSample + n.endPtsSample - n.startPtsSample;
assert.equal(n.timelineReceiptId, receipt.id); assert.equal(n.timelineReceiptSha256, receipt.manifestSha256);
assert.equal(n.sampleRate, 44100);
let cursor = n.firstSample;
for (const f of nativeFrames) {
  if (f.firstSample + f.frameCount <= cursor || f.firstSample >= nativeEnd) continue;
  assert(f.firstSample <= cursor);
  assert.equal(f.ptsSamples + cursor - f.firstSample, n.startPtsSample + cursor - n.firstSample);
  cursor = Math.min(nativeEnd, f.firstSample + f.frameCount);
}
assert.equal(cursor, nativeEnd);
const from = Math.round(n.firstSample * 24000 / 44100), to = Math.round(nativeEnd * 24000 / 44100);
const segments = [{ firstSample: 0, frameCount: to - from, parentStartSample: from, parentEndSample: to,
  ptsSamples: n.startPtsSample, endPtsSamples: n.endPtsSample }];
assert.deepEqual(sample.segments, segments); assert.equal(sample.mappingSha256, digest(segments));
const submittedRef = Buffer.from(paired.input.audios[1].data, 'base64'), submittedRefPcm = wave(submittedRef);
assert(submittedRefPcm.data.equals(refPcm.data.subarray(from * 2, to * 2)));
assert.equal(sha(submittedRef), sample.audio.sha256); assert.equal(submittedRef.length, sample.audio.bytes);
assert.equal(submittedRefPcm.count, sample.audio.frameCount); assert.equal(sample.audio.offsetSeconds, 0);
const expectedClock = { version: 'audio-frame-order-clock-v1', clock: 'decoded-frame-order',
  originalClock: 'original-container-pts', sourceSha256: ref.sha256, timelineReceiptId: receipt.id,
  timelineReceiptSha256: receipt.manifestSha256, parentPcmSha256: t.pcmSha256,
  decodedFramesSha256: t.decodedFramesSha256, mappingSha256: digest(segments), nativeSampleRate: 44100,
  sampleRate: 24000, frameCount: to - from, segmentCount: segments.length,
  maximumModelSampleRoundingSeconds: 1 / 24000, semanticSynchronization: 'unverified' };
assert.deepEqual(paired.input.audios[1].clock, expectedClock);
const job = c.get('perception-job', paired.jobId);
const index = job.result.observations.findIndex((o: any) => o.evidenceId === 'reference-audio');
assert.equal(index, 5); const observation = job.result.observations[index];
assert.equal(observation.startSeconds, 0); assert.equal(observation.endSeconds, (to - from) / 24000);
const expectedRows = segments.map((s, i) => ({ index: i, segmentIndex: i,
  modelStartSample: s.firstSample, modelEndSample: s.firstSample + s.frameCount, ptsStartSample: s.ptsSamples,
  ptsEndSample: Math.min(s.endPtsSamples, Math.ceil(s.ptsSamples + s.frameCount * 44100 / 24000)),
  seconds: s.ptsSamples / 44100,
  endSeconds: Math.min(s.endPtsSamples, Math.ceil(s.ptsSamples + s.frameCount * 44100 / 24000)) / 44100,
  deltaFromPreviousSegmentSamples: i ? s.ptsSamples - segments[i - 1].endPtsSamples : null }));
const referencePages = e.pages.filter((v: any) => v.page.version === 'reference-audio-observation-times-v1');
assert.equal(referencePages.length, 2);
for (const { args, page: p } of referencePages) {
  assert.deepEqual(args.audioObservation, { jobId: job.id, observationIndex: index });
  assert.equal(args.playtestId, paired.m.play.id); assert.equal(args.audioClipId, paired.clip.metadata.id);
  assert.equal(args.captureKind, 'audiovisual'); assert.equal(args.timelineView, 'audio');
  assert.equal(p.jobId, job.id); assert.equal(p.jobStatus, 'completed'); assert.equal(p.status, 'mapped');
  assert.equal(p.inputSha256, job.inputSha256); assert.equal(p.outputSha256, job.outputSha256);
  assert.equal(p.referenceId, ref.id); assert.equal(p.sourceSha256, ref.sha256);
  assert.deepEqual(p.parent, parent); assert.equal(p.mappingSha256, digest(segments));
  assert.equal(p.observationIndex, index); assert.equal(p.observationSha256, digest(observation));
  assert.deepEqual(p.observation, observation); assert.deepEqual(p.unknowns, job.result.unknowns);
  assert.equal(p.clock, 'original-container-pts'); assert.equal(p.inputClock, 'decoded-frame-order');
  assert.equal(p.acceptance, false); assert.equal(p.semanticSynchronization, 'unverified');
  assert.equal(p.modelTimingAccuracy, 'unknown'); assert.equal(p.total, expectedRows.length);
  assert.deepEqual(p.rows, expectedRows.slice(p.offset, p.offset + p.rows.length));
  assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
  assert.deepEqual(p.playtest, { id: paired.m.play.id, audioClipId: paired.clip.metadata.id,
    sourceSha256: paired.m.play.sourceSha256, clock: 'fixed-engine-time' });
}
const actualPage = e.pages.find((v: any) => v.page.perception?.id === job.id && v.page.status === 'mapped'); assert(actualPage);
const a = actualPage.page, m: AuditedMedia = paired.m;
assert.equal(a.clock, 'fixed-engine-time'); assert.deepEqual(a.parent, m.parent);
assert.deepEqual(a.observation, job.result.observations[0]);
assert.deepEqual(a.modelWindow, { startSample: paired.start, endSample: paired.end,
  offsetSeconds: paired.start / 24000 });
const actualRows = m.frames.filter(f => f.audio.endSample > paired.start * 2 && f.audio.firstSample < paired.end * 2)
  .map((f, i) => {
    const start = Math.max(paired.start * 2, f.audio.firstSample), end = Math.min(paired.end * 2, f.audio.endSample);
    return { index: i, frameIndex: f.frameIndex, modelStartSample: start / 2, modelEndSample: end / 2,
      globalModelStartSample: start / 2, globalModelEndSample: end / 2, ptsStartSample: start, ptsEndSample: end,
      seconds: start / 48000, endSeconds: end / 48000,
      containerDataOffset: f.audio.dataOffset + (start - f.audio.firstSample) * 4,
      pcmDataOffset: m.pcm.offset + start * 4, sampleBytes: (end - start) * 4, originalAudioBlockSha256: f.audio.sha256 };
  });
assert.equal(a.total, actualRows.length); assert.deepEqual(a.rows, actualRows.slice(a.offset, a.offset + a.rows.length));
assert.equal(a.nextOffset, a.offset + a.rows.length < a.total ? a.offset + a.rows.length : null);
for (const row of a.rows) assert(m.container.subarray(row.containerDataOffset, row.containerDataOffset + row.sampleBytes)
  .equals(m.pcmBytes.subarray(row.pcmDataOffset, row.pcmDataOffset + row.sampleBytes)));
const unknown = e.pages.filter((v: any) => v.page.perception?.id === job.id && v.page.perception.status === 'unknown');
assert.equal(unknown.length, 1); assert.equal(unknown[0].page.status, 'unmapped');
assert.equal(unknown[0].page.observation, undefined); assert.deepEqual(unknown[0].page.unknowns, []);
assert.deepEqual(unknown[0].page.rows, []); assert.equal(unknown[0].page.nextOffset, null);
const compact = e.boundaryCases.find((v: any) => v.name === 'native paired reference independent clock'); assert(compact);
assert.equal(compact.budget, 1580); assert(JSON.stringify(compact.page).length <= compact.budget);
assert.deepEqual(compact.page.rows, expectedRows); assert.deepEqual(compact.page.playtest, referencePages[0].page.playtest);
assert.equal(compact.page.observationSha256, digest(observation)); assert.equal(compact.page.nextOffset, null);
const pairedRejections = e.rejected.filter((v: any) => v.name.startsWith('paired ')); assert.equal(pairedRejections.length, 4);
assert.equal(e.apiRequests.filter((v: any) => v.method === 'POST' && v.url === '/api/perception').length, 4);
// Refusal timing is asserted in the original native test; the direct receipt
// does not archive each HTTP body or a per-refusal request-count snapshot.
// Keep that distinction explicit instead of manufacturing authenticated wire.
for (const [path, identity] of originals) {
  const bytes = await readFile(path); assert.equal(sha(bytes), identity.sha256, path);
  assert.equal(bytes.length, identity.bytes, path);
}
const report = { version: 'paired-audio-reference-native-independent-audit-v1', passed: true,
  evidence: resolve(values.native), auditor: { path: auditorPath, sha256: auditorSha256 },
  decoder: { path: decoder, sha256: decoderSha256 }, scope: 'direct-native-tool-receipt',
  authentication: { localTraceEvents: trace.events, localToolArchives: trace.archives,
    mainHttpAuthenticated: false, nativeDecisionReceipts: e.requests.length,
    cloudOriginalInputAndWireAndOutput: audioProofs.length, returnedPages: 'direct-evidence-json',
    perRefusalHttpTiming: 'native-test-assertion-only' },
  media: medias.map(v => v.proof), submittedAudio: audioProofs.map(v => v.proof),
  reference: { referenceId: ref.id, sourceSha256: ref.sha256, timelineReceiptSha256: receipt.manifestSha256,
    nativeFrames: nativeFrames.length, nativeSamples: nativeCount, modelSamples: refPcm.count,
    submittedModelSamples: submittedRefPcm.count, originalPtsStart: n.startPtsSample, originalPtsEnd: n.endPtsSample,
    nativeSampleRate: 44100, modelSampleRate: 24000, mappingSha256: digest(segments),
    clock: expectedClock, nativeDecode: refNative.proof, modelDecode: refModel.proof,
    independentlyDerivedObservationRows: expectedRows, completedDirectPages: referencePages.length },
  pairedActual: { independentlyDerivedTotalRows: actualRows.length, displayedDirectRows: a.rows.length },
  unknownDirectPages: unknown.length, referenceContextDisplayedRows: compact.page.rows.length,
  pairedRejections, totalRejections: e.rejected.length, audioPosts: 4, unbilledProtocolFixture: true,
  semanticSynchronization: 'unverified', fullGoalComplete: false,
  remaining: ['Real-model autonomous complete game development', 'Original game event identity and stage coverage',
    'Continuous action and pixel fidelity', 'Complete sound and semantic audiovisual synchronization'],
  originalsUnchanged: [...originals].map(([path, v]) => ({ path, ...v })) };
assert(!originals.has(resolve(values.output)), 'Audit output must not replace an original');
await writeFile(values.output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: true, output: resolve(values.output),
  originalFiles: originals.size, cloudAudioJobs: audioProofs.length, referenceDirectPages: referencePages.length,
  nativeReferenceSamples: nativeCount, referenceModelSamples: refPcm.count, mainHttpAuthenticated: false }));
