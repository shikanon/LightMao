import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const original = '/tmp/lightmao-reference-task83-full-game-20261113';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
test('Task83 all saved still windows are rediscovered in a new read scope without original writes', async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-still-frame-original-'));
  const files = new Map<string, string>();
  const read = async (path: string) => { const b = await readFile(path); files.set(path, sha(b)); return b; };
  const db = join(original, 'agent/local.sqlite'); await read(db);
  assert.equal((await readFile(db + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("reference-media","reference-window-observation-intent","video-observation-intent")',
    'print(json.dumps([{"kind":k,"id":i,"owner":o,"value":json.loads(d)} for k,i,o,d in c.execute("select kind,id,owner,data from records where kind in ("+",".join("?" for _ in k)+") order by rowid",k)],ensure_ascii=False))',
  ].join('\n'), db], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr); const rows: any[] = JSON.parse(response.stdout);
  const referenceRow = rows.find(r => r.kind === 'reference-media');
  const reference = referenceRow.value, owner = referenceRow.owner;
  assert.equal(reference.analyses?.length || 0, 0);
  const windows = rows.filter(r => r.kind === 'reference-window-observation-intent' && r.owner === owner &&
    r.value.referenceId === reference.id && r.value.purpose === 'vision');
  assert.equal(windows.length, 4);
  const store = {
    get: (kind: string, id: string, actor: string) => rows.find(r => r.kind === kind && r.id === id && r.owner === actor)?.value,
    list: (kind: string, actor: string) => rows.filter(r => r.kind === kind && r.owner === actor).map(r => r.value),
  };
  const service = Object.assign(Object.create(ReferenceMediaService.prototype), {
    store, dataDir: join(original, 'agent'), closing: false,
    projects: { requireAccess: async (project: string, actor: string) => {
      assert.equal(project, reference.projectId); assert.equal(actor, owner);
    } },
    cloud: () => assert.fail('Original read must not fetch or submit'), executor: { execute: () => assert.fail('No decode') },
  }) as ReferenceMediaService;
  const tools = createPerceptionTools({ references: service, playtests: {} as any, owner,
    project: reference.projectId, session: 'new-read-only-scope', run: 'new-read-only-run', token: 'unused',
    allowed: ['list_references'], runs: new Set(), referenceIds: new Set([reference.id]) });
  const folder = join(original, 'agent/reference-media', sha(owner), reference.id);
  const source = await read(join(folder, 'original'));
  assert.equal(sha(source), reference.sha256); assert.equal(source.length, reference.bytes);
  for (const { value } of windows) for (let i = 0; i < value.sample.frames.length; i++) {
    const b = await read(join(folder, 'motion-windows', value.id, 'frame-' + i + '.jpg'));
    assert.equal(sha(b), value.sample.frames[i].sha256); assert.equal(b.length, value.sample.frames[i].bytes);
  }
  const visible: any[] = [], frames: any[] = []; let offset: number | null = 0, identity = '';
  do {
    const args = { view: 'still_frames', referenceId: reference.id, offset, limit: 16,
      ...(offset ? { inventorySha256: identity } : {}) };
    const result = await tools[0].execute('read-' + offset, args);
    const raw = result.content.filter(c => c.type === 'text').map(c => c.text).join('');
    const p = JSON.parse(raw); assert.equal(p.error, undefined, p.error);
    const compact = JSON.parse(summarizeToolOutput('list_references', raw, false, 1800));
    assert(compact.frames.length > 0); assert.equal(compact.offset, offset);
    identity ||= compact.inventorySha256; assert.equal(compact.inventorySha256, identity);
    visible.push({ args, page: p, compact }); frames.push(...compact.frames); offset = compact.nextOffset;
  } while (offset !== null);
  assert.equal(frames.length, windows.reduce((n, r) => n + r.value.sample.frames.length, 0));
  assert.equal(new Set(frames.map(f => f.frameSelection.windowIntentId)).size, 4);
  for (const frame of frames) {
    const intent = windows.find(w => w.id === frame.frameSelection.windowIntentId)!.value;
    const actual = intent.sample.frames[Number(frame.frameSelection.frameId.slice(6))];
    assert.equal(frame.sha256, actual.sha256); assert.equal(frame.seconds, actual.seconds);
    assert.equal(frame.requestedSeconds, actual.requestedSeconds);
    assert.equal(frame.sampleSha256, sha(JSON.stringify(intent.sample)));
    assert.equal(frame.observationRead.parameters.stillObservation.jobId, intent.jobId);
  }
  const events = frames.filter(f => f.frameSelection.frameId === 'frame-1' &&
    ['902f0938-9389-46c9-9727-4618fea6c65d', '94c93219-9982-4ca4-950a-3f7e42ed8390']
      .includes(f.observationRead.parameters.stillObservation.jobId));
  assert.deepEqual(events.map(e => e.seconds), [12.166667, 14.666667]);
  for (const [path, hash] of files) assert.equal(sha(await readFile(path)), hash);
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({
    protocol: 'read-only-original-still-discovery-v1', original, owner, referenceId: reference.id,
    frames, visible, files: Array.from(files, ([path, sha256]) => ({ path, sha256 })),
    realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, windows: windows.length, frames: frames.length, pages: visible.length }));
});
