import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { captureSourceMutationTool } from '../apps/agent/source-mutation.ts';
import { Type } from 'typebox';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const native = { skip: process.platform !== 'darwin', timeout: 60000 };

test('actual native mkdir survives file failure and rollback without a file commit or a successful tool outcome', native, async t => {
  const root = await mkdtemp('/tmp/lm-directory-effects-'), project = join(root, 'project');
  await mkdir(project);
  const executor = new IsolatedExecutor(join(root, 'data'));
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  const rejected = await executor.captureFileMutations(project, async () => {
    await assert.rejects(executor.file(project, true, 'write_file', {
      path: 'created/nested/' + 'x'.repeat(256) + '.js', content: 'uncommitted',
    }), /ENAMETOOLONG/);
  });
  assert.equal(rejected.effects.length, 1);
  assert.equal(rejected.effects[0].protocol, 'project-directory-effects-v1');
  assert.equal(rejected.effects[0].outcome, 'unknown');
  assert.deepEqual(rejected.effects[0].paths, ['created/nested']);
  assert.deepEqual(await readdir(join(project, 'created/nested')), []);
  const partial = await executor.captureFileMutations(project, async () => {
    await assert.rejects(executor.file(project, true, 'apply_changes', { changes: [
      { path: 'rolled/back/unit.js', expected: null, content: 'temporarily written' },
      { path: 'never/created.js', expected: null, content: null },
    ] }), /不能删除不存在/);
  });
  // The whole batch is validated in preflight before any mutation, so the
  // invalid delete aborts atomically: no file/directory touch receipt and no
  // parent directory is created for the rolled-back first change.
  assert.deepEqual(partial.effects, []);
  await assert.rejects(readFile(join(project, 'rolled/back/unit.js')), { code: 'ENOENT' });
  await assert.rejects(readdir(join(project, 'rolled')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(project, 'never/created.js')), { code: 'ENOENT' });
  const cleanFailure = await executor.captureFileMutations(project, async () => {
    for (const path of ['protected/.env', '../outside/a.js', 'private/password.md'])
      await assert.rejects(executor.file(project, true, 'write_file', { path, content: 'blocked' }));
    const controller = new AbortController(); controller.abort();
    await assert.rejects(executor.file(project, true, 'write_file', {
      path: 'cancelled/never.js', content: 'blocked',
    }, controller.signal));
  });
  assert.deepEqual(cleanFailure.effects, []);
  assert.deepEqual((await readdir(project)).sort(), ['created']);
});

test('deep parent creation and a maximum 270-file bundle retain complete bounded directory and file identities', native, async t => {
  const root = await mkdtemp('/tmp/lm-directory-bounds-'), project = join(root, 'project');
  await mkdir(project);
  const executor = new IsolatedExecutor(join(root, 'data'));
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  const depth = Array.from({ length: 145 }, () => 'd').join('/');
  const changes = Array.from({ length: 16 }, (_, i) =>
    ({ path: `branch${i}/${depth}/unit.js`, expected: null, content: 'actual' }));
  const deep = await executor.captureFileMutations(project, () =>
    executor.file(project, true, 'apply_changes', { changes }));
  assert.deepEqual(deep.effects[0].paths, changes.map(c => c.path));
  assert.equal(deep.effects[1].protocol, 'project-directory-effects-v1');
  assert.deepEqual(deep.effects[1].paths, changes.map(c => c.path.slice(0, -'/unit.js'.length)));
  for (const c of changes) assert.equal(await readFile(join(project, c.path), 'utf8'), c.content);
  const outputDir = 'bundles/' + depth;
  const files = ['manifest.json', 'preview.html', ...Array.from({ length: 268 }, (_, i) => `frame${i}.png`)]
    .map(path => { const bytes = Buffer.from(path);
      return { path, base64: bytes.toString('base64'), sha256: sha(bytes) }; });
  const bundle = await executor.captureFileMutations(project, () =>
    executor.file<any>(project, true, 'commit_game_asset_bundle', { outputDir, files }));
  assert.equal(bundle.value.reused, false);
  assert.deepEqual(new Set(bundle.effects[0].paths), new Set(files.map(f => outputDir + '/' + f.path)));
  assert.deepEqual(bundle.effects[1].paths, [outputDir]);
  assert.equal((await readdir(join(project, outputDir))).length, 270);
  const reused = await executor.captureFileMutations(project, () =>
    executor.file<any>(project, true, 'commit_game_asset_bundle', { outputDir, files }));
  assert.equal(reused.value.reused, true); assert.deepEqual(reused.effects, []);
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  const many = captureSourceMutationTool({
    name: 'native_multi_write', label: 'Sixteen native writes', description: 'fixture', parameters: Type.Object({}),
    execute: async () => {
      for (let i = 0; i < 16; i++) await executor.file(project, true, 'write_file', {
        path: `operation${i}/unit.js`, content: 'actual',
      });
      return { content: [{ type: 'text', text: 'Sixteen native operations completed.' }], details: {} };
    },
  }, executor, project, scope);
  const result = await many.execute('many', {});
  const receipt = (result.details as any).sourceMutation;
  assert.equal(receipt.effects.length, 32, 'the existing 16 native-operation bound retains both effect kinds');
  assert.equal(receipt.effects.filter((e: any) => e.protocol === 'project-directory-effects-v1').length, 16);
  assert.equal(receipt.effects.filter((e: any) => e.protocol === 'project-file-effects-v1').length, 16);
});

test('private-root mkdir and post-effect cancellation preserve exact scope and failure semantics', native, async t => {
  const root = await mkdtemp('/tmp/lm-directory-scope-'), main = join(root, 'main'), child = join(root, 'child');
  await mkdir(main); await mkdir(child);
  const executor = new IsolatedExecutor(join(root, 'data'));
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  const childEffect = await executor.captureFileMutations(main, () =>
    executor.file(child, true, 'write_file', { path: 'private/nested/unit.js', content: 'child' }));
  assert.deepEqual(childEffect.effects, []);
  assert.deepEqual(await readdir(main), []);
  const controller = new AbortController();
  const cancelled = captureSourceMutationTool({
    name: 'cancel_after_mkdir', label: 'Directory cancellation', description: 'fixture', parameters: Type.Object({}),
    execute: async () => {
      await assert.rejects(executor.file(main, true, 'write_file', {
        path: 'actual/nested/' + 'x'.repeat(256), content: 'uncommitted',
      }), /ENAMETOOLONG/);
      controller.abort(); controller.signal.throwIfAborted();
      throw Error('unreachable');
    },
  }, executor, main, { ownerId: 'owner', projectId: 'main', sessionId: 'session', runId: 'run' });
  const result = await cancelled.execute('cancel', {}, controller.signal);
  assert.equal((result.details as any).failed, true); assert.equal((result.details as any).outcome, 'unknown');
  assert.deepEqual((result.details as any).sourceMutation.effects.map((e: any) => [e.protocol, e.paths]),
    [['project-directory-effects-v1', ['actual/nested']]]);
  assert.deepEqual(await readdir(join(main, 'actual/nested')), []);
  assert.equal(controller.signal.aborted, true);
});
