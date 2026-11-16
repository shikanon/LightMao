import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('native singleton arrays preserve worker permissions, version and final manifest checks', {
  skip: process.platform !== 'darwin', timeout: 45000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-singleton-worker-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  t.after(async () => { await executor.close(); await rm(dir, { recursive: true, force: true }); });
  const edit = createProjectTools(root, ['edit_file'], executor)[0];
  const before = '{"kind":"old","slot":"old-slot","untouched":true}\n', path = 'contract.json';
  const input = { path, expectedSha256: hash(before),
    edits: [{ oldText: '"kind":"old"', newText: '"kind":"new"' }] };
  await writeFile(join(root, path), before);
  for (const bad of [
    { ...input, expectedSha256: hash('different current version') },
    { path, edits: input.edits },
    { ...input, oldText: '"kind":"old"' },
    { ...input, edits: [] },
    { ...input, edits: [{ oldText: 'old', newText: 'new' }] },
  ]) {
    assert.equal((await edit.execute('rejected-singleton', bad)).details.failed, true);
    assert.equal(await readFile(join(root, path), 'utf8'), before);
  }
  await writeFile(join(root, '.env'), before);
  assert.equal((await edit.execute('protected-singleton', { ...input, path: '.env' })).details.failed, true);
  assert.equal(await readFile(join(root, '.env'), 'utf8'), before);
  await assert.rejects(executor.file(root, false, 'edit_file', input));
  assert.equal(await readFile(join(root, path), 'utf8'), before);
  await mkdir(join(root, 'handoffs/assets'), { recursive: true });
  const manifest = 'handoffs/assets/manifest.json';
  await writeFile(join(root, manifest), before);
  assert.equal((await edit.execute('malformed-singleton-manifest', { ...input, path: manifest,
    edits: [{ oldText: '"kind":"old"', newText: '"kind":' }],
  })).details.failed, true);
  assert.equal(await readFile(join(root, manifest), 'utf8'), before);
  const good = await edit.execute('native-singleton', input);
  assert.notEqual(good.details.failed, true, JSON.stringify(good.content));
  const current = before.replace('"kind":"old"', '"kind":"new"');
  assert.equal(await readFile(join(root, path), 'utf8'), current);
  assert.equal(good.content[0].type, 'text');
  if (good.content[0].type !== 'text') throw Error('Missing native singleton receipt');
  assert.deepEqual(JSON.parse(good.content[0].text), {
    path, bytes: Buffer.byteLength(current), previousSha256: hash(before), editCount: 1, sha256: hash(current),
  });
  assert.equal((await edit.execute('stale-singleton', input)).details.failed, true);
  assert.equal(await readFile(join(root, path), 'utf8'), current);
});

test('native edit_file batches use the same worker, SHA checks, manifest validation and path permissions', {
  skip: process.platform !== 'darwin', timeout: 45000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-batch-native-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  t.after(async () => {
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tools = createProjectTools(root, ['edit_file'], executor);
  const edit = tools.find((tool) => tool.name === 'edit_file')!;
  const before = '{"kind":"old","slot":"old-slot","untouched":true}\n';
  const path = 'contract.json';
  await writeFile(join(root, path), before);
  const input = {
    path, expectedSha256: hash(before),
    edits: [
      { oldText: '"kind":"old"', newText: '"kind":"new"' },
      { oldText: '"slot":"old-slot"', newText: '"slot":"new-slot"' },
    ],
  };
  const bad = await edit.execute('missing-anchor', {
    ...input, edits: [input.edits[0], { oldText: 'absent', newText: 'new' }],
  });
  assert.equal(bad.details.failed, true);
  assert.equal(await readFile(join(root, path), 'utf8'), before);
  const good = await edit.execute('atomic-batch', input);
  assert.notEqual(good.details.failed, true, JSON.stringify(good.content));
  assert.deepEqual(JSON.parse(await readFile(join(root, path), 'utf8')), {
    kind: 'new', slot: 'new-slot', untouched: true,
  });
  const message = good.content[0];
  assert.equal(message.type, 'text');
  if (message.type !== 'text') throw Error('Native edit receipt is not text');
  const result = JSON.parse(message.text) as { previousSha256: string; editCount: number };
  assert.equal(result.previousSha256, hash(before));
  assert.equal(result.editCount, 2);
  const stale = await edit.execute('stale-batch', input);
  assert.equal(stale.details.failed, true);
  await writeFile(join(root, '.env'), before);
  const forbidden = await edit.execute('protected-path', { ...input, path: '.env' });
  assert.equal(forbidden.details.failed, true);
  assert.equal(await readFile(join(root, '.env'), 'utf8'), before);
  const current = await readFile(join(root, path), 'utf8');
  await assert.rejects(executor.file(root, false, 'edit_file', {
    path, expectedSha256: hash(current),
    edits: [
      { oldText: '"kind":"new"', newText: '"kind":"old"' },
      { oldText: '"slot":"new-slot"', newText: '"slot":"old-slot"' },
    ],
  }));
  assert.equal(await readFile(join(root, path), 'utf8'), current);
  await mkdir(join(root, 'handoffs/assets'), { recursive: true });
  const manifestPath = 'handoffs/assets/manifest.json';
  await writeFile(join(root, manifestPath), before);
  const malformed = await edit.execute('bad-final-manifest', {
    ...input, path: manifestPath,
    edits: [input.edits[0], { oldText: '"slot":"old-slot"', newText: '"slot":' }],
  });
  assert.equal(malformed.details.failed, true);
  assert.equal(await readFile(join(root, manifestPath), 'utf8'), before);
});
