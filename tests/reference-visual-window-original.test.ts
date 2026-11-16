import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { selectReferenceVisualWindowFrames } from '../apps/agent/reference-visual-window.ts';
import { referenceFrameFromEvidence, matchesReferenceWindowReceipt } from '../apps/agent/reference-window-contract.ts';

const original = '/tmp/lightmao-reference-task83-full-game-20261113';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
test('Task83 ultimate observations, exports and comparison selectors bind the same original event pixels read-only', async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-reference-visual-window-original-'));
  const files = new Map<string, string>();
  const read = async (path: string) => {
    const bytes = await readFile(path); files.set(path, sha(bytes)); return bytes;
  };
  const databases = [join(original, 'agent/local.sqlite'), join(original, 'api/server.sqlite')];
  for (const path of databases) {
    await read(path);
    assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  }
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'out=[]',
    'for path in sys.argv[1:]:',
    ' c=sqlite3.connect(pathlib.Path(path).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    ' kinds=("reference-media","reference-window-observation-intent","reference-frame-export-intent","perception-job","asset")',
    ' out.extend([{"kind":k,"id":i,"owner":o,"value":json.loads(d)} for k,i,o,d in c.execute("select kind,id,owner,data from records where kind in ("+",".join("?" for _ in kinds)+")",kinds)])',
    'print(json.dumps(out,ensure_ascii=False))',
  ].join('\n'), ...databases], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr);
  const rows: any[] = JSON.parse(response.stdout);
  const reference = rows.find(r => r.kind === 'reference-media').value;
  const owner = rows.find(r => r.kind === 'reference-media').owner;
  const store: any = { get: (kind: string, id: string, actor: string) =>
    rows.find(r => r.kind === kind && r.id === id && r.owner === actor)?.value };
  const cases: any[] = [];
  for (const [jobId, seconds] of [
    ['902f0938-9389-46c9-9727-4618fea6c65d', 12.166667],
    ['94c93219-9982-4ca4-950a-3f7e42ed8390', 14.666667],
  ] as const) {
    const job = store.get('perception-job', jobId, owner);
    const intent = rows.find(r => r.kind === 'reference-window-observation-intent' && r.value.jobId === jobId)!.value;
    assert.equal(job.status, 'completed'); assert(matchesReferenceWindowReceipt(job, intent));
    const selector = referenceFrameFromEvidence(store, owner, reference, job, 'reference-motion-1');
    assert.deepEqual(selector, { frameId: 'frame-1', windowIntentId: intent.id });
    const selected = selectReferenceVisualWindowFrames(store, owner, reference, intent.id, [selector!.frameId]);
    const exported = rows.find(r => r.kind === 'reference-frame-export-intent' &&
      r.value.manifest?.window?.intentId === intent.id && r.value.manifest.frameId === 'frame-1')!.value;
    assert.equal(exported.status, 'completed');
    assert.equal(exported.manifest.frameSha256, selected.frames[0].sha256);
    assert.equal(exported.manifest.seconds, seconds); assert.equal(selected.frames[0].seconds, seconds);
    assert.equal(exported.manifest.window.sampleSha256, selected.binding.sampleSha256);
    assert.notEqual(reference.frames.find((f: any) => f.id === 'frame-1').sha256, selected.frames[0].sha256);
    const path = join(original, 'agent/reference-media', sha(owner), reference.id, 'motion-windows', intent.id, 'frame-1.jpg');
    const bytes = await read(path); assert.equal(sha(bytes), selected.frames[0].sha256);
    assert.equal(bytes.length, selected.frames[0].bytes);
    const asset = store.get('asset', exported.id, owner);
    assert.equal(asset.object.driver, 'local');
    assert.equal(asset.object.key, owner + '/' + exported.id);
    const exportedPixels = join(original, 'api/objects', owner, exported.id);
    const png = await read(exportedPixels);
    assert.equal(sha(png), asset.sha256); assert.equal(png.length, asset.size);
    assert.equal(asset.sha256, exported.manifest.outputSha256);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), exported.manifest.width);
    assert.equal(png.readUInt32BE(20), exported.manifest.height);
    const observation = job.result.observations.find((o: any) => o.evidenceId === 'reference-motion-1');
    cases.push({ jobId, observation, selector, binding: selected.binding, exportIntentId: exported.id, pixels: path, exportedPixels });
  }
  assert.notEqual(cases[0].binding.sampleSha256, cases[1].binding.sampleSha256);
  const source = await read(join(original, 'agent/reference-media', sha(owner), reference.id, 'original'));
  assert.equal(sha(source), reference.sha256); assert.equal(source.length, reference.bytes);
  for (const [path, hash] of files) assert.equal(sha(await readFile(path)), hash);
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({
    protocol: 'read-only-original-reference-visual-window-v1', original, owner, referenceId: reference.id,
    cases, files: Array.from(files, ([path, sha256]) => ({ path, sha256 })),
    realProviderCalls: 0, evaluatedCaseWrites: 0, proposedSelectionOnly: true,
    grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, frames: cases.map(c => c.binding.frames[0]) }));
});
