// Independent receipt audit: no production service, mapper or parser imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
const { values } = parseArgs({ options: Object.fromEntries(
  ['godot', 'web', 'godot-log', 'web-log', 'before-profile', 'after-profile', 'output']
    .map(k => [k, { type: 'string' as const }])) });
for (const key of ['godot', 'web', 'godot-log', 'web-log', 'before-profile', 'after-profile', 'output'])
  assert(values[key], key);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const originals: { path: string; bytes: number; sha256: string }[] = [];
async function read(path: string) {
  const b = await readFile(path);
  originals.push({ path: resolve(path), bytes: b.length, sha256: sha(b) }); return b;
}
const json = async (path: string) => JSON.parse((await read(path)).toString());
const profiles = [];
for (const [name, path] of [['before', values['before-profile']!], ['after', values['after-profile']!]]) {
  const p = await json(path);
  assert.equal(p.protocol, 'retained-native-video-read-profile-v1');
  assert.equal(p.failure, ''); assert(p.readonlyDatabase); assert.equal(p.paidCalls, 0);
  assert.equal(p.evaluatedCaseWrites, 0);
  assert.equal(sha(await read(p.databasePath)), p.databaseBefore);
  assert.equal(sha(await read(p.evidencePath)), p.evidenceSha256);
  const files = p.calls.filter((c: any) => c.category === 'isolated-file');
  assert(files.every((c: any) => c.operation === 'fingerprint_project' && !c.error));
  assert.equal(files.length, name === 'before' ? 24 : 12);
  profiles.push({ name, calls: files.length, pages: 3,
    totalFingerprintMilliseconds: files.reduce((n: number, c: any) => n + c.milliseconds, 0),
    scope: 'parent-validation-only' });
}
const runs = [];
for (const [engine, path, log] of [
  ['Godot', values.godot!, values['godot-log']!], ['Web', values.web!, values['web-log']!],
]) {
  const e = await json(path), stdout = (await read(log)).toString();
  assert(stdout.includes(path)); assert.match(stdout, /ℹ pass 1\b/u);
  assert.match(stdout, /ℹ fail 0\b/u); assert.match(stdout, /ℹ cancelled 0\b/u);
  assert.match(stdout, /ℹ skipped 0\b/u);
  assert.equal(e.protocol, 'video-observation-times-native-v1'); assert.equal(e.engine, engine);
  assert(e.passed); assert.equal(e.failure, ''); assert.equal(e.paidCalls, 0); assert.equal(e.acceptance, false);
  assert.deepEqual(e.sources, e.sourcesAfter);
  for (const s of e.sourcesAfter) assert.equal(sha(await read(s.path)), s.sha256);
  assert.equal(e.modelRequests.length, 2);
  assert.equal(e.apiRequests.filter((r: any) => r.method === 'POST' && r.url === '/api/perception').length, 2);
  assert.equal(e.denied.length, 13);
  for (const d of e.denied) {
    assert(d.error); assert(d.newApiRequests.every((r: any) => r.method === 'GET'));
    if (d.mutation?.retained) assert.equal(sha(await read(d.mutation.retained)), d.mutation.changedSha256);
  }
  const cloudPath = join(e.root, 'cloud.sqlite'); await read(cloudPath);
  const db = new DatabaseSync(cloudPath, { readOnly: true });
  try {
    const jobs = db.prepare('SELECT id,data FROM records WHERE kind=? AND owner=?')
      .all('perception-job', e.owner).map((r: any) => ({ ...r, value: JSON.parse(r.data) }));
    assert.equal(jobs.length, 2);
    for (const row of jobs) {
      const input = JSON.parse((db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get('perception-input', row.id, e.owner) as any).data).input;
      const output = JSON.parse((db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get('perception-output', row.id, e.owner) as any).data).text;
      assert.equal(sha(JSON.stringify({ ...input, requestId: undefined })), row.value.inputSha256);
      assert.equal(sha(output), row.value.outputSha256);
    }
  } finally { db.close(); }
  for (const m of e.modelRequests) {
    assert.equal(sha(m.raw), m.sha256); assert.equal(sha(m.reply), m.replySha256);
  }
  const native = engine === 'Godot' ? await read(join(e.root, 'engine-jobs', sha(e.owner),
    e.playtest.engineJobId, 'movie/original.avi')) : undefined;
  let nativeRows = 0;
  const visibleCounts = [];
  for (const name of ['list_references', 'inspect_playtest_capture']) {
    const selected = e.pages.filter((p: any) => p.name === name && p.args.videoObservation.observationIndex === 0);
    let cursor = 0, total = selected[0].result.total;
    for (const page of selected) {
      if (page.args.offset !== cursor) break;
      const p = page.result, summary = JSON.parse(page.summary);
      assert.equal(p.acceptance, false); assert.equal(p.semanticSynchronization, 'unverified');
      assert.equal(p.modelTimingAccuracy, 'unknown'); assert.equal(p.status, 'mapped');
      assert.equal(summary.offset, cursor); assert(summary.rows.length > 0);
      assert.deepEqual(summary.rows, p.rows.slice(0, summary.rows.length));
      for (const r of p.rows) if (r.nativeFrame) {
        assert(native);
        const b = native.subarray(r.nativeFrame.dataOffset, r.nativeFrame.dataOffset + r.nativeFrame.bytes);
        assert.equal(sha(b), r.nativeFrame.sha256); nativeRows++;
      }
      cursor += summary.rows.length;
      assert.equal(summary.nextOffset, cursor < total ? cursor : null);
      if (summary.nextOffset === null) break;
    }
    assert.equal(cursor, total); visibleCounts.push({ name, total });
  }
  if (engine === 'Godot') assert(nativeRows > 0);
  runs.push({ engine, evidence: resolve(path), pages: e.pages.length, visibleCounts, nativeRows,
    modelRequests: 2, rejectionControls: 13, testFrameworkPassed: true, cancelled: 0,
    unchangedTest: e.sources.find((s: any) => s.path.endsWith('/tests/video-observation-times-native.test.ts')) });
}
const beforeProfile = JSON.parse((await readFile(values['before-profile']!)).toString());
const originalRun = await json(beforeProfile.evidencePath);
assert.equal(originalRun.sources.find((s: any) => s.path.endsWith('/tests/video-observation-times-native.test.ts'))?.sha256,
  runs[0].unchangedTest.sha256, 'The original Godot E2E and its 120-second limit remain unchanged');
await read(new URL(import.meta.url).pathname);
await writeFile(values.output!, JSON.stringify({ protocol: 'independent-native-video-read-consolidation-v1',
  profiles, runs, originals, paidCalls: 0, evaluatedCaseWrites: 0, acceptance: false, fullGoalComplete: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output!), profiles, runs }));
