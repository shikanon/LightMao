import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Read-only original records and bytes. No Store, engine, network, recipe
// builder, image transport or production verification helpers are imported.
const { values } = parseArgs({ options: {
  main: { type: 'string' }, direct: { type: 'string' }, control: { type: 'string' },
  decoder: { type: 'string' }, output: { type: 'string' },
} });
assert(values.main && values.direct && values.control && values.decoder && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const sources: { path: string; sha256: string; bytes: number }[] = [];
async function original(path: string) {
  path = resolve(path);
  const bytes = await readFile(path);
  sources.push({ path, sha256: sha(bytes), bytes: bytes.length });
  return bytes;
}
const decoderPath = resolve(values.decoder);
const decoderSha256 = sha(await original(decoderPath));
await original(import.meta.filename);
const harnessSource = (await original('apps/agent/godot-playtest-harness.ts')).toString();
const template = (v: string) => v.replace(/\\(\\|t|n|r|`)/gu,
  (_, char: string) => ({ '\\': '\\', t: '\t', n: '\n', r: '\r', '`': '`' })[char]!);
const oldHarness = template(harnessSource.match(/export const godotPlaytestHarness = `([\s\S]*?)`;/u)![1]
  .replace('${godotPlaytestMaxCommands}', '64').replace('${godotPlaytestWaitFrames}', '60'));
const renderedHarness = oldHarness.replace('\t\tallowed = []',
  '\t\tawait RenderingServer.frame_post_draw\n\t\tallowed = []')
  .replace('\t\tvar encoded = JSON.stringify(observation)',
    '\t\tobservation["renderedFrame"] = Engine.get_frames_drawn()\n\t\tvar encoded = JSON.stringify(observation)');
assert(harnessSource.includes('export const godotRenderedPlaytestHarness = godotPlaytestHarness'));
assert(harnessSource.includes(`.replace('\\t\\tallowed = []', '\\t\\tawait RenderingServer.frame_post_draw\\n\\t\\tallowed = []')`));
assert(harnessSource.includes(`'\\t\\tobservation["renderedFrame"] = Engine.get_frames_drawn()\\n\\t\\tvar encoded = JSON.stringify(observation)'`));
const setup = (viewport: { width: number; height: number }) => template(
  harnessSource.match(/return `([\s\S]*?)`;/u)![1]
    .replaceAll('${viewport.width}', String(viewport.width))
    .replaceAll('${viewport.height}', String(viewport.height)));
function hashed(value: any, key = 'sha256') {
  const body = { ...value }; delete body[key];
  assert.equal(digest(body), value[key]);
}
function records(db: DatabaseSync, owner: string) {
  return {
    get(kind: string, id: string): any {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, id, owner) as { data: string } | undefined;
      assert(row, `${kind}:${id}`); return JSON.parse(row.data);
    },
    rows(kind: string): any[] {
      return (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
        .all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
    },
  };
}
function condition(c: any, state: any) {
  let actual: any = state;
  for (const key of c.field.split('.')) actual = actual && Object.hasOwn(actual, key) ? actual[key] : undefined;
  return c.op === 'eq' ? actual === c.value : c.op === 'ne' ? actual !== undefined && actual !== c.value :
    c.op === 'truthy' ? !!actual : c.op === 'gte' ? typeof actual === 'number' && actual >= c.value :
      c.op === 'lte' ? typeof actual === 'number' && actual <= c.value : false;
}

/** Parse the actual RIFF tree, every media chunk, and every terminal index
 * entry. Godot's RIFF declared length is short; the terminal index and exact
 * physical boundaries, then independent complete decoding, prove this file. */
function aviFrames(bytes: Buffer, movie: any) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'AVI ');
  assert(bytes.readUInt32LE(4) + 8 <= bytes.length);
  const chunks: { tag: string; offset: number; size: number; bytes: Buffer }[] = [];
  let movieList = false, indexed = false, header = false, stream = false;
  function headers(start: number, end: number) {
    let p = start;
    for (; p + 8 <= end;) {
      const tag = bytes.toString('ascii', p, p + 4), size = bytes.readUInt32LE(p + 4), finish = p + 8 + size;
      assert(finish <= end);
      if (tag === 'LIST') { assert(size >= 4); headers(p + 12, finish); }
      if (tag === 'avih') {
        assert(!header && size >= 56); header = true;
        assert.equal(bytes.readUInt32LE(p + 8 + 16), movie.video.frameCount);
        assert.equal(bytes.readUInt32LE(p + 8 + 32), movie.viewport.width);
        assert.equal(bytes.readUInt32LE(p + 8 + 36), movie.viewport.height);
      }
      if (tag === 'strh' && bytes.toString('ascii', p + 8, p + 12) === 'vids') {
        // Native Godot stores the 48-byte stream header without rcFrame.
        assert(!stream && size === 48); stream = true;
        assert.equal(bytes.readUInt32LE(p + 8 + 24) / bytes.readUInt32LE(p + 8 + 20), 60);
        assert.equal(bytes.readUInt32LE(p + 8 + 32), movie.video.frameCount);
      }
      p = finish + size % 2;
    }
    assert.equal(p, end);
  }
  let p = 12;
  for (; p + 8 <= bytes.length;) {
    const tag = bytes.toString('ascii', p, p + 4), size = bytes.readUInt32LE(p + 4), end = p + 8 + size;
    assert(end <= bytes.length);
    if (tag === 'LIST' && bytes.toString('ascii', p + 8, p + 12) === 'hdrl') headers(p + 12, end);
    if (tag === 'LIST' && bytes.toString('ascii', p + 8, p + 12) === 'movi') {
      assert(!movieList && !indexed); movieList = true;
      let q = p + 12;
      for (; q + 8 <= end;) {
        const kind = bytes.toString('ascii', q, q + 4), length = bytes.readUInt32LE(q + 4);
        assert(['00db', '01wb'].includes(kind) && length > 0 && q + 8 + length <= end);
        if (length % 2) assert.equal(bytes[q + 8 + length], 0);
        const data = bytes.subarray(q + 8, q + 8 + length);
        if (kind === '00db') {
          assert.equal(data.subarray(0, 3).toString('hex'), 'ffd8ff');
          assert.equal(data.subarray(-2).toString('hex'), 'ffd9');
        }
        chunks.push({ tag: kind, offset: q - p - 8, size: length, bytes: data });
        q += 8 + length + length % 2;
      }
      assert.equal(q, end);
    }
    if (tag === 'idx1') {
      assert(movieList && !indexed && end === bytes.length); indexed = true;
      assert.equal(size, chunks.length * 16);
      for (const [i, chunk] of chunks.entries()) {
        const q = p + 8 + i * 16;
        assert.equal(bytes.toString('ascii', q, q + 4), chunk.tag);
        assert.equal(bytes.readUInt32LE(q + 8), chunk.offset);
        assert.equal(bytes.readUInt32LE(q + 12), chunk.size + chunk.size % 2);
      }
    }
    p = end + size % 2;
  }
  assert.equal(p, bytes.length); assert(movieList && indexed && header && stream);
  const frames = chunks.filter(c => c.tag === '00db').map(c => c.bytes);
  assert.equal(frames.length, movie.video.frameCount);
  assert.equal(chunks.filter(c => c.tag === '01wb').length, frames.length);
  return { frames, pcm: Buffer.concat(chunks.filter(c => c.tag === '01wb').map(c => c.bytes)) };
}
async function decode(path: string, movie: any) {
  const args = ['-xerror', '-i', path, '-map', '0:v:0', '-vsync', '0', '-an',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'];
  const bytes = await new Promise<Buffer>((done, reject) => {
    const child = spawn(decoderPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let length = 0, stderrLength = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('error', reject);
    child.stdout.on('data', (b: Buffer) => {
      length += b.length;
      if (length > 100 * 1024 * 1024) child.kill('SIGKILL'); else out.push(b);
    });
    child.stderr.on('data', (b: Buffer) => {
      stderrLength += b.length;
      if (stderrLength <= 100000) err.push(b);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0 || signal) reject(Error('Independent decoder failed: ' + Buffer.concat(err).toString()));
      else done(Buffer.concat(out));
    });
  });
  const { width, height } = movie.viewport;
  assert.equal(bytes.length, width * height * 3 * movie.video.frameCount);
  return {
    sha256: sha(bytes), bytes: bytes.length, decoderPath, decoderSha256, args,
    point(frame: number, x: number, y: number) {
      assert(Number.isInteger(frame) && frame >= 0 && frame < movie.video.frameCount);
      const p = (frame * width * height + y * width + x) * 3;
      return [...bytes.subarray(p, p + 3)];
    },
  };
}

async function audit(path: string, kind: 'main' | 'direct' | 'control') {
  const e = JSON.parse((await original(path)).toString()), main = kind === 'main', control = kind === 'control';
  assert.equal(e.protocol, main ? 'godot-stage-captures-main-v1' : 'godot-stage-captures-native-v1');
  assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false); assert.equal(e.passed, !control);
  if (!control) {
    assert.equal(e.runtime.mode, 'working-tree');
    for (const file of e.runtime.sources) assert.equal(sha(await original(file.path)), file.sha256);
  }
  const root = join(e.root, main ? 'agent' : ''), database = join(root, main ? 'local.sqlite' : 'test.sqlite');
  await original(database);
  const db = new DatabaseSync(database, { readOnly: true }); db.exec('BEGIN');
  const r = records(db, e.owner), events = r.rows('trace-event');
  const payload = (event: any) => {
    const p = r.get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256); assert.equal(event.payloadSha256, p.sha256); return JSON.parse(p.text);
  };
  try {
    const plays = r.rows('playtest'), jobs = r.rows('engine-job');
    assert.deepEqual(plays, e.plays); assert.equal(plays.length, main || control ? 1 : 3);
    let eventCount = 0;
    for (const head of r.rows('trace-head')) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(hash, digest(body)); previous = hash; eventCount++;
        if (event.payloadRef) payload(event);
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    assert.equal(eventCount, events.length);
    const checkpoints = r.rows('goal-checkpoint');
    for (const cp of checkpoints) {
      hashed(cp); assert.equal(cp.goalId, e.goalId); assert.equal(cp.contractHash, e.contractHash);
      const event = events.filter(v => v.kind === 'goal.checkpoint' && payload(v).checkpointId === cp.id);
      assert.equal(event.length, 1); assert.deepEqual(payload(event[0]).input, cp.input);
    }
    const archives = r.rows('tool-detail').map(detail => {
      const p = r.get('tool-payload', detail.id); assert.equal(sha(p.text), detail.sha256);
      const event = events.filter(v => v.kind === 'tool.finished' && v.toolDetailRef === detail.id);
      assert.equal(event.length, 1);
      return { detail, value: JSON.parse(p.text) };
    });
    const captures = new Map<string, Buffer>(), movies = new Map<string, any>();
    let commandsCount = 0, observationCount = 0, captureCount = 0, recipesCount = 0;
    const pixelReports: any[] = [];
    for (const play of plays) {
      assert.equal(play.status, 'passed'); assert.equal(play.completionReason, 'stop-when');
      const job = jobs.find(j => j.id === play.engineJobId); assert(job);
      assert.equal(job.status, 'completed'); assert.equal(job.stage, 'finished'); assert.equal(job.error, undefined);
      assert.equal(job.projectId, e.project.id); assert.equal(job.runId, play.runId);
      assert.equal(job.requestId, 'playtest:' + play.id); assert.equal(job.action, 'playtest');
      assert(job.phases.some((p: any) => p.name === 'playtest'));
      assert(job.phases.every((p: any) => p.code === 0 && !p.signal && !p.errorCount));
      const input = r.get('engine-input', job.id);
      assert.equal(digest(input.files), input.sha256); assert.equal(input.sha256, play.sourceSha256);
      assert.equal(input.sha256, job.snapshot.sha256); assert.equal(input.files.length, job.snapshot.fileCount);
      assert.equal(input.totalBytes, input.files.reduce((n: number, f: any) => n + f.bytes, 0));
      assert.equal(input.totalBytes, job.snapshot.totalBytes);
      const changed = !main && !control && play.id !== e.baseline.id;
      for (const f of input.files) {
        const text = changed && f.path === 'main.gd'
          ? e.cases.find((c: any) => c.name === 'changed-rendering').changedSource :
          e.files[f.path] ?? (await original(join(e.project.root, f.path))).toString();
        assert.equal(sha(text), f.sha256); assert.equal(Buffer.byteLength(text), f.bytes);
        if (main || changed || control) assert.equal(sha(await original(join(e.project.root, f.path))), f.sha256);
      }
      const directory = join(root, 'playtests', e.owner, play.id);
      const engineDirectory = join(root, 'engine-jobs', sha(e.owner), job.id);
      const art = job.artifacts.find((a: any) => a.path === 'playtest-observations.json'); assert(art);
      const observationBytes = await original(join(engineDirectory, 'artifacts', art.sha256));
      assert.equal(sha(observationBytes), art.sha256); assert.equal(observationBytes.length, art.bytes);
      const raw = JSON.parse(observationBytes.toString());
      const observations = r.rows('godot-playtest-observation').filter(o => o.jobId === job.id);
      assert.deepEqual(observations, raw.map((o: any) => ({ ...o, id: job.id + ':' + o.id, jobId: job.id })));
      const commands = r.rows('godot-playtest-input').filter(c => c.jobId === job.id);
      assert.equal(commands.length, observations.length);
      commandsCount += commands.length; observationCount += observations.length;
      let presses = 0, waits = 0;
      const sequence: any[] = [];
      for (const [i, o] of observations.entries()) {
        assert.equal(o.id, job.id + ':' + i); assert.equal(o.state.driver_steps, i);
        assert.equal(o.state.driver_inputs, presses); assert.equal(o.state.driver_waits, waits);
        const c = commands[i]; assert.equal(c.id, job.id + ':' + o.id);
        assert.equal(c.observationId, o.id); assert.equal(c.jobId, job.id);
        assert(Number.isFinite(Date.parse(c.at)));
        if (i === observations.length - 1) {
          assert.equal(c.quit, true); assert.equal(c.state, 'submitted');
          assert.equal(c.actionId, undefined); assert.equal(c.waitFrames, undefined); continue;
        }
        assert.equal(c.quit, false); assert.equal(c.state, 'completed');
        assert(Date.parse(c.observedAt) >= Date.parse(c.at));
        const after = observations[i + 1], common = {
          beforeObservationId: o.id, afterObservationId: after.id,
          beforeEngineFrame: o.engineFrame, afterEngineFrame: after.engineFrame,
        };
        if (c.waitFrames !== undefined) {
          assert.equal(c.waitFrames, 60); assert.equal(o.waitFrames, 60);
          assert.equal(after.engineFrame - o.engineFrame, 60); assert.equal(c.actionId, undefined); waits++;
          sequence.push({ ...common, operation: 'WAIT', waitFrames: 60 });
        } else {
          const a = o.actions.find((a: any) => a.id === c.actionId); assert(a);
          assert.equal(after.engineFrame - o.engineFrame, a.frames + 1); presses++;
          sequence.push({ ...common, operation: 'PRESS_KEY', actionId: a.id, key: a.key, frames: a.frames });
        }
      }
      assert.equal(play.inputActions, presses); assert(presses > 0);
      const driver = r.get('engine-driver', job.id);
      assert.equal(driver.renderedObservations, control ? undefined : true);
      assert.equal(driver.sha256, sha((control ? oldHarness : renderedHarness) + '\n' + setup(driver.movieViewport)));
      const traceBytes = await original(join(directory, 'trace.json')), trace = JSON.parse(traceBytes.toString());
      const transitions = trace.filter((v: any) => v.after);
      assert.equal(transitions.length, sequence.length);
      for (const [i, item] of transitions.entries()) {
        assert.deepEqual(item.after.gameState, observations[i + 1].state);
        const before = trace[trace.indexOf(item) - 1]; assert(before.decision && before.observation);
        assert.deepEqual(before.observation.gameState, observations[i].state);
        assert.equal(before.decision.operation, sequence[i].operation);
        if (play.nativeReplay) {
          assert.equal(before.nativeReplay.commandIndex, i);
          assert.equal(before.nativeReplay.recipeSha256, play.nativeReplay.recipeSha256);
          assert.deepEqual(before.nativeReplay.command, movies.get(play.nativeReplay.baselinePlaytestId).sequence[i]);
        }
      }
      const request = r.get('godot-playtest-request', play.id);
      assert.equal(digest(request.request), request.sha256); assert.equal(request.sha256, play.nativeRequestSha256);
      assert.equal(request.sessionId, play.sessionId); assert.equal(request.runId, play.runId);
      assert.equal(request.projectId, play.projectId);
      assert.deepEqual(request.request.stopWhen, play.stopWhen);
      assert.deepEqual(request.request.captureTargets || [], (play.captureTargets || []).map(({ evidence: _, ...t }: any) => t));
      assert.deepEqual(request.request.assertions, play.assertions.map((a: any) => Object.fromEntries(
        ['field', 'op', 'value', 'timing'].filter(k => a[k] !== undefined).map(k => [k, a[k]]))));
      const recipeBytes = await original(join(directory, 'native-recipe.json'));
      assert.equal(sha(recipeBytes), play.nativeInputRecipe.sha256); assert.equal(recipeBytes.length, play.nativeInputRecipe.bytes);
      const recipe = JSON.parse(recipeBytes.toString()); recipesCount++;
      assert.equal(recipe.version, 'godot-input-recipe-v1'); assert.equal(recipe.playtestId, play.id);
      assert.equal(recipe.sourceSha256, play.sourceSha256); assert.equal(recipe.engineJobId, job.id);
      assert.equal(recipe.driverSha256, driver.sha256); assert.equal(recipe.observationsSha256, art.sha256);
      assert.equal(recipe.commandsSha256, digest(commands)); assert.equal(recipe.traceSha256, sha(traceBytes));
      assert.equal(recipe.requestSha256, request.sha256); assert.deepEqual(recipe.request, request.request);
      assert.deepEqual(recipe.commands, sequence);
      const movieDirectory = join(engineDirectory, 'movie'), movie = job.nativeMovie.receipt;
      hashed(movie, 'manifestSha256'); assert.equal(movie.driverSha256, driver.sha256);
      assert.equal(movie.engine.sha256, job.executableSha256); assert.equal(movie.engine.version, job.version);
      assert.equal(movie.sourceSha256, play.sourceSha256); assert.equal(movie.engineJobId, job.id);
      assert.equal(movie.projectId, play.projectId); assert.equal(movie.commandsSha256, digest(commands));
      assert.equal(movie.observationsSha256, art.sha256); assert.equal(movie.decoderSha256, decoderSha256);
      assert.equal(movie.semanticSynchronization, 'unverified'); assert.equal(movie.acceptance, false);
      assert.deepEqual(movie.video.frameSeconds, Array.from({ length: movie.video.frameCount }, (_, i) => i / 60));
      assert.equal(movie.video.durationSeconds, movie.video.frameCount / 60);
      assert.deepEqual(JSON.parse((await original(join(movieDirectory, 'receipt.json'))).toString()), movie);
      const aviPath = join(movieDirectory, 'original.avi'), avi = await original(aviPath);
      assert.equal(sha(avi), movie.container.sha256); assert.equal(avi.length, movie.container.bytes);
      const parsedAvi = aviFrames(avi, movie), jpegs = parsedAvi.frames, rgb = await decode(aviPath, movie);
      const framesLog = await original(join(movieDirectory, 'frames.log'));
      assert.equal(sha(framesLog), movie.video.decodedFramesSha256);
      const pts = [...framesLog.toString().matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:([0-9.-]+)/gu)];
      assert.equal(pts.length, jpegs.length);
      for (const [i, match] of pts.entries()) {
        assert.equal(Number(match[1]), i); assert(Math.abs(Number(match[3]) - i / 60) < 0.00001);
      }
      const pcm = await original(join(movieDirectory, 'mix.wav'));
      assert.equal(sha(pcm), movie.pcm.sha256); assert.equal(pcm.length, movie.pcm.bytes);
      assert.equal(pcm.toString('ascii', 0, 4), 'RIFF'); assert.equal(pcm.toString('ascii', 8, 12), 'WAVE');
      let waveData: Buffer | undefined, waveFormat = false;
      for (let p = 12; p + 8 <= pcm.length;) {
        const length = pcm.readUInt32LE(p + 4), end = p + 8 + length; assert(end <= pcm.length);
        const tag = pcm.toString('ascii', p, p + 4);
        if (tag === 'fmt ') {
          assert(!waveFormat && length >= 16); waveFormat = true;
          assert.equal(pcm.readUInt16LE(p + 8), 1);
          assert.equal(pcm.readUInt16LE(p + 10), movie.pcm.channels);
          assert.equal(pcm.readUInt32LE(p + 12), movie.pcm.sampleRate);
          assert.equal(pcm.readUInt16LE(p + 22), 16);
        }
        if (tag === 'data') { assert(!waveData); waveData = pcm.subarray(p + 8, end); }
        p = end + length % 2;
      }
      assert(waveFormat && waveData); assert(waveData.equals(parsedAvi.pcm));
      assert.equal(waveData.length, movie.pcm.frameCount * movie.pcm.channels * 2);
      assert.equal(movie.pcm.silent, true); assert(waveData.every(b => b === 0));
      const commandBytes = await original(join(movieDirectory, 'commands.json'));
      assert.equal(sha(commandBytes), movie.commandsSha256);
      assert.deepEqual(JSON.parse(commandBytes.toString()), commands);
      const media = JSON.parse((await original(join(directory, 'native-media.json'))).toString());
      assert.deepEqual(media, play.nativeMedia); assert.deepEqual(media.movie, movie);
      movies.set(play.id, { movie, avi, observations, sequence, jpegs });
      if (control) {
        assert(!play.nativeCaptureReceipt && !play.captures?.length);
        assert(observations.every(o => o.renderedFrame === undefined));
        continue;
      }
      const manifestBytes = await original(join(directory, 'native-captures.json'));
      assert.equal(sha(manifestBytes), play.nativeCaptureReceipt.sha256);
      assert.equal(manifestBytes.length, play.nativeCaptureReceipt.bytes);
      const manifest = JSON.parse(manifestBytes.toString());
      assert.equal(manifest.version, 'godot-stage-captures-v1'); assert.equal(manifest.playtestId, play.id);
      assert.equal(manifest.sourceSha256, play.sourceSha256); assert.equal(manifest.engineJobId, job.id);
      assert.equal(manifest.projectId, play.projectId); assert.equal(manifest.sessionId, play.sessionId);
      assert.equal(manifest.runId, play.runId); assert.equal(manifest.movieManifestSha256, movie.manifestSha256);
      assert.deepEqual(manifest.captures, play.captures); assert(play.captures.length <= 19);
      for (const c of play.captures) {
        captureCount++;
        const i = observations.findIndex(o => o.id === c.observationId), o = observations[i]; assert(o);
        assert.equal(c.id, 'capture-' + i); assert.equal(c.sourceSha256, play.sourceSha256);
        assert.equal(c.seconds, o.renderedFrame / 60); assert.equal(c.phase, o.state.phase);
        assert(Number.isFinite(Date.parse(c.observedAt)) && Date.parse(c.capturedAt) >= Date.parse(c.observedAt));
        assert.equal(c.phaseProvenance, 'game-declared-untrusted');
        assert.deepEqual(c.nativeFrame, {
          version: 'godot-rendered-frame-v1', engineJobId: job.id,
          movieManifestSha256: movie.manifestSha256, containerSha256: movie.container.sha256,
          observationsSha256: art.sha256, driverSha256: driver.sha256,
          frameIndex: o.renderedFrame, engineFrame: o.engineFrame, provenance: 'original-avi-jpeg',
          clock: 'fixed-engine-time', acceptance: false,
        });
        assert.equal(o.renderedFrame, o.engineFrame);
        const bytes = await original(join(directory, c.id + '.jpg'));
        assert.equal(sha(bytes), c.sha256); assert.equal(bytes.length, c.bytes);
        assert(bytes.equals(jpegs[o.renderedFrame]));
        captures.set(play.id + ':' + c.id, bytes);
        const observed = events.filter(v => v.kind === 'observation' && v.name === 'Godot实际观测' &&
          payload(v).playtestId === play.id && payload(v).capture.id === c.id);
        assert.equal(observed.length, 1);
        assert.deepEqual(payload(observed[0]).capture, c); assert.equal(payload(observed[0]).sourceVersion, play.sourceSha256);
        assert.deepEqual(payload(observed[0]).observation.gameState, o.state);
      }
      const measurements = observations.map(o => {
        const color = rgb.point(o.renderedFrame, 160, 120);
        let encoded = 0;
        if (!main) {
          for (let bit = 0; bit < 12; bit++)
            if (rgb.point(o.renderedFrame, 16 + bit * 24, 16)[0] > 200) encoded |= 1 << bit;
          assert.equal(encoded, o.engineFrame);
        }
        const desired = o.state.phase === 'lineup' ? [255, 0, 0] :
          o.state.phase === 'result' ? [0, 0, 255] : changed ? [255, 255, 0] : [0, 255, 0];
        for (let i = 0; i < 3; i++) assert(Math.abs(color[i] - desired[i]) < 30);
        return { observationId: o.id, frameIndex: o.renderedFrame, engineFrame: o.engineFrame, color,
          ...(!main ? { encoded } : {}) };
      });
      if (!main && play.id === e.baseline.id) {
        const calibration = observations.map(o => ({
          observation: o, frames: [-1, 0, 1].map(delta => {
            const frameIndex = o.renderedFrame + delta;
            let encoded = 0;
            for (let bit = 0; bit < 12; bit++)
              if (rgb.point(frameIndex, 16 + bit * 24, 16)[0] > 200) encoded |= 1 << bit;
            return { frameIndex, color: rgb.point(frameIndex, 160, 120), encoded };
          }),
        }));
        assert.deepEqual(calibration, e.calibration);
        assert.notDeepEqual(calibration[0].frames[1].color, calibration[0].frames[2].color);
        assert.deepEqual(e.pixels, play.captures.map((c: any) => {
          const p = measurements.find(m => m.observationId === c.observationId)!;
          return { captureId: c.id, frameIndex: p.frameIndex, color: p.color, encoded: p.encoded, engineFrame: p.engineFrame };
        }));
      }
      const { point: _, ...decoding } = rgb;
      pixelReports.push({ playtestId: play.id, decoding, measurements });
      const refs: [any, any[]][] = [
        [play.stopEvidence.match, play.stopWhen.all], [play.stopAfterEvidence, play.stopWhen.after || []],
        ...play.assertions.filter((a: any) => a.evidence).map((a: any) => [a.evidence, [a]] as [any, any[]]),
        ...(play.captureTargets || []).filter((t: any) => t.evidence).map((t: any) => [t.evidence, t.all] as [any, any[]]),
      ];
      assert.equal(play.stopEvidence.satisfied, true);
      for (const [ref, conditions] of refs) {
        if (!ref) continue;
        const bytes = await original(join(directory, ref.evidenceRef));
        assert.equal(sha(bytes), ref.evidenceSha256); assert.equal(bytes.length, ref.evidenceBytes);
        const saved = JSON.parse(bytes.toString()), o = observations.find(o => o.id === ref.observationId); assert(o);
        assert.equal(saved.playtestId, play.id); assert.equal(saved.sourceSha256, play.sourceSha256);
        assert.equal(saved.observationId, o.id); assert.deepEqual(saved.state, o.state);
        assert(conditions.every(c => condition(c, o.state)));
        if (ref.captureId) {
          const c = play.captures.find((c: any) => c.id === ref.captureId); assert(c);
          assert.equal(c.observationId, o.id); assert.equal(c.sha256, ref.captureSha256);
          assert.equal(ref.captureKind, 'sample-jpeg');
        }
      }
      for (const a of play.assertions) {
        assert.equal(a.passed, true);
        if (a.timing !== 'ever') assert(condition(a, play.lastObservedState));
        else {
          const first = observations.find(o => condition(a, o.state)); assert(first);
          assert.equal(a.evidence.observationId, first.id);
          assert(a.evidence.captureId && captures.has(play.id + ':' + a.evidence.captureId));
        }
      }
      const final = observations.at(-1)!;
      assert.equal(play.stopEvidence.match.observationId, final.id);
      assert(play.stopEvidence.match.captureId && captures.has(play.id + ':' + play.stopEvidence.match.captureId));
      if (play.stopAfterEvidence) {
        const afterIndex = observations.findIndex(o => o.id === play.stopAfterEvidence.observationId);
        assert(afterIndex >= 0 && afterIndex < observations.length - 1);
      }
      for (const target of play.captureTargets || []) {
        const first = observations.find(o => target.all.every((c: any) => condition(c, o.state)));
        if (first) {
          assert.equal(target.evidence.observationId, first.id);
          assert(target.evidence.captureId && captures.has(play.id + ':' + target.evidence.captureId));
        } else assert.equal(target.evidence, undefined);
      }
    }
    let mainRequests = 0, perceptionImages = 0;
    if (main) {
      assert.deepEqual(e.errors, []); assert.deepEqual(r.rows('subagent-task'), []);
      assert.deepEqual(r.get('agent-goal', e.goalId), e.goal); assert.notEqual(e.goal.status, 'completed');
      assert.equal(e.goal.supervision.enabled, true); assert.equal(e.goal.evidencePolicy, 'playtest');
      assert.equal(e.runs.length, 3);
      for (const run of e.runs) {
        assert.deepEqual(r.get('run', run.id), run); assert.equal(run.status, 'completed');
        assert.equal(run.goalId, e.goalId); assert.equal(run.workMode, 'goal');
        assert.equal(run.sessionId, e.session); assert.equal(run.projectId, e.project.id);
      }
      const reviews = r.rows('goal-review-intent'); assert.deepEqual(reviews, e.reviews); assert.equal(reviews.length, 2);
      for (const review of reviews) {
        hashed(review); assert.equal(review.goalId, e.goalId); assert.equal(review.contractHash, e.contractHash);
        assert.equal(r.get('goal-review-result', review.id).result.action, 'continue');
      }
      const wire = (v: any) => JSON.stringify([v.messages, v.tools, v.tool_choice,
        v.max_tokens, v.max_completion_tokens, v.parallel_tool_calls]);
      const gateways = new Set<any>(e.gatewayRequests), upstreams = new Set<any>(e.requests);
      for (const event of events.filter(v => v.kind === 'model.request')) {
        const http = events.filter(v => v.kind === 'model.http_request' && v.traceId === event.traceId && v.spanId === event.spanId);
        assert.equal(http.length, 1);
        const sent = payload(http[0]), gateway = [...gateways].find(g => g.sha256 === sent.requestBody.sha256); assert(gateway);
        gateways.delete(gateway); assert.equal(sha(gateway.body), gateway.sha256);
        assert.equal(Buffer.byteLength(gateway.body), gateway.bytes);
        const body = JSON.parse(gateway.body), upstream = [...upstreams].find(u => wire(JSON.parse(u.body)) === wire(body)); assert(upstream);
        upstreams.delete(upstream); assert.equal(sha(upstream.body), upstream.sha256); assert.equal(wire(payload(event)), wire(body));
        const frames = upstream.reply.split('\n').filter((s: string) => s.startsWith('data: {'))
          .map((s: string) => JSON.parse(s.slice(6)));
        assert.equal(frames.length, 2); assert(upstream.reply.endsWith('data: [DONE]\n\n'));
        const delta = frames[0].choices[0].delta;
        const parsed = events.find(v => v.kind === 'model.attempt.finished' && v.traceId === event.traceId && v.spanId === event.spanId); assert(parsed);
        if (delta.tool_calls) {
          const calls = delta.tool_calls.map((t: any) => ({ type: 'toolCall', id: t.id,
            name: t.function.name, arguments: JSON.parse(t.function.arguments) }));
          assert.deepEqual(payload(parsed).content, calls);
          for (const call of calls) {
            const a = archives.find(a => a.detail.toolCallId === call.id); assert(a);
            assert.equal(a.detail.name, call.name); assert.deepEqual(a.value.arguments, call.arguments);
          }
        } else assert(payload(parsed).content.some((c: any) => c.type === 'text' && c.text === delta.content));
        mainRequests++;
      }
      assert.equal(gateways.size, 0); assert.equal(upstreams.size, 0);
      const plan = archives.find(a => a.detail.name === 'update_plan'); assert(plan && !plan.detail.isError);
      assert.equal(plan.value.arguments.contractHash, e.contractHash);
      assert.equal(plan.value.arguments.steps[0].text, '运行 Godot 原生试玩');
      const comparison = r.rows('visual-comparison')[0], assessment = r.rows('visual-assessment')[0], play = plays[0];
      assert.equal(r.rows('visual-comparison').length, 1); assert.equal(r.rows('visual-assessment').length, 1);
      assert.equal(comparison.diagnosticOnly, true); assert.equal(comparison.selection.includeFinal, false);
      assert.deepEqual(comparison.selection.pairs, [{ referenceFrameId: e.referenceFrameId, actualCaptureId: 'capture-3' }]);
      assert.equal(assessment.diagnosticOnly, false);
      const missing = archives.find(a => a.detail.name === 'evaluate_game_visuals' &&
        a.value.arguments.stagePairs?.[0]?.actualStage.phase === 'draft'); assert(missing);
      assert(JSON.parse(missing.value.result.content[0].text).error);
      assert.equal(e.scopeRefusals.length, 1);
      const refusal = e.scopeRefusals[0]; assert.match(refusal.error, /会话可追溯范围/);
      assert.notEqual(refusal.originalSession, refusal.attemptedSession);
      assert.equal(refusal.perceptionRequestsBefore, 3); assert.equal(refusal.perceptionRequestsAfter, 3);
      const cloudPath = join(e.root, 'api/server.sqlite'); await original(cloudPath);
      const cloud = new DatabaseSync(cloudPath, { readOnly: true }); cloud.exec('BEGIN');
      try {
        const c = records(cloud, e.owner), usage = records(cloud, 'system').rows('usage');
        assert.deepEqual(c.rows('generation'), []);
        const perceptions = c.rows('perception-job'); assert.equal(perceptions.length, 3); assert.equal(e.perceptions.length, 3);
        assert.equal(perceptions.filter(p => p.purpose === 'vision').length, 2);
        assert.equal(perceptions.filter(p => p.purpose === 'score').length, 1);
        assert.equal(perceptions.find(p => p.purpose === 'score').visualScore, 62);
        const reference = r.get('reference-media', e.reference.id);
        assert.deepEqual(reference, { ...e.reference, ownerId: e.owner });
        const refDirectory = join(root, 'reference-media', sha(e.owner), reference.id);
        const refBytes = await original(join(refDirectory, 'original'));
        assert.equal(sha(refBytes), reference.sha256); assert.equal(refBytes.length, reference.bytes);
        assert(refBytes.equals(movies.get(play.id).avi)); // explicitly a self-reference diagnostic.
        const observations = r.rows('image-observation-intent'); assert.equal(observations.length, 1);
        const remaining = new Set<any>(e.perceptions);
        for (const job of perceptions) {
          assert.equal(job.status, 'completed'); assert.equal(job.sourceVersion, play.sourceSha256);
          assert.equal(job.projectId, e.project.id); assert.equal(job.sessionId, e.session);
          const input = c.get('perception-input', job.id).input;
          assert.equal(digest({ ...input, requestId: undefined }), job.inputSha256);
          assert.equal(input.audios.length, 0);
          const archive = c.get('perception-request', job.id), response = c.get('perception-response', job.id);
          hashed(archive); hashed(response);
          assert.equal(archive.inputSha256, job.inputSha256); assert.equal(archive.sourceVersion, play.sourceSha256);
          assert.equal(response.requestArchiveSha256, archive.sha256); assert.equal(response.requestBodySha256, archive.requestBodySha256);
          assert.equal(response.transportOutcome, 'received'); assert.equal(response.httpStatus, 200);
          const sent = [...remaining].find(v => v.sha256 === archive.requestBodySha256); assert(sent); remaining.delete(sent);
          assert.equal(sha(sent.body), sent.sha256); assert.equal(Buffer.byteLength(sent.body), archive.requestBodyBytes);
          const body = JSON.parse(sent.body), reply = JSON.parse(sent.reply);
          assert.equal(body.model, job.model); assert.equal(response.providerModel, body.model);
          assert.equal(response.providerResponseId, reply.id); assert.deepEqual(response.usage, reply.usage);
          assert.equal(sha(body.messages[0].content), archive.systemPromptSha256);
          const text = body.messages[1].content.filter((v: any) => v.type === 'text').map((v: any) => v.text).join('\n');
          assert.equal(sha(text), archive.userTextSha256); assert.equal(text.length, archive.userTextOriginalChars);
          // These diagnostic prompts contain no secret/URL/media literals;
          // the public diagnostic field is only its bounded 1200-char prefix.
          assert.equal(archive.sanitizedUserText, text.slice(0, 1200));
          assert.equal(sha(archive.sanitizedUserText), archive.sanitizedUserTextSha256);
          assert.equal(archive.userTextSanitized, text !== archive.sanitizedUserText);
          const images = body.messages[1].content.filter((v: any) => v.type === 'image_url');
          assert.equal(images.length, input.frames.length);
          const provenance = comparison.jobId === job.id ? comparison.imageProvenance :
            assessment.jobId === job.id ? assessment.imageProvenance : [observations[0].transport];
          assert.equal(provenance.length, images.length);
          const measured = [];
          for (const [i, f] of input.frames.entries()) {
            const bytes = Buffer.from(f.data, 'base64');
            assert.equal(bytes.toString('base64'), f.data);
            assert.equal(images[i].image_url.url, 'data:' + f.mime + ';base64,' + f.data);
            const p = provenance[i];
            assert.equal(p.version, 'perception-image-transport-v1');
            assert.equal(p.encoded.sha256, sha(bytes)); assert.equal(p.encoded.bytes, bytes.length);
            assert.equal(p.method, 'original'); assert.equal(p.alpha, 'unchanged');
            assert.deepEqual(p.original, p.encoded);
            let originalBytes: Buffer;
            if (f.id.startsWith('reference-')) {
              const frame = reference.frames.find((v: any) => 'reference-' + v.id === f.id); assert(frame);
              originalBytes = await original(join(refDirectory, frame.id + '.jpg'));
              assert.equal(sha(originalBytes), frame.sha256); assert.equal(originalBytes.length, frame.bytes);
              assert.equal(f.seconds, frame.seconds);
            } else if (f.id === 'actual-final') {
              originalBytes = await original(join(root, 'engine-jobs', sha(e.owner), play.engineJobId, 'artifacts', play.screenshotSha256));
              assert.equal(sha(originalBytes), play.screenshotSha256);
            } else {
              const id = f.id === 'actual-frame' ? 'capture-3' : f.id.replace(/^actual-/u, '');
              originalBytes = captures.get(play.id + ':' + id)!; assert(originalBytes);
              if (f.id !== 'actual-frame') assert.equal(f.seconds, play.captures.find((c: any) => c.id === id).seconds);
            }
            assert(originalBytes.equals(bytes)); perceptionImages++;
            measured.push({ id: f.id, kind: 'image', sha256: sha(bytes), bytes: bytes.length, seconds: f.seconds });
          }
          assert.deepEqual(measured, job.inputManifest); assert.deepEqual(measured, archive.evidenceManifest);
          const output = c.get('perception-output', job.id);
          assert.equal(output.text, reply.choices[0].message.content);
          assert.equal(sha(output.text), job.outputSha256); assert.equal(sha(output.text), response.rawOutput.sha256);
          assert.equal(Buffer.byteLength(output.text), response.rawOutput.bytes); assert.equal(output.text.length, response.rawOutput.chars);
          assert.deepEqual(JSON.parse(output.text), job.result);
          assert(job.result.unknowns.some((s: string) => s.includes('remain unverified')));
          const u = usage.find(u => u.id === job.usageId); assert(u);
          assert.equal(u.perceptionJobId, job.id); assert.equal(u.userId, e.owner); assert.equal(u.status, 'completed');
        }
        assert.equal(remaining.size, 0); assert.equal(e.decisions.length, 3);
        for (const decision of e.decisions) {
          assert.equal(sha(decision.body), decision.sha256);
          const sent = JSON.parse(decision.body), requested = events.filter(v => v.kind === 'model.decision.request' &&
            digest(payload(v).observation.gameState) === digest(sent.state.game_state)); assert.equal(requested.length, 1);
          const { model: alias, ...before } = payload(requested[0]).request;
          const { model: physical, ...after } = sent; assert.equal(alias, 'system-one'); assert.deepEqual(before, after);
          const event = events.find(v => v.kind === 'model.decision.response' && v.spanId === requested[0].spanId); assert(event);
          const { requestId, ...received } = payload(event).response;
          const { requestId: upstreamId, ...reply } = JSON.parse(decision.reply);
          assert(upstreamId.startsWith('unbilled-stage-main-')); assert.deepEqual(received, reply);
          const u = usage.find(u => u.id === requestId); assert(u);
          assert.equal(u.userId, e.owner); assert.equal(u.model, physical); assert.equal(u.status, 'completed');
          assert.equal(u.capability, 'decision');
        }
      } finally { cloud.exec('ROLLBACK'); cloud.close(); }
    } else if (!control) {
      assert.equal(e.cases.length, 9); assert.equal(e.requests.length, 48);
      for (const name of ['missing-stage', 'foreign-owner', 'source-changed', 'forged-frame-index', 'rendering-downgrade']) {
        const c = e.cases.find((c: any) => c.name === name); assert(c?.error && c.playtestId);
      }
      for (const name of ['headless-target', 'wallclock-dwell', 'browser-action-barrier']) {
        const c = e.cases.find((c: any) => c.name === name); assert(c?.result.error); assert.equal(c.result.id, undefined);
      }
      for (const t of e.tampering) {
        assert.equal(sha(await original(t.path)), t.originalSha256);
        assert.equal(sha(await original(t.retainedPath)), t.changedSha256);
        assert.notEqual(t.originalSha256, t.changedSha256); assert(t.error);
      }
      assert.equal(e.tampering.length, 4);
      const baseline = plays.find(p => p.id === e.baseline.id), replay = plays.find(p => p.id === e.replay.id);
      assert.notEqual(replay.sourceSha256, baseline.sourceSha256);
      assert.equal(replay.nativeReplay.baselineSourceSha256, baseline.sourceSha256);
      assert.equal(replay.nativeReplay.recipeSha256, baseline.nativeInputRecipe.sha256);
      assert.equal(replay.nativeReplay.confirmedCommands, 4); assert.deepEqual(replay.requestIds, []);
      const first = movies.get(baseline.id), second = movies.get(replay.id);
      assert.deepEqual(first.sequence, second.sequence.map((v: any) => ({
        ...v, beforeObservationId: v.beforeObservationId.replace(replay.engineJobId, baseline.engineJobId),
        afterObservationId: v.afterObservationId.replace(replay.engineJobId, baseline.engineJobId),
      })));
      const changed = e.cases.find((c: any) => c.name === 'changed-rendering');
      const oldCombat = baseline.captureTargets.find((t: any) => t.id === 'combat').evidence.captureId;
      const newCombat = replay.captureTargets.find((t: any) => t.id === 'combat').evidence.captureId;
      assert.equal(sha(captures.get(baseline.id + ':' + oldCombat)!), changed.oldCombatSha256);
      assert.equal(sha(captures.get(replay.id + ':' + newCombat)!), changed.newCombatSha256);
      assert.notEqual(changed.oldCombatSha256, changed.newCombatSha256);
      const retained = plays.find(p => p.id === e.retained.id);
      assert.equal(retained.inputActions, 42); assert.equal(retained.lastObservedState.level, 22);
      assert(retained.captures.length < movies.get(retained.id).observations.length);
      assert(retained.captures.some((c: any) => c.id === retained.captureTargets[0].evidence.captureId));
      const unmatched = new Set<any>(e.requests);
      for (const event of events.filter(v => v.kind === 'observation' && v.name === 'model.decision.request')) {
        const sent = payload(event), captured = [...unmatched].find(v => digest(JSON.parse(v.raw)) === digest(sent.request));
        assert(captured); unmatched.delete(captured); assert.equal(sha(captured.raw), captured.sha256);
        assert.deepEqual(JSON.parse(captured.raw), sent.request);
        assert.deepEqual(sent.request.state.game_state, sent.observation.gameState);
        assert.equal(sha(captured.reply.body), captured.reply.sha256);
        const response = events.find(v => v.kind === 'observation' && v.name === 'model.decision.response' &&
          payload(v).spanId === sent.spanId); assert(response);
        assert.deepEqual(payload(response).response, JSON.parse(captured.reply.body));
      }
      assert.equal(unmatched.size, 0);
      for (const read of e.reads) {
        const bytes = captures.get(baseline.id + ':' + read.captureId)!; assert(bytes);
        assert.equal(sha(bytes), read.sha256);
        if (read.bytes !== undefined) assert.equal(bytes.length, read.bytes);
      }
    }
    return { evidence: resolve(path), kind, plays: plays.length, engineJobs: jobs.length,
      traceEvents: events.length, checkpoints: checkpoints.length, toolArchives: archives.length,
      mainRequests, decisions: main ? e.decisions.length : e.requests.length,
      commands: commandsCount, observations: observationCount, recipes: recipesCount,
      captures: captureCount, perceptionImages, pixels: pixelReports };
  } finally { db.exec('ROLLBACK'); db.close(); }
}
const cases = [await audit(values.control, 'control'), await audit(values.direct, 'direct'), await audit(values.main, 'main')];
for (const file of sources) assert.equal(sha(await readFile(file.path)), file.sha256, file.path);
const report = { protocol: 'godot-stage-captures-original-audit-v1', status: 'passed', cases, sources,
  decoder: { path: decoderPath, sha256: decoderSha256 }, paidCalls: 0,
  grantsAcceptance: false, fullGoalComplete: false,
  note: 'Original AVI JPEGs and rendered frame identity, fixed input, ordinary supervised Main HTTP/SSE and actual uploaded image bytes. Local unbilled protocol replies and deliberate diagnostic self-reference do not prove original-game fidelity, full gameplay or audio synchronization.' };
await writeFile(values.output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: report.status, cases: cases.map(({ pixels: _, ...c }) => c), sourceReads: sources.length }));
