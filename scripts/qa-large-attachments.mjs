// Exercise the real multipart parser and local store above both historical thresholds.
// Run manually with node --import tsx scripts/qa-large-attachments.mjs.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { Store } from '../packages/shared/store.ts';
import {
  LocalAttachments,
  registerLocalAttachmentRoutes,
} from '../apps/agent/local-attachments.ts';

const root = await mkdtemp(join(tmpdir(), 'lm-large-attachments-'));
const app = Fastify();
const store = new Store(join(root, 'local.sqlite'));
const local = new LocalAttachments({ dataDir: root, store, apiUrl: '' });
const paths = new Set();
async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
try {
  await app.register(multipart, {
    limits: { files: 1, fields: 0, parts: 1, fileSize: 256 * 1024 * 1024 },
  });
  const scope = { ownerId: randomUUID(), projectId: randomUUID() };
  registerLocalAttachmentRoutes(app, local, async () => scope);
  const endpoint = await app.listen({ port: 0, host: '127.0.0.1' });
  const url = endpoint + '/local/projects/' + scope.projectId + '/attachments';
  const id = randomUUID();
  const source = join(root, 'sample.mp4');
  const size = 257 * 1024 * 1024;
  await writeFile(source, 'large video fixture');
  await truncate(source, size);
  const body = new FormData();
  body.append('file', await openAsBlob(source, { type: 'video/mp4' }), 'sample.mp4');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'x-lightmao-upload-intent': id },
    body,
  });
  const result = await response.text();
  assert.equal(response.status, 200, result);
  const asset = JSON.parse(result);
  assert.equal(asset.id, id);
  assert.equal(asset.size, size);
  assert.equal(asset.sha256, await hash(source));
  assert.deepEqual((await (await fetch(url + '/' + id)).json()).asset, asset);
  console.log('PASS 257 MiB streamed multipart upload + metadata + SHA-256', asset.sha256);
  const copy = await local.workingCopy(scope, id, paths);
  assert.equal(await hash(copy), asset.sha256);
  await local.release(paths);
  assert.equal(paths.size, 0);
  await local.discard(scope, id);
  assert.equal(local.asset(scope, id), undefined);
  console.log('PASS working copy + SHA-256 + cleanup');
} finally {
  await app.close();
  store.close();
  await rm(root, { recursive: true, force: true });
}
