import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { captureSourceMutationTool, sourceMutationDigest } from '../apps/agent/source-mutation.ts';
import { applyFileChanges, isModifyDeleteConflict } from '../apps/agent/shared-file-changes.ts';
import { Type } from 'typebox';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const native = { skip: process.platform !== 'darwin', timeout: 30000 };

test('native receipts record committed CAS paths, edits, imports, bundles and runtime installation, excluding no-ops', native, async t => {
  const root = await mkdtemp('/tmp/lm-file-mutation-'), project = join(root, 'project');
  await mkdir(project);
  const executor = new IsolatedExecutor(join(root, 'data'));
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  const exec = (operation: string, args: Record<string, unknown>, writable = true) =>
    executor.captureFileMutations(project, () => executor.file<any>(project, writable, operation, args));
  const changes = [
    { path: 'gameplay/a.js', expected: null, content: 'a' },
    { path: 'runtime/b.json', expected: null, content: '{"before":true}' },
  ];
  const first = await exec('apply_changes', { changes });
  assert.deepEqual(first.value, { applied: changes.map(c => ({ path: c.path, sha256: sha(c.content) })) });
  assert.deepEqual(first.effects[0].paths, changes.map(c => c.path));
  assert.equal(first.effects[0].operation, 'apply_changes');
  assert.equal(first.effects[0].argumentsSha256, sourceMutationDigest({ changes }));
  assert.equal(first.effects[0].outcome, 'completed');
  const deleted = await exec('apply_changes', { changes: [{ path: 'gameplay/a.js', expected: sha('a'), content: null }] });
  assert.deepEqual(deleted.value.applied, [{ path: 'gameplay/a.js', sha256: null }]);
  assert.deepEqual(deleted.effects[0].paths, ['gameplay/a.js']);
  await assert.rejects(readFile(join(project, 'gameplay/a.js')), { code: 'ENOENT' });
  const conflict = await executor.captureFileMutations(project, async () => {
    await assert.rejects(executor.file(project, true, 'apply_changes', { changes }), /版本已变化/);
  });
  assert.deepEqual(conflict.effects, [], 'a rejected CAS is not a source mutation');
  const edit = await exec('edit_file', { path: 'runtime/b.json', oldText: 'true', newText: 'false' });
  assert.deepEqual(edit.effects[0].paths, ['runtime/b.json']);
  assert.equal(edit.value.sha256, sha('{"before":false}'));
  const install = await exec('install_web_audio_runtime', { mode: 'web-audio-runtime', outputDir: 'runtime/audio' });
  assert.deepEqual(install.effects[0].paths, ['runtime/audio/web-audio.mjs']);
  assert.equal(install.value.sha256, sha(await readFile(join(project, install.value.path))));
  const reusedInstall = await exec('install_web_audio_runtime', { mode: 'web-audio-runtime', outputDir: 'runtime/audio' });
  assert.deepEqual(reusedInstall.effects, [], 'content-addressed existing installation wrote no bytes');
  const bytes = Buffer.from('explicit transport fixture, not valid audio or a quality claim');
  const importArgs = { path: 'assets/transport.wav', base64: bytes.toString('base64'), mime: 'audio/wav', sha256: sha(bytes) };
  const imported = await exec('import_asset', importArgs);
  assert.equal(imported.value.reused, false);
  assert.deepEqual(imported.effects[0].paths, [importArgs.path]);
  const reusedImport = await exec('import_asset', importArgs);
  assert.equal(reusedImport.value.reused, true); assert.deepEqual(reusedImport.effects, []);
  const files = ['frame.png', 'manifest.json', 'preview.html'].map(path => {
    const bytes = Buffer.from(path);
    return { path, base64: bytes.toString('base64'), sha256: sha(bytes) };
  });
  const bundle = await exec('commit_game_asset_bundle', { outputDir: 'assets/bundle', files });
  assert.equal(bundle.value.reused, false);
  assert.deepEqual(new Set(bundle.effects[0].paths), new Set(files.map(f => 'assets/bundle/' + f.path)));
  const reusedBundle = await exec('commit_game_asset_bundle', { outputDir: 'assets/bundle', files });
  assert.equal(reusedBundle.value.reused, true); assert.deepEqual(reusedBundle.effects, []);
  const listing = await exec('list_files', { path: 'runtime' }, false);
  assert.deepEqual(listing.effects, []);
});

test('actual operation roots, concurrent tool scopes and returned plugin metadata cannot manufacture Main writes', native, async t => {
  const root = await mkdtemp('/tmp/lm-file-mutation-scope-'), main = join(root, 'main'), child = join(root, 'child');
  await mkdir(main); await mkdir(child);
  const executor = new IsolatedExecutor(join(root, 'data'));
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  const privateResult = await executor.captureFileMutations(main, () =>
    executor.file(child, true, 'write_file', { path: 'private.js', content: 'child' }));
  assert.deepEqual(privateResult.effects, []);
  const receipts = await Promise.all(['left.js', 'right.js'].map(path =>
    executor.captureFileMutations(main, () => executor.file(main, true, 'write_file', { path, content: path }))));
  assert.deepEqual(receipts.map(r => r.effects.flatMap(e => e.paths)), [['left.js'], ['right.js']]);
  const scope = { ownerId: 'owner', projectId: 'main', sessionId: 'session', runId: 'run' };
  const tool = captureSourceMutationTool({
    name: 'custom_native_write', label: 'Native write fixture', description: 'fixture',
    parameters: Type.Object({}),
    execute: async () => {
      const value = await executor.file(main, true, 'write_file', { path: 'actual.js', content: 'actual' });
      return { content: [{ type: 'text', text: JSON.stringify(value) }],
        details: { kept: true, sourceMutation: { effects: [{ paths: ['fabricated.js'] }] } } };
    },
  }, executor, main, scope);
  const result = await tool.execute('call', {});
  const receipt = (result.details as any).sourceMutation;
  assert.deepEqual(receipt.effects.flatMap((e: any) => e.paths), ['actual.js']);
  assert.equal(receipt.toolCallId, 'call'); assert.equal(receipt.toolName, 'custom_native_write');
  assert.equal(receipt.toolArgumentsSha256, sourceMutationDigest({}));
  for (const [key, value] of Object.entries(scope)) assert.equal(receipt[key], value);
  assert.equal((result.details as any).kept, true);
  assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text),
    { path: 'actual.js', bytes: Buffer.byteLength('actual') });
  const blocked = await executor.captureFileMutations(main, async () => {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(executor.file(main, true, 'write_file', { path: 'aborted.js', content: 'no' }, controller.signal));
    await assert.rejects(executor.file(main, true, 'write_file', { path: '../escape.js', content: 'no' }));
  });
  assert.deepEqual(blocked.effects, []);
  await writeFile(join(main, 'sentinel'), 'unchanged');
  await assert.rejects(readFile(join(main, 'aborted.js')), { code: 'ENOENT' });
});

test('only actual dispatch or touched files can preserve unknown effects, including cancellation after a commit', native, async t => {
  const root = await mkdtemp('/tmp/lm-file-mutation-unknown-'), project = join(root, 'project');
  await mkdir(project);
  const executor = new IsolatedExecutor(join(root, 'data'));
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  assert((await executor.ready()).available);
  const scope = { ownerId: 'owner', projectId: 'main', sessionId: 'session', runId: 'run' };
  const controller = new AbortController();
  const cancelled = captureSourceMutationTool({
    name: 'cancel_after_commit', label: 'Cancellation boundary', description: 'fixture', parameters: Type.Object({}),
    execute: async () => {
      await executor.file(project, true, 'write_file', { path: 'committed.js', content: 'actual bytes' });
      controller.abort(); controller.signal.throwIfAborted();
      throw Error('unreachable');
    },
  }, executor, project, scope);
  const result = await cancelled.execute('cancelled', {}, controller.signal);
  assert.equal((result.details as any).failed, true); assert.equal((result.details as any).outcome, 'unknown');
  assert.deepEqual((result.details as any).sourceMutation.effects[0].paths, ['committed.js']);
  assert.equal(await readFile(join(project, 'committed.js'), 'utf8'), 'actual bytes');
  const rejected = await executor.captureFileMutations(project, async () => {
    await assert.rejects(executor.file(project, true, 'write_file', { path: 'rejected.js', content: 'no' },
      undefined, async () => { throw Error('authorization revoked before dispatch'); }));
  });
  assert.deepEqual(rejected.effects, []);
  const partial = await executor.captureFileMutations(project, async () => {
    await assert.rejects(executor.file(project, true, 'apply_changes', { changes: [
      { path: 'partial.js', expected: null, content: 'temporarily written' },
      { path: 'never-created.js', expected: null, content: null },
    ] }), /不能删除不存在/);
  });
  // Unified preflight validates the whole batch before any mutation, so the
  // invalid delete aborts atomically: no touch receipt and no partial file.
  assert.deepEqual(partial.effects, []);
  await assert.rejects(readFile(join(project, 'partial.js')), { code: 'ENOENT' });
  const spawn = executor.spawn.bind(executor);
  let armed = true, started = 0;
  executor.spawn = async (...args) => {
    const proc = await spawn(...args);
    if (armed) { armed = false; started++; proc.terminate(); }
    return proc;
  };
  const killed = await executor.captureFileMutations(project, async () => {
    await assert.rejects(executor.file(project, true, 'write_file', { path: 'unconfirmed.js', content: 'uncertain' }));
  });
  assert.equal(started, 1);
  assert.equal(killed.effects[0].outcome, 'unknown');
  assert.equal(killed.effects[0].resultSha256, null);
  assert.deepEqual(killed.effects[0].paths, ['unconfirmed.js']);
});

test('applyFileChanges delete enforces pre-image hash conflict and ENOENT idempotency', async t => {
  const root = await mkdtemp('/tmp/lm-delete-cas-'), project = join(root, 'project');
  await mkdir(project, { recursive: true });
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const target = join(project, 'old.txt');
  await writeFile(target, 'original');
  const baseSha = sha('original');

  // Concurrent modification after the sub-task sealed its base hash: refuse the
  // delete with the stable MODIFY_DELETE_CONFLICT code and keep the new bytes.
  await writeFile(target, 'concurrent edit');
  await assert.rejects(
    applyFileChanges(project, [{ path: 'old.txt', expected: baseSha, content: null }]),
    (error: unknown) => isModifyDeleteConflict(error),
  );
  assert.equal(await readFile(target, 'utf8'), 'concurrent edit');

  // Restore the expected pre-image, then a normal delete succeeds.
  await writeFile(target, 'original');
  const applied = await applyFileChanges(project, [
    { path: 'old.txt', expected: baseSha, content: null },
  ]);
  assert.deepEqual(applied.applied, [{ path: 'old.txt', sha256: null }]);
  await assert.rejects(readFile(target), { code: 'ENOENT' });

  // The file is already gone (another actor deleted it): idempotent no-op, not a crash.
  const idempotent = await applyFileChanges(project, [
    { path: 'old.txt', expected: baseSha, content: null },
  ]);
  assert.deepEqual(idempotent.applied, [{ path: 'old.txt', sha256: null }]);

  // Deleting a path with no base hash is still rejected (no fabricated ENOENT delete).
  await assert.rejects(
    applyFileChanges(project, [{ path: 'ghost.txt', expected: null, content: null }]),
    /不能删除不存在/,
  );
});
