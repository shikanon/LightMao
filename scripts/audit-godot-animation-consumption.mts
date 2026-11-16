import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const binary = await detectFfmpeg();
assert(binary, 'existing FFmpeg is required; no install or media generation');

/** Read original records and decode original MovieWriter bytes. Never invoke
 * the tested loader, engine, Main selector, provider or a paid case. */
async function audit(path: string) {
  path = resolve(path);
  const evidenceBytes = await readFile(path), e = JSON.parse(evidenceBytes.toString());
  assert.equal(e.protocol, 'lightmao-godot-animation-consumption-native-v1');
  assert.deepEqual(e.exitSources, e.sources);
  assert.equal(e.paidCalls, 0); assert.equal(e.originalCaseWrites, 0);
  assert.equal(e.fullGoalComplete, false); assert.equal(e.grantsAcceptance, false);
  if (!e.baseline) for (const file of e.sources)
    assert.equal(hash(await readFile(resolve(file.path))), file.sha256, file.path);
  const root = dirname(path), database = join(root, 'native.sqlite');
  const before = hash(await readFile(database)), db = new DatabaseSync(database, { readOnly: true });
  db.exec('BEGIN');
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, e.owner) as { data: string } | undefined;
    assert(row, kind + ':' + id); return JSON.parse(row.data);
  };
  const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
    .all(kind, e.owner) as { data: string }[]).map(row => JSON.parse(row.data));
  try {
    const job = get('engine-job', e.final.id), snapshot = get('engine-input', e.final.id);
    const { inputHash, connectionRevision, ...exposedJob } = job;
    assert.deepEqual(exposedJob, e.final);
    assert.equal(inputHash, digest({ action: job.action, frames: job.frames, timeoutSeconds: job.timeoutSeconds,
      requestId: job.requestId, visible: job.visible, movieCapture: job.movieCapture }));
    const request = get('engine-request', hash(`${job.projectId}\0${job.runId || ''}\0${job.requestId}`));
    assert.equal(request.jobId, job.id); assert.equal(request.inputHash, inputHash);
    const connection = get('engine-connection', job.projectId);
    assert.equal(connection.revision, connectionRevision); assert.equal(connection.sha256, job.executableSha256);
    assert.equal(snapshot.sha256, digest(snapshot.files));
    assert.equal(job.snapshot.sha256, snapshot.sha256);
    assert.equal(job.status, e.mode === 'negative' ? 'failed' : 'completed');
    assert.equal(rows('generation').length, 0); assert.equal(rows('run').length, 0);
    for (const file of snapshot.files) {
      assert(!file.path.startsWith('/') && !file.path.split('/').includes('..'));
      const bytes = await readFile(join(e.project.root, file.path));
      assert.equal(hash(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
    }
    for (const [path, content] of Object.entries(e.files))
      assert.equal((await readFile(join(e.project.root, path))).toString(), content);
    for (const file of e.prepared.committedFiles) {
      const input = snapshot.files.find((v: any) => v.path === file.path);
      assert(input, file.path); assert.equal(input.sha256, file.sha256); assert.equal(input.bytes, file.bytes);
    }
    const manifestBytes = await readFile(join(e.project.root, e.prepared.manifestPath));
    assert.equal(hash(manifestBytes), e.prepared.manifestSha256);
    const manifest = JSON.parse(manifestBytes.toString());
    assert.equal(manifest.frames.length, 3);
    assert.equal(manifest.source.sha256, e.args.expectedSourceSha256);
    assert.equal(manifest.fps, 2); assert.deepEqual(manifest.frameSize, { width: 64, height: 64 });
    assert.deepEqual(manifest.pivot.pixels, { x: 16, y: 48 });
    for (const frame of manifest.frames) {
      assert.deepEqual(frame.pivot, manifest.pivot.pixels);
      assert.equal(frame.durationMs, 500);
    }
    const helper = await readFile(join(e.project.root, e.helper.path));
    assert.equal(hash(helper), e.helper.sha256); assert.equal(helper.toString(), e.helper.text);
    for (const observed of e.observations) {
      const { jobId, ...actual } = get('godot-playtest-observation', observed.id);
      assert.equal(jobId, job.id); assert.deepEqual(actual, observed);
    }
    const folder = join(root, 'engine-jobs', hash(e.owner), job.id);
    for (const artifact of job.artifacts) {
      const bytes = await readFile(join(folder, 'artifacts', artifact.sha256));
      assert.equal(hash(bytes), artifact.sha256); assert.equal(bytes.length, artifact.bytes);
    }
    const originalPath = join(folder, 'movie/original.avi');
    const originalStat = await lstat(originalPath);
    assert(originalStat.isFile() && !originalStat.isSymbolicLink() && originalStat.nlink === 1 && originalStat.size <= 64 * 1024 * 1024);
    const original = await readFile(originalPath), copied = await readFile(e.actual.path);
    assert.deepEqual(original, copied); assert.equal(hash(original), e.actual.sha256);
    assert.equal(original.length, e.actual.bytes);
    assert.equal(original.subarray(0, 4).toString(), 'RIFF');
    assert.equal(original.subarray(8, 12).toString(), 'AVI ');
    const log = get('engine-log', job.id);
    if (e.mode === 'negative') {
      assert.deepEqual(log, e.engineLog); assert.equal(job.nativeMovie.status, 'partial');
      assert.equal(job.nativeMovie.original.sha256, hash(original));
      assert(job.phases.reduce((sum: number, phase: any) => sum + phase.errorCount, 0) >= 6);
      assert.equal(job.verification, 'not_run');
      const result = e.observations[0].state.results;
      assert.equal(result.length, 6);
      assert.deepEqual(result.map((v: any) => v.case),
        ['missing-texture', 'changed-pivot', 'static-tiles', 'invalid-clock', 'invalid-clock', 'invalid-clock']);
      for (const item of result) {
        assert.equal(item.priorPreserved, true); assert.equal(item.visible, true); assert.equal(item.frame, 1);
        if (item.case === 'invalid-clock') assert.equal(item.selected, -1);
        else { assert.equal(item.loaded, false); assert.equal(item.durationMs, 1500); }
      }
      for (const [path, data] of Object.entries(e.negativeManifests))
        assert.deepEqual(JSON.parse((await readFile(join(e.project.root, path))).toString()), data);
      return { mode: 'negative', evidenceSha256: hash(evidenceBytes), sourceSha256: snapshot.sha256,
        helperSha256: hash(helper), status: job.status, cases: result.length, partialMovieBytes: original.length };
    }
    assert.equal(job.nativeMovie.status, 'available');
    assert(job.phases.every((phase: any) => phase.code === 0 && phase.errorCount === 0));
    const receipt = JSON.parse((await readFile(join(folder, 'movie/receipt.json'))).toString());
    assert.deepEqual(receipt, e.movie); assert.equal(receipt.sourceSha256, snapshot.sha256);
    assert.equal(receipt.container.sha256, hash(original));
    assert.equal(receipt.driverSha256, get('engine-driver', job.id).sha256);
    const commands = rows('godot-playtest-input').filter((c: any) => c.jobId === job.id);
    assert.equal(receipt.commandsSha256, digest(commands)); assert.equal(commands.at(-1).quit, true);
    assert.equal(receipt.observationsSha256, job.artifacts.find((v: any) => v.path === 'playtest-observations.json').sha256);
    assert.equal(receipt.clock, 'fixed-engine-time'); assert.equal(receipt.acceptance, false);
    assert.equal(receipt.semanticSynchronization, 'unverified');
    assert.equal(receipt.video.frameCount, receipt.video.frameSeconds.length);
    assert(receipt.video.frameSeconds.every((seconds: number, index: number) => Math.abs(seconds - index / 60) < 1e-9));
    const width = e.actual.sampleWidth ?? 1;
    const filter = width === 1 ? 'format=rgb24,crop=1:1:144:144' : 'format=rgb24,crop=192:1:96:160';
    const decoded = spawnSync(binary!.path, ['-v', 'error', '-xerror', '-i', originalPath,
      '-map', '0:v:0', '-an', '-vf', filter, '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { maxBuffer: 4 * 1024 * 1024 });
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    const rgb = decoded.stdout;
    assert.equal(rgb.length, receipt.video.frameCount * width * 3);
    assert.deepEqual(rgb, await readFile(e.actual.samplePath));
    assert.equal(hash(rgb), e.actual.sampleSha256); assert.deepEqual([...rgb], e.actual.rgb);
    const color = (frame: number, x = 0) => {
      const [r, g, b] = rgb.subarray((frame * width + x) * 3, (frame * width + x) * 3 + 3);
      return r > 170 && g < 80 && b < 80 ? 'red' : b > 170 && r < 80 && g < 80 ? 'blue'
        : r > 170 && g > 170 && b < 80 ? 'yellow' : 'background';
    };
    const spans: { frame: number; primary: string; secondary?: string }[] = [];
    for (let frame = 0; frame < receipt.video.frameCount; frame++) {
      const primary = color(frame, width === 1 ? 0 : 32);
      const secondary = width === 1 ? undefined : color(frame, 144);
      if (primary !== spans.at(-1)?.primary || secondary !== spans.at(-1)?.secondary)
        spans.push({ frame, primary, ...(secondary ? { secondary } : {}) });
      if (width !== 1) for (const [center, phase, left, right] of
        [[32, primary, 20, 43], [144, secondary, 132, 155]] as const) {
        if (phase === 'background') continue;
        const points = Array.from({ length: 64 }, (_, x) => center - 32 + x).filter(x => color(frame, x) === phase);
        assert(Math.abs(points[0] - left) <= 2 && Math.abs(points.at(-1)! - right) <= 2);
      }
    }
    if (width === 1) {
      assert.deepEqual(spans.map(s => s.primary), e.baseline
        ? ['background', 'red', 'blue', 'yellow', 'red', 'blue', 'yellow']
        : ['background', 'red', 'blue', 'yellow', 'background', 'red', 'blue', 'yellow']);
      assert.equal(e.observations[3].state.visible, e.baseline);
      assert.equal(e.observations[3].state.playing, false);
      assert.equal(e.observations[4].state.frame, 0); assert.equal(e.observations[4].state.visible, true);
      const nearEnd = e.observations[3].engineFrame - 1;
      assert.equal(color(nearEnd), e.baseline ? 'yellow' : 'background');
    } else {
      assert.deepEqual(spans.map(s => [s.primary, s.secondary]), [
        ['background', 'background'], ['red', 'red'], ['blue', 'red'], ['yellow', 'blue'],
        ['background', 'blue'], ['background', 'yellow'], ['background', 'background'],
        ['red', 'background'], ['blue', 'background'], ['yellow', 'background'], ['background', 'background'],
        ['red', 'background'], ['blue', 'background'], ['yellow', 'background'],
        ['red', 'background'], ['blue', 'background'], ['yellow', 'background'],
      ]);
      assert(Math.abs(spans[4].frame - spans[1].frame - 54) <= 1);
      assert(Math.abs(spans[14].frame - spans[11].frame - 36) <= 1);
      for (const observed of e.observations) assert.equal(observed.state.playing, false);
      assert.equal(e.observations[4].state.otherElapsed, e.observations[3].state.otherElapsed);
    }
    return { mode: width === 1 ? e.baseline ? 'baseline' : 'native' : 'event',
      evidenceSha256: hash(evidenceBytes), sourceSha256: snapshot.sha256, helperSha256: hash(helper),
      frameCount: receipt.video.frameCount, originalBytes: original.length, spans };
  } finally {
    db.exec('ROLLBACK'); db.close();
    assert.equal(hash(await readFile(database)), before, 'audit cannot rewrite the native database');
  }
}

const { values } = parseArgs({ options: { pre: { type: 'string' }, native: { type: 'string' },
  event: { type: 'string' }, negative: { type: 'string' }, out: { type: 'string' } } });
assert(values.pre && values.native && values.event && values.negative && values.out);
const results = [];
for (const path of [values.pre, values.native, values.event, values.negative]) results.push(await audit(path));
assert.deepEqual(results.map(v => v.mode), ['baseline', 'native', 'event', 'negative']);
assert.notEqual(results[0].helperSha256, results[1].helperSha256);
assert.equal(results[1].helperSha256, results[2].helperSha256);
assert.equal(results[2].helperSha256, results[3].helperSha256);
const output = { protocol: 'lightmao-godot-animation-consumption-audit-v1', results,
  paidCalls: 0, originalCaseWrites: 0, fullGoalComplete: false, grantsAcceptance: false };
await writeFile(resolve(values.out), JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ output: resolve(values.out), results, fullGoalComplete: false }));
