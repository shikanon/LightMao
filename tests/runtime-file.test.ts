import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { publishRuntimeFile } from '../apps/agent/runtime-file.ts';

const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
async function fixture(fn: (folder: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-runtime-publication-'));
  try {
    await fn(join(root, 'new-cache'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('simultaneous cold publishers expose only the full verified runtime and leave one cache file', () =>
  fixture(async (folder) => {
    const source = Buffer.from('const fixture = "工具运行内容";\n'.repeat(100000));
    const results = await Promise.all(
      Array.from({ length: 20 }, () => publishRuntimeFile(folder, source)),
    );
    assert(results.every((path) => path === results[0]));
    assert.deepEqual(await readFile(results[0]), source);
    assert.deepEqual(await readdir(folder), [`${digest(source)}.cjs`]);
    assert.equal((await stat(results[0])).mode & 0o777, 0o600);
    assert.equal((await stat(results[0])).nlink, 1);
  }));

test('an already valid cache entry is reused without writes or permission changes', () =>
  fixture(async (folder) => {
    const source = Buffer.from('module.exports = true;\n');
    const first = await publishRuntimeFile(folder, source);
    const before = await stat(first);
    assert.equal(await publishRuntimeFile(folder, source), first);
    const after = await stat(first);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(await readdir(folder), [`${digest(source)}.cjs`]);
  }));

test('a corrupt existing entry is rejected and preserved instead of overwritten or executed', () =>
  fixture(async (folder) => {
    await mkdir(folder);
    const source = Buffer.from('expected runtime\n');
    const path = join(folder, `${digest(source)}.cjs`);
    await writeFile(path, 'untrusted or interrupted bytes');
    await assert.rejects(publishRuntimeFile(folder, source), {
      code: 'SANDBOX_UNAVAILABLE',
      statusCode: 503,
    });
    assert.equal(await readFile(path, 'utf8'), 'untrusted or interrupted bytes');
    assert.deepEqual(await readdir(folder), [`${digest(source)}.cjs`]);
  }));
