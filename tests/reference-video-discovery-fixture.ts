import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const originalVideoRoot = '/tmp/lightmao-reference-task83-full-game-20261113';
export const videoDigest = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
export async function originalVideoFixture() {
  const files = new Map<string, string>();
  const read = async (path: string) => { const bytes = await readFile(path); files.set(path, videoDigest(bytes)); return bytes; };
  const rows = [];
  for (const path of ['agent/local.sqlite', 'api/server.sqlite']) {
    const db = join(originalVideoRoot, path); await read(db);
    assert.equal((await readFile(db + '-wal').catch(() => Buffer.alloc(0))).length, 0);
    const result = spawnSync('python3', ['-c', [
      'import sqlite3,json,pathlib,sys',
      'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
      'k=("reference-media","video-observation-intent","perception-job")',
      'print(json.dumps([{"kind":k,"id":i,"owner":o,"value":json.loads(d)} for k,i,o,d in c.execute("select kind,id,owner,data from records where kind in ("+",".join("?" for _ in k)+") order by rowid",k)],ensure_ascii=False))',
    ].join('\n'), db], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr); rows.push(...JSON.parse(result.stdout));
  }
  const referenceRow = rows.find(r => r.kind === 'reference-media')!, owner = referenceRow.owner;
  const reference = referenceRow.value, intents = rows.filter(r => r.kind === 'video-observation-intent').map(r => r.value);
  const jobs = rows.filter(r => r.kind === 'perception-job' && intents.some(i => i.jobId === r.id)).map(r => r.value);
  assert.equal(intents.length, 3); assert.equal(jobs.length, 3);
  const sourcePath = join(originalVideoRoot, 'agent/reference-media', videoDigest(owner), reference.id, 'original');
  const source = await read(sourcePath); assert.equal(videoDigest(source), reference.sha256);
  const folder = join(originalVideoRoot, 'agent/video-observations', owner), windows = [];
  for (const name of (await readdir(folder)).filter(n => /^[a-f0-9]{64}\.json$/u.test(n))) {
    const receiptPath = join(folder, name), sample = JSON.parse((await read(receiptPath)).toString());
    const intent = intents.find(i => i.windowManifestSha256 === sample.manifestSha256);
    if (!intent) continue;
    const mp4Path = join(folder, sample.id + '.mp4'), bytes = await read(mp4Path);
    assert.equal(videoDigest(bytes), sample.mp4.sha256);
    windows.push({ intent, sample, bytes, receiptPath, mp4Path });
  }
  assert.equal(windows.length, 3);
  assert.equal(new Set(windows.map(w => w.sample.decoderSha256)).size, 1);
  return { rows, owner, reference, intents, jobs, source, windows, files,
    backend: 'http://127.0.0.1:58638', binary: { path: 'not-executable-in-read-only-test', sha256: windows[0].sample.decoderSha256 } };
}
