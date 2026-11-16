import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Read only the original databases, archives, requests and media. Deliberately
// import no production mapper, Store, tool, submitter, driver or verifier.
const { values } = parseArgs({ options: {
  main: { type: 'string' }, direct: { type: 'string' }, control: { type: 'string' },
  decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.main && values.direct && values.control && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const sources: { path: string; sha256: string; bytes: number }[] = [];
async function original(path: string) {
  const bytes = await readFile(resolve(path));
  sources.push({ path: resolve(path), sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const json = async (path: string) => JSON.parse((await original(path)).toString());
function hashed(v: any, key = 'sha256') {
  const { [key]: expected, ...body } = v; assert.equal(digest(body), expected);
}
function subset(actual: any, full: any) {
  if (Array.isArray(actual)) {
    assert(Array.isArray(full)); assert.equal(actual.length, full.length);
    actual.forEach((v, i) => subset(v, full[i]));
  } else if (actual && typeof actual === 'object') {
    assert(full && typeof full === 'object');
    for (const [key, value] of Object.entries(actual)) subset(value, full[key]);
  } else assert.deepEqual(actual, full);
}
async function database(path: string, owner: string) {
  await original(path);
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('BEGIN');
  let rows: { kind: string; id: string; owner: string; data: string }[];
  try { rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all() as typeof rows; }
  finally { db.exec('ROLLBACK'); db.close(); }
  const all = rows.map(r => ({ ...r, data: JSON.parse(r.data) }));
  return {
    list: (kind: string, account = owner) => all.filter(r => r.kind === kind && r.owner === account).map(r => r.data),
    get: (kind: string, id: string, account = owner): any => {
      const row = all.find(r => r.kind === kind && r.id === id && r.owner === account);
      assert(row, `Missing original ${kind}:${id}`); return row.data;
    },
  };
}
type Records = Awaited<ReturnType<typeof database>>;
function trace(r: Records) {
  const events = r.list('trace-event'), payload = (event: any) => {
    const p = r.get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  let checked = 0;
  for (const head of r.list('trace-head')) {
    const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    let previous = '';
    for (const [i, e] of chain.entries()) {
      const { hash, ...body } = e;
      assert.equal(e.sequence, i + 1); assert.equal(e.previousHash, previous);
      assert.equal(digest(body), hash); previous = hash; checked++;
      if (e.payloadRef) payload(e);
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(checked, events.length);
  const archives = r.list('tool-detail').map(detail => {
    const p = r.get('tool-payload', detail.id);
    assert.equal(sha(p.text), detail.sha256);
    assert.equal(events.filter(v => v.kind === 'tool.finished' && v.toolDetailRef === detail.id).length, 1);
    return { detail, value: JSON.parse(p.text) };
  });
  return { events, payload, archives };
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
  assert.equal(format.readUInt16LE(12), block);
  assert.equal(format.readUInt32LE(8), rate * block); assert.equal(data.length % block, 0);
  return { data, offset, channels, rate, block, frames: data.length / block };
}
function avi(bytes: Buffer, receipt: any, pcm: ReturnType<typeof wave>) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'AVI ');
  // Installed Godot's outer RIFF size is short, but the physical terminal
  // index and every actual chunk must exactly cover the file.
  assert(bytes.readUInt32LE(4) + 8 <= bytes.length);
  const chunks: { tag: string; indexOffset: number; dataOffset: number; size: number; data: Buffer }[] = [];
  const streams: { header: Buffer; format: Buffer }[] = [];
  let main: Buffer | undefined, media = false, indexed = false, p = 12;
  function headers(start: number, end: number) {
    let q = start;
    for (; q + 8 <= end;) {
      const tag = bytes.toString('ascii', q, q + 4), n = bytes.readUInt32LE(q + 4), last = q + 8 + n;
      assert(last <= end);
      if (tag === 'avih') { assert(!main && n >= 56); main = bytes.subarray(q + 8, last); }
      if (tag === 'LIST' && bytes.toString('ascii', q + 8, q + 12) === 'strl') {
        let header: Buffer | undefined, format: Buffer | undefined, z = q + 12;
        for (; z + 8 <= last;) {
          const kind = bytes.toString('ascii', z, z + 4), length = bytes.readUInt32LE(z + 4);
          const finish = z + 8 + length; assert(finish <= last);
          if (kind === 'strh') { assert(!header && length === 48); header = bytes.subarray(z + 8, finish); }
          if (kind === 'strf') { assert(!format); format = bytes.subarray(z + 8, finish); }
          z = finish + length % 2;
        }
        assert.equal(z, last); assert(header && format); streams.push({ header, format });
      }
      q = last + n % 2;
    }
    assert.equal(q, end);
  }
  for (; p + 8 <= bytes.length;) {
    const tag = bytes.toString('ascii', p, p + 4), n = bytes.readUInt32LE(p + 4), end = p + 8 + n;
    assert(end <= bytes.length);
    if (tag === 'LIST' && bytes.toString('ascii', p + 8, p + 12) === 'hdrl') headers(p + 12, end);
    if (tag === 'LIST' && bytes.toString('ascii', p + 8, p + 12) === 'movi') {
      assert(!media && !indexed); media = true; let q = p + 12;
      for (; q + 8 <= end;) {
        const kind = bytes.toString('ascii', q, q + 4), size = bytes.readUInt32LE(q + 4);
        assert(['00db', '01wb'].includes(kind) && size > 0 && q + 8 + size <= end);
        if (size % 2) assert.equal(bytes[q + 8 + size], 0);
        chunks.push({ tag: kind, indexOffset: q - p - 8, dataOffset: q + 8, size,
          data: bytes.subarray(q + 8, q + 8 + size) });
        q += 8 + size + size % 2;
      }
      assert.equal(q, end);
    }
    if (tag === 'idx1') {
      assert(media && !indexed && end === bytes.length); indexed = true;
      assert.equal(n, chunks.length * 16);
      chunks.forEach((c, i) => {
        const q = p + 8 + i * 16;
        assert.equal(bytes.toString('ascii', q, q + 4), c.tag);
        assert.equal(bytes.readUInt32LE(q + 8), c.indexOffset);
        assert.equal(bytes.readUInt32LE(q + 12), c.size + c.size % 2);
      });
    }
    p = end + n % 2;
  }
  assert.equal(p, bytes.length); assert(main && media && indexed && streams.length === 2);
  assert.equal(main.readUInt32LE(16), receipt.video.frameCount);
  assert.equal(main.readUInt32LE(32), receipt.viewport.width); assert.equal(main.readUInt32LE(36), receipt.viewport.height);
  const v = streams[0], a = streams[1];
  assert.equal(v.header.toString('ascii', 0, 8), 'vidsMJPG');
  assert.equal(v.header.readUInt32LE(20), 1); assert.equal(v.header.readUInt32LE(24), 60);
  assert.equal(v.header.readUInt32LE(32), receipt.video.frameCount);
  assert.equal(v.format.readInt32LE(4), receipt.viewport.width);
  assert.equal(v.format.readInt32LE(8), receipt.viewport.height);
  assert.equal(a.header.toString('ascii', 0, 4), 'auds');
  assert.equal(a.header.readUInt32LE(20), pcm.block); assert.equal(a.header.readUInt32LE(24), pcm.rate * pcm.block);
  assert.equal(a.header.readUInt32LE(32), pcm.frames); assert.equal(a.format.readUInt16LE(0), 1);
  assert.equal(a.format.readUInt16LE(2), pcm.channels); assert.equal(a.format.readUInt32LE(4), pcm.rate);
  assert.equal(a.format.readUInt16LE(12), pcm.block); assert.equal(a.format.readUInt16LE(14), 16);
  assert.equal(chunks.length, receipt.video.frameCount * 2);
  const frames = Array.from({ length: receipt.video.frameCount }, (_, i) => {
    const picture = chunks[i * 2], sound = chunks[i * 2 + 1];
    assert.equal(picture.tag, '00db'); assert.equal(sound.tag, '01wb');
    assert.equal(picture.data.subarray(0, 3).toString('hex'), 'ffd8ff');
    assert.equal(picture.data.subarray(-2).toString('hex'), 'ffd9');
    const first = i * pcm.rate / 60, end = (i + 1) * pcm.rate / 60;
    assert(Number.isInteger(first) && Number.isInteger(end)); assert.equal(sound.size, (end - first) * pcm.block);
    assert(sound.data.equals(pcm.data.subarray(first * pcm.block, end * pcm.block)));
    return { frameIndex: i, seconds: i / 60,
      video: { dataOffset: picture.dataOffset, bytes: picture.size, sha256: sha(picture.data) },
      audio: { dataOffset: sound.dataOffset, bytes: sound.size, sha256: sha(sound.data),
        pcmDataOffset: pcm.offset + first * pcm.block, ptsSamples: first, firstSample: first,
        frameCount: end - first, endSample: end } };
  });
  assert.equal(pcm.frames, frames.length * pcm.rate / 60);
  return { frames, blocksSha256: digest(frames), chunks };
}
const decoder = resolve(values.decoder), decoderSha256 = sha(await original(decoder));
await original(import.meta.filename);
const harnessSource = (await original('apps/agent/godot-playtest-harness.ts')).toString();
const unescapeTemplate = (v: string) => v.replace(/\\(\\|t|n|r|`)/gu,
  (_, char: string) => ({ '\\': '\\', t: '\t', n: '\n', r: '\r', '`': '`' })[char]!);
const driverText = unescapeTemplate(harnessSource.match(/export const godotPlaytestHarness = `([\s\S]*?)`;/u)![1]
  .replace('${godotPlaytestMaxCommands}', '64').replace('${godotPlaytestWaitFrames}', '60'))
  .replace('\t\tallowed = []', '\t\tawait RenderingServer.frame_post_draw\n\t\tallowed = []')
  .replace('\t\tvar encoded = JSON.stringify(observation)',
    '\t\tobservation["renderedFrame"] = Engine.get_frames_drawn()\n\t\tvar encoded = JSON.stringify(observation)');
const setupText = (viewport: { width: number; height: number }) => unescapeTemplate(
  harnessSource.match(/return `([\s\S]*?)`;/u)![1]
    .replaceAll('${viewport.width}', String(viewport.width)).replaceAll('${viewport.height}', String(viewport.height)));
async function decode(path: string, audio = false) {
  const args = audio ? ['-xerror', '-i', path, '-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']
    : ['-xerror', '-i', path, '-map', '0:v:0', '-an', '-vf', 'showinfo,scale=1:1:flags=area',
      '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'];
  return new Promise<{ bytes: Buffer; times: number[]; logSha256: string; args: string[] }>((done, reject) => {
    const child = spawn(decoder, args, { stdio: ['ignore', 'pipe', 'pipe'] }), out: Buffer[] = [], logs: Buffer[] = [];
    let size = 0, logSize = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('error', reject);
    child.stdout.on('data', (b: Buffer) => { size += b.length; if (size > 16_000_000) child.kill('SIGKILL'); else out.push(b); });
    child.stderr.on('data', (b: Buffer) => { logSize += b.length; if (logSize > 4_000_000) child.kill('SIGKILL'); else logs.push(b); });
    child.on('close', (code, signal) => {
      clearTimeout(timer); const log = Buffer.concat(logs).toString();
      if (code || signal) { reject(Error('Independent decode failed: ' + log.slice(-2000))); return; }
      const pts = [...log.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:([0-9.-]+)/gu)];
      pts.forEach((m, i) => assert.equal(Number(m[1]), i));
      done({ bytes: Buffer.concat(out), times: pts.map(m => Number(m[3])), logSha256: sha(log), args });
    });
  });
}

async function media(root: string, r: Records, play: any, project: any, currentSupervisor = true) {
  assert.equal(play.status, 'passed'); assert.equal(play.completionReason, 'stop-when');
  const job = r.get('engine-job', play.engineJobId);
  assert.equal(job.status, 'completed'); assert.equal(job.stage, 'finished');
  assert.equal(job.projectId, project.id); assert.equal(job.runId, play.runId);
  assert.deepEqual(job.phases.map((p: any) => p.name), ['import', 'capture-setup', 'playtest']);
  assert(job.phases.every((p: any) => p.code === 0 && !p.signal && !p.errorCount));
  // The preserved entry-point red control predates supervisor diagnostics.
  // Every current green original must contain them; never fall back on absence.
  const exit = currentSupervisor ? r.get('engine-worker-exit', job.id) : undefined;
  let supervisor: { completionReceived: boolean; stderrSha256: string;
    completedMessages: number; pendingAtClose: number } | undefined;
  if (exit) {
    assert.equal(exit.projectId, project.id); assert.equal(exit.runId, play.runId);
    assert.equal(exit.code, 0); assert.equal(exit.signal, null); assert.equal(exit.completionReceived, true);
    assert.equal(exit.stderrSha256, sha(exit.stderr)); assert(exit.stderr.length <= 8192);
    const lifecycle = exit.stderr.split('\n').filter(Boolean).map((line: string) => JSON.parse(line));
    const captured = lifecycle.filter((event: any) => event.supervisor === 'phase-captured');
    assert.deepEqual(captured.map((event: any) => event.phase), job.phases.map((p: any) => p.name));
    captured.forEach((event: any, i: number) => {
      assert.equal(event.code, job.phases[i].code); assert.equal(event.signal, job.phases[i].signal);
      assert.equal(event.reason, undefined); assert(event.stdoutBytes <= 256 * 1024);
    });
    const closed = lifecycle.filter((event: any) => event.supervisor === 'closed');
    assert.equal(closed.length, 1); assert.equal(closed[0].pendingMessages, 0);
    assert.equal(closed[0].completionQueued, true);
    assert(!lifecycle.some((event: any) => event.supervisor === 'ipc-send-failed'));
    supervisor = { completionReceived: exit.completionReceived, stderrSha256: exit.stderrSha256,
      completedMessages: closed[0].completedMessages, pendingAtClose: closed[0].pendingMessages };
  }
  const input = r.get('engine-input', job.id);
  assert.equal(digest(input.files), input.sha256); assert.equal(input.sha256, play.sourceSha256);
  assert.equal(input.sha256, job.snapshot.sha256);
  if (exit) assert.equal(exit.sourceSha256, input.sha256);
  for (const f of input.files) {
    const b = await original(join(project.root, f.path));
    assert.equal(sha(b), f.sha256); assert.equal(b.length, f.bytes);
  }
  const folder = join(root, 'playtests', play.ownerId, play.id);
  const engineFolder = join(root, 'engine-jobs', sha(play.ownerId), job.id), movieFolder = join(engineFolder, 'movie');
  const receipt = await json(join(movieFolder, 'receipt.json')); hashed(receipt, 'manifestSha256');
  assert.deepEqual(receipt, job.nativeMovie.receipt); assert.deepEqual(receipt, play.nativeMedia.movie);
  assert.deepEqual(await json(join(folder, 'native-media.json')), play.nativeMedia);
  assert.equal(receipt.sourceSha256, input.sha256); assert.equal(receipt.engineJobId, job.id);
  assert.equal(receipt.decoderSha256, decoderSha256); assert.equal(receipt.acceptance, false);
  assert.equal(receipt.semanticSynchronization, 'unverified'); assert.equal(receipt.clock, 'fixed-engine-time');
  const containerPath = join(movieFolder, 'original.avi'), container = await original(containerPath);
  const pcmBytes = await original(join(movieFolder, 'mix.wav')), pcm = wave(pcmBytes);
  assert.equal(sha(container), receipt.container.sha256); assert.equal(container.length, receipt.container.bytes);
  assert.equal(sha(pcmBytes), receipt.pcm.sha256); assert.equal(pcmBytes.length, receipt.pcm.bytes);
  assert.equal(pcm.frames, receipt.pcm.frameCount); assert.equal(pcm.rate, receipt.pcm.sampleRate);
  assert.equal(pcm.channels, receipt.pcm.channels); assert.equal(pcm.frames / pcm.rate, receipt.pcm.durationSeconds);
  // This independent flash/tone diagnostic intentionally uses a fixed 2:1
  // mapping, not the production general-purpose resampling mapper.
  assert.equal(pcm.rate, 48000); assert.equal(pcm.channels, 2);
  const parsed = avi(container, receipt, pcm);
  const observations = r.list('godot-playtest-observation').filter(o => o.jobId === job.id);
  const observationFile = job.artifacts.find((a: any) => a.path === 'playtest-observations.json'); assert(observationFile);
  const observationBytes = await original(join(engineFolder, 'artifacts', observationFile.sha256));
  assert.equal(sha(observationBytes), receipt.observationsSha256);
  assert.deepEqual(observations, JSON.parse(observationBytes.toString()).map((o: any) => ({
    ...o, id: job.id + ':' + o.id, jobId: job.id,
  })));
  const commands = r.list('godot-playtest-input').filter(c => c.jobId === job.id);
  const commandBytes = await original(join(movieFolder, 'commands.json'));
  assert.equal(digest(commands), receipt.commandsSha256); assert.equal(sha(commandBytes), receipt.commandsSha256);
  assert.deepEqual(JSON.parse(commandBytes.toString()), commands); assert.equal(commands.length, observations.length);
  const completed: any[] = [];
  let presses = 0, waits = 0;
  for (const [i, o] of observations.entries()) {
    assert.equal(o.state.driver_steps, i); assert.equal(o.state.driver_inputs, presses);
    assert.equal(o.state.driver_waits, waits); assert.equal(o.renderedFrame, o.engineFrame);
    const c = commands[i]; assert.equal(c.observationId, o.id);
    if (i === observations.length - 1) { assert(c.quit && c.state === 'submitted'); continue; }
    const after = observations[i + 1]; assert.equal(c.state, 'completed'); assert.equal(c.quit, false);
    const base = { beforeObservationId: o.id, afterObservationId: after.id,
      beforeEngineFrame: o.engineFrame, afterEngineFrame: after.engineFrame };
    if (c.waitFrames !== undefined) {
      assert.equal(c.waitFrames, 60); assert.equal(after.engineFrame - o.engineFrame, 60); waits++;
      completed.push({ ...base, operation: 'WAIT', waitFrames: 60 });
    } else {
      const a = o.actions.find((a: any) => a.id === c.actionId); assert(a);
      assert.equal(a.key, 'SPACE'); assert.equal(a.frames, 2);
      assert.equal(after.engineFrame - o.engineFrame, 3); presses++;
      completed.push({ ...base, operation: 'PRESS_KEY', actionId: a.id, key: a.key, frames: a.frames });
    }
  }
  assert.equal(presses, 1); assert.equal(play.inputActions, 1);
  const driver = r.get('engine-driver', job.id);
  assert.equal(driver.sha256, receipt.driverSha256); assert.equal(driver.renderedObservations, true);
  assert.equal(driver.sha256, sha(driverText + '\n' + setupText(driver.movieViewport)));
  const recipeBytes = await original(join(folder, 'native-recipe.json')), recipe = JSON.parse(recipeBytes.toString());
  assert.equal(sha(recipeBytes), play.nativeInputRecipe.sha256);
  assert.deepEqual(recipe.commands, completed); assert.equal(recipe.observationsSha256, receipt.observationsSha256);
  assert.equal(recipe.commandsSha256, receipt.commandsSha256); assert.equal(recipe.sourceSha256, play.sourceSha256);
  assert.equal(recipe.traceSha256, sha(await original(join(folder, 'trace.json'))));
  const framesLog = await original(join(movieFolder, 'frames.log'));
  assert.equal(sha(framesLog), receipt.video.decodedFramesSha256);
  const video = await decode(containerPath), decodedAudio = await decode(containerPath, true);
  assert(decodedAudio.bytes.equals(pcm.data));
  assert.equal(video.bytes.length, parsed.frames.length * 3); assert.equal(video.times.length, parsed.frames.length);
  video.times.forEach((t, i) => assert(Math.abs(t - i / 60) < .00001));
  assert.deepEqual(receipt.video.frameSeconds, parsed.frames.map(f => f.seconds));
  const flashFrame = video.times.findIndex((_, i) => video.bytes[i * 3] > 200); assert.equal(flashFrame, 2);
  for (let i = 0; i < video.times.length; i++)
    assert(video.bytes.subarray(i * 3, i * 3 + 3).every(n => i < 2 ? n < 10 : n > 245));
  let firstToneSample = -1, peak = 0, square = 0;
  for (let i = 0; i < pcm.frames; i++) {
    const n = pcm.data.readInt16LE(i * pcm.block);
    if (firstToneSample < 0 && Math.abs(n) > 500) firstToneSample = i;
    peak = Math.max(peak, Math.abs(n)); square += (n / 32768) ** 2;
  }
  assert(firstToneSample > 0 && peak > 11000);
  let real = 0, imaginary = 0;
  for (let i = 0; i < 480; i++) {
    const n = pcm.data.readInt16LE((firstToneSample + 480 + i) * pcm.block) / 32768;
    real += n * Math.cos(2 * Math.PI * 1000 * i / 48000);
    imaginary += n * Math.sin(2 * Math.PI * 1000 * i / 48000);
  }
  const toneAmplitude = 2 * Math.hypot(real, imaginary) / 480; assert(toneAmplitude > .3);
  const audioClips: any[] = [];
  let first = 0;
  for (const a of play.nativeMedia.audioSamples) {
    hashed(a, 'manifestSha256'); assert.equal(a.offsetSeconds, first / 24000);
    assert.equal(a.playtestId, play.id); assert.equal(a.sourceSha256, play.sourceSha256);
    assert.equal(a.projectId, play.projectId); assert.equal(a.sessionId, play.sessionId);
    assert.equal(a.parent.engineJobId, job.id); assert.equal(a.parent.movieManifestSha256, receipt.manifestSha256);
    assert.deepEqual(a.parent.exactPcm, { sha256: receipt.pcm.sha256, bytes: receipt.pcm.bytes,
      sampleRate: pcm.rate, channels: pcm.channels });
    const bytes = await original(join(folder, 'native-' + a.id + '.wav')), model = wave(bytes);
    assert.equal(sha(bytes), a.sha256); assert.equal(bytes.length, a.bytes);
    assert.equal(model.rate, 24000); assert.equal(model.channels, 1); assert.equal(model.frames, a.frameCount);
    assert.equal(a.frameCount, Math.min(720000, pcm.frames / 2 - first));
    assert.deepEqual(a.parent.container, receipt.container);
    audioClips.push({ ...a, firstSample: first, endSample: first + a.frameCount, model, bytes });
    first += a.frameCount;
  }
  assert.equal(first, pcm.frames / 2);
  const captureManifest = await original(join(folder, 'native-captures.json'));
  assert.equal(sha(captureManifest), play.nativeCaptureReceipt.sha256);
  assert.deepEqual(JSON.parse(captureManifest.toString()).captures, play.captures);
  for (const c of play.captures) {
    const o = observations.find(o => o.id === c.observationId); assert(o);
    assert.equal(c.nativeFrame.frameIndex, o.renderedFrame); assert.equal(c.seconds, o.renderedFrame / 60);
    const bytes = await original(join(folder, c.id + '.jpg'));
    assert.equal(sha(bytes), c.sha256); assert.equal(bytes.length, c.bytes);
    assert(bytes.equals(parsed.chunks[o.renderedFrame * 2].data));
  }
  const parent = { engineJobId: receipt.engineJobId, movieManifestSha256: receipt.manifestSha256,
    container: receipt.container, exactPcm: receipt.pcm, blocksSha256: parsed.blocksSha256,
    commandsSha256: receipt.commandsSha256, observationsSha256: receipt.observationsSha256,
    driverSha256: receipt.driverSha256 };
  return { play, receipt, container, pcmBytes, pcm, parsed, parent, audioClips, observations, completed,
    proof: { playtestId: play.id, frames: parsed.frames.length, rawPcmFrames: pcm.frames,
      supervisor,
      containerSha256: sha(container), pcmSha256: sha(pcmBytes), blocksSha256: parsed.blocksSha256,
      audioParents: audioClips.length, commands: completed.length, observations: observations.length,
      flashFrame, flashSeconds: flashFrame / 60, firstToneSample, firstToneSeconds: firstToneSample / pcm.rate,
      measuredToneMinusFlashSeconds: firstToneSample / pcm.rate - flashFrame / 60,
      rms: Math.sqrt(square / pcm.frames), peak: peak / 32768, toneFrequencyHz: 1000, toneAmplitude,
      decode: { args: video.args, logSha256: video.logSha256, pixelSha256: sha(video.bytes),
        audioArgs: decodedAudio.args, audioLogSha256: decodedAudio.logSha256, pcmSha256: sha(decodedAudio.bytes) } } };
}
type Media = Awaited<ReturnType<typeof media>>;
function page(m: Media, p: any, job?: any) {
  assert.equal(p.playtestId, m.play.id); assert.equal(p.sourceSha256, m.play.sourceSha256);
  assert.equal(p.clock, 'fixed-engine-time'); assert.equal(p.semanticSynchronization, 'unverified');
  assert.equal(p.acceptance, false); assert.deepEqual(p.parent, m.parent);
  assert.equal(p.rawSampleRate, 48000); assert.equal(p.rawChannels, 2); assert.equal(p.modelSampleRate, 24000);
  assert.equal(p.maximumModelSampleRoundingSeconds, 1 / 24000);
  if (p.version === 'godot-audiovisual-timeline-page-v1') {
    assert.equal(p.total, m.parsed.frames.length);
    for (const row of p.rows) {
      const f = m.parsed.frames[row.index]; assert(f); assert.equal(row.frameIndex, row.index);
      assert.equal(row.seconds, f.seconds); assert.equal(row.endSeconds, (row.index + 1) / 60);
      if (p.view === 'video') assert.deepEqual(row.video, f.video);
      else {
        for (const [key, value] of Object.entries(f.audio)) assert.equal(row[key], value);
        assert.equal(row.modelStartSample, f.audio.firstSample / 2);
        assert.equal(row.modelEndSample, f.audio.endSample / 2);
        assert.deepEqual(row.modelRanges, m.audioClips.flatMap(a => {
          const start = Math.max(a.firstSample, row.modelStartSample), end = Math.min(a.endSample, row.modelEndSample);
          return start < end ? [{ audioClipId: a.id, startSample: start - a.firstSample, endSample: end - a.firstSample }] : [];
        }));
      }
      assert.deepEqual(row.renderedObservations, m.observations.filter(o => o.renderedFrame === row.index).map(o => ({
        observationId: o.id, engineFrame: o.engineFrame, renderedFrame: o.renderedFrame,
        stateSha256: digest(o.state), stateProvenance: 'game-declared-untrusted',
      })));
      assert.deepEqual(row.completedCommands, m.completed.flatMap((c, commandIndex) => c.afterEngineFrame === row.index
        ? [{ commandIndex, ...c, completionObservationId: c.afterObservationId, completionRenderedFrame: row.index }] : []));
    }
  } else {
    assert.equal(p.version, 'godot-audiovisual-observation-times-v1'); assert(job);
    assert.equal(p.perception.id, job.id); assert.equal(p.perception.inputSha256, job.inputSha256);
    assert.equal(p.perception.outputSha256, job.outputSha256);
    const o = job.result.observations[p.observationIndex];
    assert.deepEqual(p.observation, o); assert.equal(p.observationSha256, digest(o));
    assert.equal(p.modelTimingAccuracy, 'unknown'); assert.deepEqual(p.unknowns, job.result.unknowns);
    if (p.status === 'unmapped') {
      assert.equal(p.total, 0); assert.equal(p.rows.length, 0); assert.equal(p.nextOffset, null);
      if (p.reason === 'observation-without-time') assert(o.startSeconds === undefined && o.endSeconds === undefined);
      else assert(['point-at-exclusive-window-end', 'point-rounds-to-exclusive-window-end'].includes(p.reason));
      return;
    }
    const a = m.audioClips.find(a => a.id === p.audioClipId); assert(a);
    const start = Math.round((o.startSeconds - a.offsetSeconds) * 24000);
    const end = o.endSeconds === undefined ? start : Math.round((o.endSeconds - a.offsetSeconds) * 24000);
    assert.equal(p.timing.startSample, start); assert.equal(p.timing.endSample, end);
    const first = a.firstSample + start, last = a.firstSample + end, point = p.timing.kind === 'point';
    const expected = m.parsed.frames.filter(f => point ? first * 2 >= f.audio.firstSample && first * 2 < f.audio.endSample
      : first * 2 < f.audio.endSample && last * 2 > f.audio.firstSample).map((f, index) => {
      const rawStart = Math.max(f.audio.firstSample, first * 2), rawEnd = point ? rawStart : Math.min(f.audio.endSample, last * 2);
      return { index, frameIndex: f.frameIndex, modelStartSample: rawStart / 2 - a.firstSample,
        modelEndSample: rawEnd / 2 - a.firstSample, globalModelStartSample: rawStart / 2,
        globalModelEndSample: rawEnd / 2, ptsStartSample: rawStart, ptsEndSample: rawEnd,
        seconds: rawStart / 48000, endSeconds: rawEnd / 48000,
        containerDataOffset: f.audio.dataOffset + (rawStart - f.audio.firstSample) * 4,
        pcmDataOffset: m.pcm.offset + rawStart * 4, sampleBytes: (point ? 1 : rawEnd - rawStart) * 4,
        originalAudioBlockSha256: f.audio.sha256 };
    });
    assert.equal(p.total, expected.length); assert.deepEqual(p.rows, expected.slice(p.offset, p.offset + p.rows.length));
    for (const row of p.rows) assert(m.container.subarray(row.containerDataOffset, row.containerDataOffset + row.sampleBytes)
      .equals(m.pcmBytes.subarray(row.pcmDataOffset, row.pcmDataOffset + row.sampleBytes)));
  }
  p.rows.forEach((row: any, i: number) => assert.equal(row.index, p.offset + i));
  assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
}

async function audit(path: string, main: boolean, control = false) {
  const e = await json(path);
  assert.equal(e.passed, !control); assert.equal(e.semanticSynchronization, 'unverified');
  assert.equal(main ? e.fullGoalComplete : e.wholeGameAcceptance, false);
  assert.equal(main ? e.protocol : e.version, main ? 'godot-audiovisual-main-v1' : 'native-av-timeline-diagnostic-v1');
  if (!control) {
    assert.deepEqual(e.sourcesAfter, e.sources);
    for (const s of e.sources) assert.equal(sha(await original(s.path)), s.sha256, s.path);
  }
  const root = main ? join(e.root, 'agent') : e.root;
  const r = await database(join(root, 'local.sqlite'), e.owner), t = trace(r);
  const c = control ? undefined : await database(join(e.root, main ? 'api/server.sqlite' : 'cloud.sqlite'), e.owner);
  const plays = r.list('playtest'), jobs = c?.list('perception-job') ?? [];
  assert.equal(plays.length, main || control ? 1 : 2); assert.equal(jobs.length, control ? 0 : main ? 2 : 3);
  assert.deepEqual(r.list('subagent-task'), []); assert.deepEqual(c?.list('generation') ?? [], []);
  const medias = await Promise.all(plays.map(p => media(root, r, p, e.project, !control)));
  const findMedia = (id: string) => { const m = medias.find(m => m.play.id === id); assert(m); return m; };
  const pages = main ? t.archives.flatMap(a => {
    if (a.detail.name !== 'inspect_playtest_capture' || a.value.arguments.captureKind !== 'audiovisual') return [];
    assert.equal(a.detail.isError, false); return [{ args: a.value.arguments, page: JSON.parse(a.value.result.content[0].text) }];
  }) : e.pages;
  if (control) {
    assert.equal(pages.length, 1); assert.match(pages[0].page.error, /video-\[0-2\]/);
    assert.match(e.failure, /godot-audiovisual-timeline-page-v1/);
    return { kind: 'original-control', evidence: resolve(path), traceEvents: t.events.length,
      failureRetained: true, media: medias.map(m => m.proof), perceptions: 0 };
  }
  assert(c);
  for (const item of pages) {
    if (item.page.error || item.args.captureKind !== 'audiovisual') continue;
    const job = item.page.perception ? jobs.find(j => j.id === item.page.perception.id) : undefined;
    page(findMedia(item.args.playtestId), item.page, job);
  }
  const captured = main ? e.perceptions : e.modelRequests;
  assert.equal(captured.length, jobs.length);
  const remaining = new Set<any>(captured), uploads: any[] = [];
  for (const job of jobs) {
    assert.equal(job.status, 'completed'); assert.equal(job.sessionId, e.session); assert.equal(job.projectId, e.project.id);
    const input: any = c.get('perception-input', job.id).input, request: any = c.get('perception-request', job.id);
    const response: any = c.get('perception-response', job.id), output: any = c.get('perception-output', job.id);
    assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256); hashed(request); hashed(response);
    const sent: any = [...remaining].find(v => v.sha256 === request.requestBodySha256); assert(sent); remaining.delete(sent);
    const raw = sent.body ?? sent.raw;
    assert.equal(sha(raw), sent.sha256); assert.equal(Buffer.byteLength(raw), request.requestBodyBytes);
    assert.equal(response.requestArchiveSha256, request.sha256); assert.equal(response.requestBodySha256, sent.sha256);
    assert.equal(response.transportOutcome, 'received'); assert.equal(response.httpStatus, 200);
    const body = JSON.parse(raw), reply = JSON.parse(sent.reply);
    assert.equal(body.model, job.model); assert.equal(sha(body.messages[0].content), request.systemPromptSha256);
    assert.equal(output.text, reply.choices[0].message.content); assert.equal(sha(output.text), job.outputSha256);
    assert.equal(sha(output.text), response.rawOutput.sha256); assert.equal(response.providerResponseId, reply.id);
    assert(job.result.unknowns.some((s: string) => /unverified|do not prove/.test(s)));
    assert.deepEqual(request.evidenceManifest, job.inputManifest);
    if (job.purpose === 'audio') {
      const intent = r.list('playtest-audio-observation-intent').find(i => i.jobId === job.id); assert(intent);
      assert.equal(intent.requestId, job.requestId); assert.equal(intent.sourceVersion, job.sourceVersion);
      const m = findMedia(intent.audio.playtestId), a = m.audioClips.find(a => a.id === intent.audio.clipId); assert(a);
      const transmitted = Buffer.from(body.messages[1].content.find((v: any) => v.type === 'input_audio').input_audio.data, 'base64');
      assert.equal(sha(transmitted), intent.audio.sha256); assert.equal(sha(transmitted), job.inputManifest[0].sha256);
      assert.equal(sha(Buffer.from(input.audios[0].data, 'base64')), sha(transmitted));
      const w = intent.actualAudioWindow, start = w?.window.startSample ?? 0, end = w?.window.endSample ?? a.frameCount;
      assert(wave(transmitted).data.equals(a.model.data.subarray(start * 2, end * 2)));
      assert.equal(input.audios[0].offsetSeconds, a.offsetSeconds + start / 24000);
      if (w) {
        assert.deepEqual(w.parent.movie, a.parent); assert.equal(w.parent.sha256, a.sha256);
        assert.equal(w.actual.sha256, sha(transmitted)); assert.equal(w.actual.frameCount, end - start);
      }
      for (const item of pages.filter((v: any) => v.page.perception?.id === job.id)) {
        assert.deepEqual(item.page.modelWindow, { startSample: start, endSample: end, offsetSeconds: a.offsetSeconds + start / 24000 });
        assert.equal(item.page.modelParentFirstSample, a.firstSample);
      }
      uploads.push({ jobId: job.id, kind: 'audio', sha256: sha(transmitted), parentSha256: a.sha256, startSample: start, endSample: end });
    } else {
      const intent = r.list('video-observation-intent').find(i => i.jobId === job.id); assert(intent);
      const m = findMedia(intent.playtestId); assert.equal(intent.originalSha256, sha(m.container));
      const id = digest({ version: 'continuous-video-window-v2', sourceSha256: sha(m.container),
        decoderSha256, window: intent.window });
      const folder = join(root, 'video-observations', e.owner), saved = await json(join(folder, id + '.json'));
      hashed(saved, 'manifestSha256'); assert.equal(saved.manifestSha256, intent.windowManifestSha256);
      const bytes = await original(join(folder, id + '.mp4'));
      assert.equal(sha(bytes), saved.mp4.sha256); assert.equal(bytes.length, saved.mp4.bytes);
      const video = body.messages[1].content.find((v: any) => v.type === 'video_url'); assert(video);
      assert.equal(video.video_url.url, 'data:video/mp4;base64,' + bytes.toString('base64'));
      assert.equal(sha(Buffer.from(input.videos[0].data, 'base64')), sha(bytes));
      const decoded = await decode(join(folder, id + '.mp4'));
      assert.equal(decoded.times.length, saved.sourceFrameSeconds.length);
      decoded.times.forEach((pts, i) => {
        assert(Math.abs(pts - saved.mp4.frameSeconds[i]) < .00001);
        assert(Math.abs(pts + saved.offsetSeconds - saved.sourceFrameSeconds[i]) < .00002);
        const originalFrame = Math.round(saved.sourceFrameSeconds[i] * 60);
        assert(Math.abs(saved.sourceFrameSeconds[i] - originalFrame / 60) < .00001);
        assert.equal(decoded.bytes[i * 3] > 200, originalFrame >= m.proof.flashFrame);
      });
      assert.equal(saved.audioAnalyzed, false); assert.equal(saved.acceptance, false);
      uploads.push({ jobId: job.id, kind: 'video', sha256: sha(bytes), parentSha256: sha(m.container),
        frames: decoded.times.length, windowManifestSha256: saved.manifestSha256 });
    }
  }
  assert.equal(remaining.size, 0);
  const decisions = new Set<any>(main ? e.decisions : e.requests);
  const decisionEvents = t.events.filter(v => v.kind === 'model.decision.request' || v.name === 'model.decision.request');
  let auditedDecisions = decisionEvents.length;
  for (const event of decisionEvents) {
    const requested = t.payload(event), span = event.spanId ?? requested.spanId;
    const { model: requestModel, ...request } = requested.request;
    const captured = [...decisions].find(v => {
      const { model: _, ...body } = JSON.parse(v.body ?? v.raw); return digest(body) === digest(request);
    });
    assert(captured); decisions.delete(captured);
    assert.equal(sha(captured.body ?? captured.raw), captured.sha256);
    assert.deepEqual(JSON.parse(captured.body ?? captured.raw).state.game_state, requested.observation.gameState);
    const returned = t.events.filter(v => (v.kind === 'model.decision.response' || v.name === 'model.decision.response') &&
      (v.spanId ?? t.payload(v).spanId) === span);
    assert.equal(returned.length, 1);
    const { requestId: responseRequestId, ...response } = t.payload(returned[0]).response;
    const { requestId: __, ...reply } = JSON.parse(captured.reply);
    assert.deepEqual(response, reply);
  }
  if (!main) {
    // The direct service has no global Trace observer. Its persistent native
    // trace.json still binds every HTTP reply and before/after physical input.
    // Ordinary Main below must retain its complete global Trace/HTTP chain.
    assert.equal(decisionEvents.length, 0);
    for (const m of medias) {
      const nativeTrace = await json(join(root, 'playtests', m.play.ownerId, m.play.id, 'trace.json'));
      const entries = nativeTrace.filter((entry: any) => entry.requestId);
      assert.equal(entries.length, m.completed.length);
      assert.deepEqual(entries.map((entry: any) => entry.requestId), m.play.requestIds);
      entries.forEach((entry: any, i: number) => {
        const command = m.completed[i], before = m.observations[i], after = m.observations[i + 1];
        assert.equal(entry.observation.id, before.id);
        assert.deepEqual(entry.observation.gameState, before.state);
        assert.equal(entry.decision.observationId, before.id);
        assert.equal(entry.decision.operation, command.operation);
        assert.equal(entry.decision.action.id, command.operation === 'WAIT'
          ? 'godot-host:wait' : 'godot:' + command.actionId);
        if (command.key) assert.equal(entry.decision.action.key, command.key);
        const executed = nativeTrace.filter((event: any) => event.after?.id === after.id);
        assert.equal(executed.length, 1); assert.equal(executed[0].executed, command.operation);
        assert.deepEqual(executed[0].after.gameState, after.state);
        const captured = [...decisions].find(v => JSON.parse(v.reply).requestId === entry.requestId); assert(captured);
        assert.equal(sha(captured.raw), captured.sha256);
        assert.equal(sha(captured.reply), captured.replySha256);
        const request = JSON.parse(captured.raw), reply = JSON.parse(captured.reply);
        assert.deepEqual(request.state.game_state, before.state);
        assert.equal(reply.answers.operation.choice, command.operation);
        decisions.delete(captured); auditedDecisions++;
      });
    }
  }
  assert.equal(decisions.size, 0);
  assert.equal(auditedDecisions, medias.reduce((n, m) => n + m.completed.length, 0));
  let mainRequests = 0, visibleRows: number[] = [];
  if (main) {
    assert.deepEqual(e.errors, []); assert.equal(e.paidCalls, 0);
    assert.deepEqual(plays, e.plays); assert.deepEqual(r.get('agent-goal', e.goal.id), e.goal);
    assert.notEqual(e.goal.status, 'completed'); assert.equal(e.goal.supervision.enabled, true);
    for (const run of e.runs) { assert.deepEqual(r.get('run', run.id), run); assert.equal(run.status, 'completed'); }
    assert.deepEqual(r.list('goal-review-intent'), e.reviews);
    for (const review of e.reviews) {
      hashed(review); const result = r.get('goal-review-result', review.id); hashed(result);
      assert.equal(result.result.action, 'continue'); assert.equal(result.intentHash, review.sha256);
    }
    for (const cp of r.list('goal-checkpoint')) {
      hashed(cp); assert.equal(cp.contractHash, e.contractHash);
      const event = t.events.filter(v => v.kind === 'goal.checkpoint' && t.payload(v).checkpointId === cp.id);
      assert.equal(event.length, 1); assert.deepEqual(t.payload(event[0]).input, cp.input);
    }
    const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
      v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
    const gateways = new Set<any>(e.gatewayRequests), upstreams = new Set<any>(e.requests);
    for (const event of t.events.filter(v => v.kind === 'model.request')) {
      const http = t.events.filter(v => v.kind === 'model.http_request' && v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      const sent = t.payload(http[0]), g = [...gateways].find(v => v.sha256 === sent.requestBody.sha256); assert(g);
      gateways.delete(g); assert.equal(sha(g.body), g.sha256);
      const body = JSON.parse(g.body), u = [...upstreams].find(v => wire(JSON.parse(v.body)) === wire(body)); assert(u);
      upstreams.delete(u); assert.equal(sha(u.body), u.sha256); assert.equal(wire(t.payload(event)), wire(body));
      const frames = u.reply.split('\n').filter((s: string) => s.startsWith('data: {')).map((s: string) => JSON.parse(s.slice(6)));
      assert.equal(frames.length, 2); assert(u.reply.endsWith('data: [DONE]\n\n'));
      const delta = frames[0].choices[0].delta, finished = t.events.find(v =>
        v.kind === 'model.attempt.finished' && v.traceId === event.traceId && v.spanId === event.spanId); assert(finished);
      if (delta.tool_calls) {
        const calls = delta.tool_calls.map((call: any) => ({ type: 'toolCall', id: call.id,
          name: call.function.name, arguments: JSON.parse(call.function.arguments) }));
        assert.deepEqual(t.payload(finished).content, calls);
        for (const call of calls) {
          const a = t.archives.find(a => a.detail.toolCallId === call.id); assert(a);
          assert.equal(a.detail.name, call.name); assert.deepEqual(a.value.arguments, call.arguments);
        }
      } else assert(t.payload(finished).content.some((v: any) => v.text === delta.content));
      mainRequests++;
    }
    assert.equal(gateways.size, 0); assert.equal(upstreams.size, 0);
    assert.equal(e.cursorReads.length, 3);
    for (const read of e.cursorReads) {
      const upstream = e.requests.find((v: any) => digest(JSON.parse(v.body)) === read.sourceRequestSha256); assert(upstream);
      const body = JSON.parse(upstream.body), pageText = JSON.stringify(read.page);
      assert(body.messages.some((v: any) => v.role === 'tool' && v.content.includes(pageText)));
      assert(pageText.length <= 1580); assert(read.page.rows.length > 0 && read.page.contextOmittedRows > 0);
      const full = pages.find((p: any) => p.page.version === read.page.version && p.page.offset === read.page.offset &&
        (!read.page.jobId || p.page.perception?.id === read.page.jobId)); assert(full);
      read.page.rows.forEach((row: any, i: number) => subset(row, full.page.rows[i]));
      assert.equal(read.page.nextOffset, read.page.offset + read.page.rows.length);
      if (read.page.offset === 0)
        assert(pages.some((p: any) => p.page.version === read.page.version && p.args.offset === read.page.nextOffset));
      else {
        assert.equal(read.page.offset, 4); assert.equal(read.page.rows[0].completedCommands[0].key, 'SPACE');
      }
      visibleRows.push(read.page.rows.length);
    }
    assert(t.archives.some(a => a.detail.name === 'load_capabilities' && a.value.arguments.groups.includes('perception')));
    assert(t.archives.some(a => a.detail.name === 'update_plan' && a.value.arguments.contractHash === e.contractHash));
  } else {
    assert.equal(e.requests.length, 34);
    assert.equal(e.rejected.length, 20); assert(e.rejected.every((v: any) => v.error));
    assert.equal(e.apiRequests.filter((v: any) => v.method === 'POST').length, e.requests.length + jobs.length);
    assert.equal(e.apiRequests.filter((v: any) => v.method === 'POST' && v.url === '/api/perception').length, jobs.length);
    assert.equal(e.commands.length, r.list('godot-playtest-input').length);
    assert.deepEqual(e.observations, r.list('godot-playtest-observation'));
    assert.equal(e.pixels.flashFrame, medias[0].proof.flashFrame);
    assert.equal(e.pixels.firstToneSample, medias[0].proof.firstToneSample);
    for (const b of e.boundaryCases.filter((b: any) => b.name.includes('context continuation'))) {
      const p = b.page; assert(p.rows?.length > 0); assert(JSON.stringify(p).length <= (b.budget ?? 1580));
      assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
      visibleRows.push(p.rows.length);
    }
  }
  return { kind: main ? 'ordinary-Main' : 'direct-tool', evidence: resolve(path), traceEvents: t.events.length,
    toolArchives: t.archives.length, checkpoints: r.list('goal-checkpoint').length, mainRequests,
    auditedDecisions, decisionTrace: main ? 'global-trace' : 'native-trace-json',
    perceptions: jobs.length, uploads, fullPages: pages.filter((p: any) => !p.page.error && p.args.captureKind === 'audiovisual').length,
    visibleRows, media: medias.map(m => m.proof) };
}
const cases = [await audit(values.control, false, true), await audit(values.direct, false), await audit(values.main, true)];
for (const s of sources) assert.equal(sha(await readFile(s.path)), s.sha256, s.path);
const report = { protocol: 'godot-audiovisual-original-audit-v1', status: 'passed', cases, sources,
  decoder: { path: decoder, sha256: decoderSha256 }, paidCalls: 0, grantsAcceptance: false,
  semanticSynchronization: 'unverified', realModelSemanticValidation: false, fullGoalComplete: false,
  note: 'Original AVI/PCM, actual flash/tone, native completed input, submitted media windows, canonical returned timing, ordinary Main HTTP/SSE, traces and checkpoints. Local unbilled replies do not prove original-game fidelity, model event accuracy, full gameplay or semantic synchronization.' };
await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ status: report.status, cases: cases.map(({ media: _, uploads: __, ...c }) => c), sourceReads: sources.length }));
