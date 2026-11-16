// Read-only timing against retained unpaid native protocol evidence. This
// neither replays input nor opens the original database for writing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';

const sha = (v: Uint8Array) => createHash('sha256').update(v).digest('hex');
const evidencePath = resolve(process.argv[2] ?? '');
const original = await readFile(evidencePath), evidence = JSON.parse(original.toString());
const duplicateVideoReads = process.argv.includes('--legacy-duplicate-reads');
assert.equal(evidence.protocol, 'video-observation-times-native-v1');
assert.equal(evidence.engine, 'Godot');
assert.equal(evidence.paidCalls, 0);
assert.equal(evidence.acceptance, false);
assert.equal(evidence.playtest.status, 'passed');
const root = await realpath(await mkdtemp('/tmp/lm-native-read-profile-'));
const databasePath = join(evidence.root, 'local.sqlite');
const databaseBefore = sha(await readFile(databasePath));
const db = new DatabaseSync(databasePath, { readOnly: true });
const readStore = {
  get(kind: string, id: string, owner?: string) {
    const row = owner === undefined
      ? db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, id)
      : db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?').get(kind, id, owner);
    return row ? JSON.parse(row.data as string) : null;
  },
  list(kind: string, owner?: string) {
    const rows = owner === undefined
      ? db.prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid').all(kind)
      : db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, owner);
    return rows.map(row => JSON.parse(row.data as string));
  },
  put() { assert.fail('Profiling must not write retained records'); },
} as unknown as Store;
const executor = new IsolatedExecutor(root);
const projects = new ProjectService(readStore, evidence.root);
const engines = new EngineService(readStore, evidence.root, executor, projects);
const playtests = new PlaytestService(readStore, evidence.root, executor, projects, 'http://unused.invalid',
  undefined, engines);
const calls: { category: string; milliseconds: number; phase: string; operation?: string; error?: string }[] = [];
let phase = 'readiness', failure = '';
function instrument(target: any, key: string, category = key) {
  const original = target[key].bind(target);
  target[key] = async (...args: any[]) => {
    const start = performance.now(), at = phase;
    let error: string | undefined;
    try { return await original(...args); }
    catch (e) { error = String(e); throw e; }
    finally { calls.push({ category, milliseconds: performance.now() - start, phase: at,
      ...(key === 'file' ? { operation: args[2] } : {}), ...(error ? { error } : {}) }); }
  };
}
instrument(executor, 'file', 'isolated-file');
instrument(executor, 'spawn', 'isolated-spawn');
instrument(engines, 'movie', 'original-movie');
instrument(engines, 'nativePlaytestInputs', 'original-inputs');
instrument(playtests, 'capturedVideoSample');
instrument(playtests, 'nativeAudiovisualEvidence');
const started = performance.now();
try {
  assert((await executor.ready()).available);
  for (let page = 0; page < 3; page++) {
    // Profile parent validation only; the full unchanged E2E separately
    // includes original-job GETs, projections, pagination and mutations.
    phase = `page-${page}-before-video`;
    const separateVideo = duplicateVideoReads
      ? await playtests.capturedVideoSample(evidence.owner, evidence.playtest.id,
        'native-video', { requireCurrentSource: true }) : undefined;
    phase = `page-${page}-before-av`;
    const native = await playtests.nativeAudiovisualEvidence(evidence.owner, evidence.playtest.id, 'native-video');
    const video = separateVideo ?? native.video;
    phase = `page-${page}-after-video`;
    const separateAfter = duplicateVideoReads
      ? await playtests.capturedVideoSample(evidence.owner, evidence.playtest.id,
        'native-video', { requireCurrentSource: true }) : undefined;
    phase = `page-${page}-after-av`;
    const verified = await playtests.nativeAudiovisualEvidence(evidence.owner, evidence.playtest.id, 'native-video');
    const after = separateAfter ?? verified.video;
    assert(video.bytes.equals(after.bytes));
    assert(native.movie.bytes.equals(verified.movie.bytes));
    assert.deepEqual(native.inputs, verified.inputs);
  }
} catch (e) { failure = String(e); throw e; }
finally {
  phase = 'close-playtests'; const start = performance.now(); await playtests.close();
  calls.push({ category: 'close-playtests', milliseconds: performance.now() - start, phase });
  phase = 'close-engines'; const engineStart = performance.now(); await engines.close();
  calls.push({ category: 'close-engines', milliseconds: performance.now() - engineStart, phase });
  phase = 'close-executor'; const executorStart = performance.now(); await executor.close();
  calls.push({ category: 'close-executor', milliseconds: performance.now() - executorStart, phase });
  db.close();
  assert.equal(sha(await readFile(databasePath)), databaseBefore);
  assert.equal(sha(await readFile(evidencePath)), sha(original));
  const categories = [...new Set(calls.map(c => c.category))].map(category => {
    const selected = calls.filter(c => c.category === category);
    return { category, count: selected.length, totalMilliseconds: selected.reduce((n, c) => n + c.milliseconds, 0),
      maximumMilliseconds: Math.max(...selected.map(c => c.milliseconds)) };
  });
  const output = join(root, 'profile.json');
  await writeFile(output, JSON.stringify({ protocol: 'retained-native-video-read-profile-v1',
    evidencePath, evidenceSha256: sha(original), databasePath, databaseBefore, root,
    duplicateVideoReads, scope: 'parent-validation-only',
    readonlyDatabase: true, paidCalls: 0, evaluatedCaseWrites: 0,
    milliseconds: performance.now() - started, failure, categories, calls,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ output, categories, failure }));
}
