import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { Store } from '../packages/shared/store.ts';

const { values } = parseArgs({ options: { original: { type: 'string' }, output: { type: 'string' } } });
assert(values.original && values.output);
const root = resolve(values.original), sha = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
const receipt = JSON.parse(await readFile(join(root, 'receipt.json'), 'utf8'));
const owner = receipt.owner, referenceId = receipt.reference.id, project = receipt.project.id;
const paths = [join(root, 'agent/local.sqlite'), join(root, 'api/server.sqlite'),
  join(root, 'agent/reference-media', sha(owner), referenceId, 'original')];
for (const path of paths.slice(0, 2)) assert.equal((await readFile(path + '-wal').catch(() => Buffer.alloc(0))).length, 0);
const db = new DatabaseSync('file:' + paths[0] + '?mode=ro&immutable=1', { readOnly: true });
const api = new DatabaseSync('file:' + paths[1] + '?mode=ro&immutable=1', { readOnly: true });
const get = (database: DatabaseSync, kind: string, id: string, account?: string) => {
  const row = database.prepare(`SELECT data FROM records WHERE kind=? AND id=?${account ? ' AND owner=?' : ''}`)
    .get(...[kind, id, ...(account ? [account] : [])]) as { data: string } | undefined;
  return row && JSON.parse(row.data);
};
const store = {
  get: (kind: string, id: string, account?: string) => get(db, kind, id, account),
  list: (kind: string, account?: string) => (db.prepare(
    `SELECT data FROM records WHERE kind=?${account ? ' AND owner=?' : ''} ORDER BY rowid`)
    .all(...[kind, ...(account ? [account] : [])]) as { data: string }[]).map(r => JSON.parse(r.data)),
  put: () => assert.fail('Immutable original still reads cannot write'),
} as unknown as Store;
const intents = store.list<any>('reference-window-observation-intent', owner).filter(i => i.purpose === 'vision');
for (const i of intents) {
  paths.push(join(root, 'agent/reference-media', sha(owner), referenceId, 'motion-windows', i.id, 'video-sample.json'));
  for (let n = 0; n < i.sample.frames.length; n++)
    paths.push(join(root, 'agent/reference-media', sha(owner), referenceId, 'motion-windows', i.id, 'frame-' + n + '.jpg'));
}
const snapshot = () => Promise.all(paths.map(async path => {
  const s = await lstat(path); assert(s.isFile() && !s.isSymbolicLink());
  const b = await readFile(path); return { path, bytes: b.length, sha256: sha(b) };
}));
const files = await snapshot(), gets: any[] = [], visible: any[] = [];
const service = new ReferenceMediaService(store, join(root, 'agent'), {
  requireAccess: async (p: string, o: string) => { assert.equal(p, project); assert.equal(o, owner); },
} as any, { spawn: () => assert.fail('Original still reads cannot decode') } as any, receipt.backendUrl, {} as any);
try {
  await (service as any).readiness; (service as any).binary = undefined;
  // Authenticate against the original backend identity; historical receipts are
  // supplied by immutable SQLite only. This is explicitly not live HTTP.
  (service as any).cloud = async (url: string, _token: string, body?: unknown) => {
    assert.equal(body, undefined); assert(/^\/api\/perception\/[a-f0-9-]{36}$/u.test(url));
    const job = get(api, 'perception-job', url.slice('/api/perception/'.length), owner); assert(job);
    gets.push({ url, jobSha256: sha(JSON.stringify(job)) }); return job;
  };
  const tool = createPerceptionTools({ references: service, playtests: {} as any, owner, project,
    session: 'fresh-read-only-session', run: 'fresh-read-only-run', token: 'immutable-receipt-no-live-token',
    allowed: ['list_references'], runs: new Set(), referenceIds: new Set([referenceId]) })
    .find(t => t.name === 'list_references')!;
  const read = async (parameters: any) => {
    const r = await tool.execute('read-original', parameters);
    assert.notEqual(r.details?.failed, true, JSON.stringify(r));
    const raw = JSON.parse((r.content[0] as { text: string }).text);
    const compact = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(raw), false, 1580));
    assert((compact.frames ?? compact.rows).length > 0); assert(JSON.stringify(compact).length <= 1580);
    visible.push({ parameters, raw, compact }); return compact;
  };
  let offset: number | null = 0, inventorySha256: string | undefined;
  const frames: any[] = [];
  while (offset !== null) {
    const p = await read({ view: 'still_frames', referenceId, offset, ...(inventorySha256 ? { inventorySha256 } : {}) });
    frames.push(...p.frames); inventorySha256 = p.inventorySha256; offset = p.nextOffset;
  }
  assert.equal(gets.length, 0); assert.equal(frames.length, 20);
  const windows = [...new Map(frames.map(f => [f.observationRead.parameters.stillObservation.jobId, f.observationRead])).values()];
  assert.equal(windows.length, 4);
  for (const window of windows) {
    offset = 0; inventorySha256 = undefined;
    while (offset !== null) {
      const p = await read({ ...window.parameters, offset, ...(inventorySha256 ? { inventorySha256 } : {}) });
      assert.equal(p.acceptance, false); inventorySha256 = p.inventorySha256; offset = p.nextOffset;
    }
  }
  const rows = visible.filter(v => v.compact.rows).flatMap(v => v.compact.rows);
  assert.equal(rows.filter(r => r.kind === 'observation').length, 28);
  assert.equal(rows.filter(r => r.kind === 'unknown').length, 22);
  assert(rows.filter(r => r.kind === 'observation').every(r => r.frame?.frameSelection));
  assert.deepEqual(await snapshot(), files);
  await writeFile(values.output, JSON.stringify({
    protocol: 'read-only-original-still-observation-v1', original: root, owner, referenceId,
    windows, frames, visible, gets, files, historicalReceiptTransport: 'immutable-sqlite-adapter-no-live-http',
    actualProviderResponsesAuthored: false, decoderMode: 'missing',
    realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ output: resolve(values.output), windows: 4, frames: 20, observations: 28, unknowns: 22,
    pages: visible.length, gets: gets.length, originalBytesPreserved: true,
    historicalReceiptTransport: 'immutable-sqlite-adapter-no-live-http' }));
} finally { await service.close(); db.close(); api.close(); }
