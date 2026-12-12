// Read the exact production function against a private copy of a closed native
// capture. The capture is never rewritten; this is not a new model/SDK request.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, readFile, writeFile, unlink, realpath } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../packages/shared/store.ts';

const [runtime, capturePath, probe = 'baseline'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime) && capturePath);
assert(['baseline', 'transitive-consumption'].includes(probe));
const workspace = resolve(import.meta.dirname, '..');
const root = await realpath(await newVerificationRun('consumed-dependencies'));
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const originalBytes = await readFile(capturePath), e = JSON.parse(originalBytes.toString());
assert.equal(e.runtime, runtime);
assert.equal(e.scenario, probe === 'baseline' ? 'baseline-rehashed' : 'transitive-valid');
assert.equal(e.passed, true);
const originalDb = join(e.root, 'agent/local.sqlite');
assert.equal((await readFile(originalDb + '-wal').catch(() => Buffer.alloc(0))).length, 0);
const originalDbSha256 = sha(await readFile(originalDb));
const monitored = ['apps/agent/subagent-dependency-delivery.ts', 'apps/agent/subagent-recovery.ts',
  'packages/shared/store.ts', 'dist/agent/server.js', 'scripts/verify-consumed-dependencies-boundary.mts'];
const identities = async () => Promise.all(monitored.map(async path => ({ path,
  sha256: sha(await readFile(join(workspace, path))) })));
const sourceAtStart = await identities();
let facadePath: string | undefined, facadeReceipt: any, store: Store | undefined,
  originalBase: any, changedBase: any, task: any, receipt: any, beforeRows: any, afterRows: any,
  refusal: any, failure: string | undefined, originalMiddle: any, changedMiddle: any;
try {
  let reader: any;
  if (runtime === 'source') {
    reader = (await import('../apps/agent/subagent-dependency-delivery.ts')).readConsumedDependencies;
  } else {
    const original = await readFile(join(workspace, 'dist/agent/server.js')),
      appendedExports = '\nexport { readConsumedDependencies };\n',
      bytes = Buffer.concat([original, Buffer.from(appendedExports)]);
    facadePath = join(workspace, 'dist/agent/consumed-boundary-' + randomUUID() + '.mjs');
    await writeFile(facadePath, bytes, { flag: 'wx', mode: 0o600 });
    const retained = join(root, 'server-export-adapter.mjs');
    await writeFile(retained, bytes, { flag: 'wx', mode: 0o600 });
    facadeReceipt = { originalSha256: sha(original), originalBytes: original.length,
      appendedExports, copiedSha256: sha(bytes), copy: retained };
    reader = (await import(pathToFileURL(facadePath).href)).readConsumedDependencies;
  }
  await copyFile(originalDb, join(root, 'copy.sqlite'));
  store = new Store(join(root, 'copy.sqlite'));
  originalBase = probe === 'baseline'
    ? e.faults.find((f: any) => f.kind === 'rehashed-complete-baseline').original : undefined;
  task = store.list<any>('subagent-task', e.owner).find(t => t.id !== e.upstream.id &&
    (probe === 'baseline' || t.id !== e.middle.id));
  assert(task && task.consumedDependencies && task.sourceSubmission);
  // Explicit fixture restoration in the COPY, from the native original kept
  // before the injection. All original sealed delivery/Task identities remain.
  if (originalBase) store.put('subagent-base', e.owner, originalBase);
  receipt = reader(store, e.owner, task);
  assert.equal(receipt.baselineSha256, task.baseSha256);
  beforeRows = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  if (probe === 'baseline') {
    changedBase = structuredClone(originalBase);
    changedBase.snapshot.files.push({ path: 'unrecorded-extra.js', sha256: sha('fake'), bytes: 4 });
    changedBase.snapshot.files.sort((a: any, b: any) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    changedBase.snapshot.totalBytes += 4;
    changedBase.snapshot.sha256 = hash(changedBase.snapshot.files);
    store.put('subagent-base', e.owner, changedBase);
  } else {
    originalMiddle = store.get<any>('subagent-task', e.middle.id, e.owner);
    assert.deepEqual(originalMiddle, e.middle); assert(originalMiddle.consumedDependencies);
    changedMiddle = { ...originalMiddle, consumedDependencies: undefined };
    store.put('subagent-task', e.owner, changedMiddle);
  }
  try { reader(store, e.owner, task); assert.fail('Consumption reader accepted a changed complete baseline'); }
  catch (error: any) {
    refusal = { code: error.code, statusCode: error.statusCode, message: error.message };
    assert.equal(refusal.code, 'SUBAGENT_DEPENDENCY_INVALID'); assert.equal(refusal.statusCode, 409);
    assert.match(refusal.message, probe === 'baseline' ? /完整基线SHA/ : /缺少实际私有快照消费回执/);
    if (probe !== 'baseline') assert(refusal.message.includes(originalMiddle.id));
  }
  afterRows = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  const changed = (r: any) => probe === 'baseline'
    ? r.kind === 'subagent-base' && r.id === task.id : r.kind === 'subagent-task' && r.id === originalMiddle.id;
  assert.deepEqual(afterRows.filter((r: any) => !changed(r)), beforeRows.filter((r: any) => !changed(r)));
  assert.deepEqual(store.get('subagent-task', task.id, e.owner), task);
} catch (error: any) { failure = error.stack || error.message; }
finally {
  store?.close(); if (facadePath) await unlink(facadePath);
  const sourceAtEnd = await identities();
  assert.deepEqual(sourceAtEnd, sourceAtStart);
  assert.equal(sha(await readFile(originalDb)), originalDbSha256);
  assert.equal(sha(await readFile(capturePath)), sha(originalBytes));
  const artifact = { protocol: 'consumed-dependencies-boundary-v1', runtime, root, capturePath, probe,
    captureSha256: sha(originalBytes), originalDb, originalDbSha256, originalUnchanged: true,
    originalBase, changedBase, originalMiddle, changedMiddle, task, receipt, beforeRows, afterRows, refusal,
    sourceAtStart, sourceAtEnd, facadeReceipt, failure, passed: !failure,
    directProductionReader: true, nativeSdkRequestsInThisProbe: 0,
    realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false };
  const path = join(root, 'evidence.private.json'), bytes = JSON.stringify(artifact, null, 2) + '\n';
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ path, runtime, passed: !failure, sha256: sha(bytes), failure }));
}
if (failure) process.exitCode = 1;
