import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listFiles, createProjectTools } from '../apps/agent/sandbox.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { PROJECT_DIRECTORY_MISSING } from '../apps/agent/missing-directory-observation.ts';

test('only a missing permitted child directory gets a bounded negative identity', async t => {
  const dir = await mkdtemp('/tmp/lm-directory-boundaries-'), root = join(dir, 'project');
  await mkdir(root);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(listFiles(root, './gameplay//units'), {
    code: PROJECT_DIRECTORY_MISSING,
    directoryObservation: { protocol: 'project-directory-observation-v1', path: 'gameplay/units', status: 'missing' },
  });
  await mkdir(join(root, 'empty'));
  assert.deepEqual(await listFiles(root, 'empty'), [], 'a successful empty directory stays an array');
  await writeFile(join(root, 'file'), 'ordinary file');
  for (const path of ['file', 'file/child']) await assert.rejects(listFiles(root, path), { code: 'ENOTDIR' });
  for (const path of ['missing/.hidden', 'missing/password.md', 'missing/node_modules',
    '../outside', '/outside', 'missing\\child']) await assert.rejects(listFiles(root, path), {
    code: 'PROJECT_PATH_FORBIDDEN',
  });
  await symlink(join(root, 'empty'), join(root, 'linked'));
  await symlink(join(root, 'absent'), join(root, 'dangling'));
  for (const path of ['linked', 'linked/absent', 'dangling'])
    await assert.rejects(listFiles(root, path), { code: 'PROJECT_PATH_FORBIDDEN' });
  await assert.rejects(listFiles(root, 'x/'.repeat(201)), { code: 'ENOENT' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(listFiles(root, 'absent', controller.signal), { name: 'AbortError' });
  await mkdir(join(root, 'private'));
  await chmod(join(root, 'private'), 0);
  try { await assert.rejects(listFiles(root, 'private/child'), { code: 'EACCES' }); }
  finally { await chmod(join(root, 'private'), 0o700); }
  await rm(root, { recursive: true });
  for (const path of ['.', 'absent']) await assert.rejects(listFiles(root, path), { code: 'ENOENT' });
});

test('isolated list_files preserves failed receipt metadata, successful arrays and cancellation', {
  skip: process.platform !== 'darwin',
}, async t => {
  const dir = await mkdtemp('/tmp/lm-directory-isolated-'), root = join(dir, 'project');
  await mkdir(root);
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  t.after(async () => { await executor.close(); await rm(dir, { recursive: true, force: true }); });
  await assert.rejects(executor.file(root, false, 'list_files', { path: './gameplay//units' }), {
    code: PROJECT_DIRECTORY_MISSING,
    directoryObservation: { protocol: 'project-directory-observation-v1', path: 'gameplay/units', status: 'missing' },
  });
  const tool = createProjectTools(root, ['list_files'], executor)[0];
  const missing = await tool.execute('missing', { path: './gameplay//units' });
  assert.equal(missing.details.failed, true); assert.equal(missing.details.outcome, 'failed');
  assert.deepEqual(missing.details.directoryObservation, {
    protocol: 'project-directory-observation-v1', path: 'gameplay/units', status: 'missing',
  });
  const part = missing.content[0]; assert.equal(part.type, 'text');
  assert.deepEqual(JSON.parse(part.text), {
    code: PROJECT_DIRECTORY_MISSING, error: '项目目录尚不存在：gameplay/units',
    observation: missing.details.directoryObservation,
  });
  await mkdir(join(root, 'empty'));
  const empty = await tool.execute('empty', { path: 'empty' });
  assert.deepEqual(empty.details, {}); assert.equal((empty.content[0] as { text: string }).text, '[]');
  await writeFile(join(root, 'file'), 'f');
  for (const path of ['file', 'missing/.env']) {
    const failed = await tool.execute('other', { path });
    assert.equal(failed.details.failed, true); assert.equal(failed.details.directoryObservation, undefined);
  }
  const controller = new AbortController(); controller.abort();
  await assert.rejects(tool.execute('aborted', { path: 'absent' }, controller.signal), { name: 'AbortError' });
});
