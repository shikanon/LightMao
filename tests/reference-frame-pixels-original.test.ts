import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { ConversationAttachmentService } from '../apps/agent/conversation-attachments.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { readArchivedDirectImage } from '../apps/agent/direct-image-read.ts';

const original = '/tmp/lightmao-reference-task83-full-game-20261113';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
test('Task83 immutable original overview and all saved windows deliver their exact local pixel sources', {
  timeout: 120000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-reference-pixels-original-'));
  const files = new Map<string, { sha256: string; bytes: number }>();
  const read = async (path: string) => { const b = await readFile(path); files.set(path, { sha256: sha(b), bytes: b.length }); return b; };
  const db = join(original, 'agent/local.sqlite'); await read(db);
  assert.equal((await readFile(db + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'k=("reference-media","reference-window-observation-intent")',
    'print(json.dumps([{"kind":k,"id":i,"owner":o,"value":json.loads(d)} for k,i,o,d in c.execute("select kind,id,owner,data from records where kind in ("+",".join("?" for _ in k)+") order by rowid",k)],ensure_ascii=False))',
  ].join('\n'), db], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr);
  const rows: any[] = JSON.parse(response.stdout), record = rows.find(r => r.kind === 'reference-media');
  const reference = record.value, owner = record.owner, apiUrl = 'http://127.0.0.1:58638';
  const store = {
    get: (kind: string, id: string, actor: string) => rows.find(r => r.kind === kind && r.id === id && r.owner === actor)?.value,
  };
  const service = Object.assign(Object.create(ReferenceMediaService.prototype), {
    store, dataDir: join(original, 'agent'), apiUrl, closing: false,
    projects: { requireAccess: async (project: string, actor: string) => {
      assert.equal(project, reference.projectId); assert.equal(actor, owner);
    } },
    cloud: () => assert.fail('No historical backend request'), executor: { execute: () => assert.fail('No original decode') },
  }) as ReferenceMediaService;
  const temporary = new Store(join(root, 'sample-cache.sqlite')), executor = new IsolatedExecutor(join(root, 'runtime'));
  assert((await executor.ready()).available);
  const sampler = new ConversationAttachmentService({ store: temporary, executor, dataDir: join(root, 'image-samples'),
    apiUrl: 'http://127.0.0.1:1' });
  const scope = { ownerId: owner, projectId: reference.projectId, sessionId: randomUUID(), runId: randomUUID(), token: 'no-http' };
  const tool = createPerceptionTools({ references: service, playtests: {} as any, owner, project: reference.projectId,
    session: scope.sessionId, run: scope.runId, token: scope.token, allowed: ['inspect_reference_frame'],
    runs: new Set(), referenceIds: new Set([reference.id]), canReadPixels: () => true,
    samplePixels: (b, signal) => sampler.samplePixels(scope, b, signal) })[0];
  const folder = join(original, 'agent/reference-media', sha(owner), reference.id);
  const source = await read(join(folder, 'original'));
  assert.equal(sha(source), reference.sha256); assert.equal(source.length, reference.bytes);
  const windows = rows.filter(r => r.kind === 'reference-window-observation-intent' && r.owner === owner &&
    r.value.purpose === 'vision' && r.value.referenceId === reference.id);
  assert.equal(windows.length, 4);
  const selectors: any[] = reference.frames.map((f: any) => ({ referenceId: reference.id, frameId: f.id }));
  for (const r of windows) {
    await read(join(folder, 'motion-windows', r.id, 'video-sample.json'));
    selectors.push(...r.value.sample.frames.map((_f: any, i: number) => ({
      referenceId: reference.id, windowIntentId: r.id, frameId: 'frame-' + i,
    })));
  }
  const reads: any[] = [];
  try {
    for (const selector of selectors) {
      const path = join(folder, ...(selector.windowIntentId ? ['motion-windows', selector.windowIntentId] : []),
        selector.frameId + '.jpg');
      const pixels = await read(path);
      const r = await tool.execute(randomUUID(), selector), authenticated = readArchivedDirectImage(tool.name, selector, r);
      assert(authenticated, JSON.stringify(r.content)); const receipt = authenticated.receipt;
      assert.equal(receipt.source.kind, 'reference-frame'); assert.equal(receipt.source.pixelsSha256, sha(pixels));
      assert.equal(receipt.source.pixelsBytes, pixels.length);
      assert.equal(receipt.source.sourceSha256, sha(source)); assert.equal(receipt.sample.sourceSha256, sha(pixels));
      const jpeg = Buffer.from(authenticated.image.data, 'base64');
      assert.equal(sha(jpeg), receipt.sample.sampleSha256); assert(jpeg.length <= 48000);
      const normalizedFile = join(root, 'normalized-' + reads.length + '.jpg');
      await writeFile(normalizedFile, jpeg, { flag: 'wx', mode: 0o600 });
      reads.push({ selector, receipt, normalizedFile, normalizedSha256: sha(jpeg) });
    }
    assert.equal(reads.filter(r => r.selector.windowIntentId).length, 20);
    for (const [path, fingerprint] of files) assert.equal(sha(await readFile(path)), fingerprint.sha256);
    assert.equal((await readFile(db + '-wal').catch(() => Buffer.alloc(0))).length, 0);
    const evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'immutable-original-reference-frame-pixels-v1', original, owner, referenceId: reference.id,
      windows: windows.length, reads, files: Array.from(files, ([path, f]) => ({ path, ...f })),
      historicalBackendIdentity: apiUrl, backendHttpCalled: false,
      localImageNormalizerUsed: true, originalVideoDecoderUsed: false,
      realProviderCalls: 0, evaluatedCaseWrites: 0, liveModelUnderstandingVerified: false,
      grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, savedWindowFrames: 20, overviewFrames: reference.frames.length }));
  } finally { await sampler.close(); await executor.close(); temporary.close(); }
});
