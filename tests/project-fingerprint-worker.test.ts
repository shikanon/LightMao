import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

test('fresh sandbox fingerprint matches the general worker, detects byte drift and preserves snapshot refusals', {
  skip: process.platform !== 'darwin', timeout: 30000,
}, async t => {
  const root = await realpath(await mkdtemp('/tmp/lm-project-fingerprint-'));
  const project = join(root, 'project');
  await mkdir(project);
  await mkdir(join(project, 'gameplay'));
  await mkdir(join(project, 'lightmao_artifacts'));
  await writeFile(join(project, 'index.html'), '<canvas></canvas>\n');
  const sourcePath = join(project, 'gameplay/rules.js');
  await writeFile(sourcePath, 'export const version=1;\n');
  const stamp = new Date('2026-01-01T00:00:00Z');
  await utimes(sourcePath, stamp, stamp);
  await writeFile(join(project, '.env'), 'excluded-fixture-canary');
  await writeFile(join(project, 'lightmao_artifacts/report.json'), '{"excluded":true}');
  const executor = new IsolatedExecutor(join(root, 'runtime'));
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  assert((await executor.ready()).available, executor.status.error);
  const original = await readFile(resolve('dist/runtime/file-worker.cjs'));
  const lean = await readFile(resolve('dist/runtime/project-fingerprint-worker.cjs'));
  const bundled = await build({ entryPoints: [resolve('apps/agent/project-fingerprint-worker.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'node24', write: false });
  assert(lean.equals(Buffer.from(bundled.outputFiles[0].contents)), 'Published worker matches current source');
  type Response = { ok: boolean; value?: EngineSnapshot; error?: string; code?: string; statusCode?: number };
  const execute = (source: Buffer, operation = 'fingerprint_project') =>
    executor.runJSON<Response>(executor.executable, [], { root: project, writable: false, sensitive: false },
      { root: project, operation, args: {} }, undefined, { source, extension: 'cjs' });
  const before = await execute(original);
  assert(before.ok);
  assert.deepEqual(await execute(lean), before);
  assert.deepEqual(await executor.file(project, false, 'fingerprint_project', {}), before.value);
  assert.equal(before.value!.files.length, 2);
  assert.equal(before.value!.excludedCount, 2);
  assert(!JSON.stringify(before.value).includes('excluded-fixture-canary'));
  const notes = join(project, '.lightmao');
  await mkdir(join(notes, 'skills'), { recursive: true });
  await writeFile(join(notes, 'MEMORY.md'), 'Agent notes');
  await writeFile(join(notes, 'DESIGN.md'), 'Project decisions');
  await writeFile(join(notes, 'skills', 'SKILL.md'), 'Private project skill');
  for (const worker of [lean, original]) {
    const result = await execute(worker);
    assert.equal(result.value?.sha256, before.value!.sha256);
    assert.deepEqual(result.value?.files, before.value!.files);
  }
  await writeFile(sourcePath, 'export const version=2;\n');
  await utimes(sourcePath, stamp, stamp);
  const changed = await execute(lean);
  assert(changed.ok);
  assert.notEqual(changed.value!.sha256, before.value!.sha256);
  assert.deepEqual(changed, await execute(original));
  assert.deepEqual(await executor.file(project, false, 'fingerprint_project', {}), changed.value);
  assert.deepEqual(executor.fileSourceBoundary(project), { generation: 0, inFlight: 0 });
  assert.deepEqual(await execute(lean, 'write_file'), { ok: false, error: '未知文件工具' });
  const refused = async (name: string, create: (path: string) => Promise<unknown>) => {
    const path = join(project, name);
    await create(path);
    try {
      const response = await execute(original);
      assert.equal(response.ok, false);
      assert.equal(response.code, 'ENGINE_SNAPSHOT_REJECTED');
      assert.deepEqual(await execute(lean), response);
      await assert.rejects(executor.file(project, false, 'fingerprint_project', {}),
        { code: response.code, message: response.error, statusCode: response.statusCode });
    } finally { await rm(path, { recursive: true, force: true }); }
  };
  await refused('linked.js', path => symlink(sourcePath, path));
  await refused('hardlinked.js', path => link(sourcePath, path));
  await refused('oversized.bin', async path => { await writeFile(path, ''); await truncate(path, 64 * 1024 * 1024 + 1); });
  await refused('deep', path => mkdir(join(path, ...Array.from({ length: 17 }, () => 'nested')), { recursive: true }));
  assert.deepEqual(await execute(lean), changed);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(executor.file(project, false, 'fingerprint_project', {}, controller.signal),
    { name: 'AbortError' });
});
