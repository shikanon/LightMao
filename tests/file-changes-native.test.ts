import assert from 'node:assert/strict';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  FileChangeJournal,
  textDigest,
  type AppliedTextChange,
  type FileChangeHooks,
} from '../apps/agent/file-change-journal.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { Store } from '../packages/shared/store.ts';
import type { ToolDetail } from '../packages/shared/types.ts';

const native = { skip: process.platform !== 'darwin', timeout: 45000 };
const patch = (...lines: string[]) => ({
  patch: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n'),
});
const names = ['read_file', 'write_file', 'edit_file', 'delete_file', 'apply_patch'];

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-file-changes-'));
  const root = join(dir, 'project');
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  await mkdir(root);
  t.after(async () => {
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  });
  const records = new Map<string, AppliedTextChange>();
  const hooks: FileChangeHooks = {
    authorize: async () => {},
    record: (id, change) => records.set(id, change),
  };
  const tools = createProjectTools(
    root,
    names,
    executor,
    undefined,
    false,
    undefined,
    undefined,
    hooks,
  );
  const call = (name: string, id: string, args: object) =>
    tools.find((tool) => tool.name === name)!.execute(id, args);
  const read = (path: string) => readFile(join(root, path), 'utf8');
  const put = (path: string, text: string | Buffer) => writeFile(join(root, path), text);
  return { root, executor, hooks, records, call, put, read, dir };
}

test(
  'patch preflight rejects stale observed and raced versions without committing other files',
  native,
  async (t) => {
    const { root, put, read, executor, call, hooks, records } = await fixture(t);
    const input = patch(
      '*** Add File: new.txt',
      '+created',
      '*** Update File: a',
      '@@',
      '-old',
      '+new',
    );
    await put('a', 'old\n');
    assert.notEqual((await call('read_file', 'read', { path: 'a' })).details.failed, true);
    // The hunk still matches after a concurrent writer changed an unrelated line.
    await put('a', 'old\nconcurrent\n');
    const stale = await call('apply_patch', 'stale', input);
    assert.equal(stale.details.failed, true);
    assert.match(JSON.stringify(stale.content), /版本已变化/);
    assert.notEqual((await call('read_file', 'refresh', { path: 'a' })).details.failed, true);
    hooks.authorize = async (paths, operation) => {
      assert.equal(operation, 'apply_patch');
      assert.deepEqual(paths, ['new.txt', 'a']);
      await put('a', 'old\nchanged during commit\n');
    };
    const conflict = await executor.captureFileMutations(root, () =>
      call('apply_patch', 'race', input),
    );
    assert.equal(conflict.value.details.failed, true);
    assert.deepEqual(conflict.effects, []);
    assert.equal(await read('a'), 'old\nchanged during commit\n');
    await assert.rejects(read('new.txt'), { code: 'ENOENT' });
    assert.equal(records.size, 0);
  },
);

test(
  'native tools preserve createOnly, explicit versions and the observed large-file guard',
  native,
  async (t) => {
    const { put, read, call, records, hooks } = await fixture(t);
    const large = '猫'.repeat(3200);
    await put('a', large);
    const rewrite = { path: 'a', content: 'rewrite' };
    const guarded = await call('write_file', 'blind', rewrite);
    assert.equal(guarded.details.failed, true);
    assert.match(JSON.stringify(guarded.content), /read_file/);
    assert.equal(
      (await call('write_file', 'stale', { ...rewrite, expectedSha256: textDigest('other') }))
        .details.failed,
      true,
    );
    assert.equal(
      (await call('write_file', 'existing', { ...rewrite, createOnly: true })).details.failed,
      true,
    );
    await assert.rejects(
      call('write_file', 'mixed', {
        ...rewrite,
        createOnly: true,
        expectedSha256: textDigest(large),
      }),
      /新建文件/,
    );
    assert.equal(await read('a'), large);
    assert.equal(records.size, 0);
    await call('read_file', 'read', { path: 'a' });
    assert.notEqual((await call('write_file', 'overwrite', rewrite)).details.failed, true);
    assert.equal(await read('a'), 'rewrite');
    assert.deepEqual(records.get('overwrite')?.files, [
      { path: 'a', before: large, after: 'rewrite' },
    ]);
    assert.notEqual(
      (
        await call('edit_file', 'edit', {
          path: 'a',
          oldText: 'write',
          newText: 'place',
          expectedSha256: textDigest('rewrite'),
        })
      ).details.failed,
      true,
    );
    assert.equal(await read('a'), 'replace');
    assert.deepEqual(records.get('edit')?.files, [
      { path: 'a', before: 'rewrite', after: 'replace' },
    ]);
    // Simulate another creator after the host has observed a missing file.
    hooks.authorize = async () => put('new.txt', 'external');
    const raced = await call('write_file', 'create', {
      path: 'new.txt',
      content: 'mine',
      createOnly: true,
    });
    assert.equal(raced.details.failed, true);
    assert.equal(await read('new.txt'), 'external');
    assert.equal(records.has('create'), false);
  },
);

test('serialization rechecks authorization on writes and every patch target', native, async (t) => {
  const { root, executor, put, read, call, hooks, records } = await fixture(t);
  await put('a', 'before');
  let granted = true;
  const checks: string[][] = [];
  hooks.authorize = async (paths) => {
    checks.push(paths);
    if (!granted) throw Error('revoked');
  };
  // The request starts while permitted but reaches its write boundary after revocation.
  const revoke = executor.exclusive(root, async () => {
    granted = false;
  });
  const write = call('write_file', 'w', { path: 'a', content: 'after' });
  await revoke;
  assert.match(JSON.stringify((await write).content), /revoked/);
  const move = patch('*** Update File: a', '*** Move to: b', '*** Add File: c', '+new');
  const blocked = await call('apply_patch', 'p', move);
  assert.equal(blocked.details.failed, true);
  assert.match(JSON.stringify(blocked.content), /revoked/);
  assert.deepEqual(checks, [['a'], ['a', 'b', 'c']]);
  assert.equal(await read('a'), 'before');
  assert.deepEqual(await readdir(root), ['a']);
  assert.equal(records.size, 0);
  await assert.rejects(
    executor.file(root, false, 'commit_text_changes', {
      changes: [{ path: 'b', expected: null, content: 'disallowed' }],
    }),
  );
  await assert.rejects(read('b'), { code: 'ENOENT' });
});

test(
  'native patch rejects links and non-text sources before any prefix is applied',
  native,
  async (t) => {
    const { root, executor, put, read, call, records } = await fixture(t);
    await put('original', 'unchanged');
    await symlink('original', join(root, 'symlink'));
    await link(join(root, 'original'), join(root, 'hardlink'));
    await put('invalid', Buffer.from([0xff]));
    await put('binary', Buffer.from([0]));
    for (const path of ['symlink', 'hardlink', 'invalid', 'binary']) {
      const body = patch('*** Add File: first', '+must not exist', '*** Delete File: ' + path);
      const rejected = await executor.captureFileMutations(root, () =>
        call('apply_patch', path, body),
      );
      assert.equal(rejected.value.details.failed, true, path);
      assert.deepEqual(rejected.effects, []);
    }
    for (const path of ['symlink', 'hardlink']) {
      assert.equal(
        (await call('delete_file', 'delete-' + path, { path })).details.failed,
        true,
        path,
      );
      assert.equal(
        (await call('write_file', 'write-' + path, { path, content: 'bad' })).details.failed,
        true,
        path,
      );
      assert.equal(await read(path), 'unchanged');
    }
    await assert.rejects(read('first'), { code: 'ENOENT' });
    assert.equal(await read('original'), 'unchanged');
    assert.equal(records.size, 0);
  },
);

test(
  'worker rolls back changes already committed if a later filesystem write fails',
  {
    ...native,
    skip: native.skip || process.getuid?.() === 0,
  },
  async (t) => {
    const { root, put, read, executor, call, records } = await fixture(t);
    await put('a', 'old\r\n');
    await put('gone', 'original');
    const protectedDir = join(root, 'locked');
    await mkdir(protectedDir, { mode: 0o555 });
    try {
      const input = patch(
        '*** Update File: a',
        '@@',
        '-old',
        '+new',
        '*** Delete File: gone',
        '*** Add File: created',
        '+first',
        '*** Add File: locked/last',
        '+blocked',
      );
      const failed = await executor.captureFileMutations(root, () =>
        call('apply_patch', 'rollback', input),
      );
      assert.equal(failed.value.details.failed, true);
      assert.match(JSON.stringify(failed.value.content), /回滚/);
      assert(failed.effects.some((effect) => effect.paths.includes('created')));
      assert.equal(await read('a'), 'old\r\n');
      assert.equal(await read('gone'), 'original');
      assert.deepEqual((await readdir(root)).sort(), ['a', 'gone', 'locked']);
      assert.deepEqual(await readdir(protectedDir), []);
      assert.equal(records.size, 0);
    } finally {
      await chmod(protectedDir, 0o755);
    }
  },
);

test(
  'journal undo verifies all post-images and authorization before reverting a patch',
  native,
  async (t) => {
    const { root, dir, executor, put, read, call, records } = await fixture(t);
    await put('a', 'old\n');
    const input = patch(
      '*** Update File: a',
      '@@',
      '-old',
      '+new',
      '*** Add File: created',
      '+hello',
    );
    const applied = await call('apply_patch', 'patch', input);
    assert.notEqual(applied.details.failed, true, JSON.stringify(applied.content));
    assert.equal(await read('a'), 'new\n');
    assert.equal(await read('created'), 'hello\n');
    const store = new Store(join(dir, 'local.sqlite'));
    t.after(() => store.close());
    const journal = new FileChangeJournal(store);
    const detail: ToolDetail = {
      id: 'detail',
      ownerId: 'owner',
      projectId: 'project',
      sessionId: 'session',
      runId: 'run',
      toolCallId: 'patch',
      name: 'apply_patch',
      argsSummary: '',
      summary: '',
      isError: false,
      state: 'completed',
      originalChars: 0,
      retainedChars: 0,
      payloadChars: 0,
      sha256: textDigest('')!,
      at: new Date().toISOString(),
      version: 1,
    };
    store.put('tool-detail', detail.ownerId, detail);
    journal.save(detail, root, 1, records.get('patch')!);
    const find = (owner = detail.ownerId) =>
      journal.find(owner, detail.runId, detail.toolCallId, detail.id);
    assert.equal(find('another'), undefined);
    const entry = find()!;
    assert.equal(entry.status, 'applied');
    const undo = (authorize = async () => {}) =>
      journal.undo(detail.ownerId, entry, executor, authorize);
    await assert.rejects(
      undo(async () => {
        throw Error('revoked');
      }),
      /revoked/,
    );
    await put('a', 'external');
    await assert.rejects(undo(), /版本已变化/);
    assert.equal(await read('a'), 'external');
    assert.equal(await read('created'), 'hello\n');
    assert.equal(find()?.status, 'applied');
    await put('a', 'new\n');
    await undo();
    assert.equal(await read('a'), 'old\n');
    await assert.rejects(read('created'), { code: 'ENOENT' });
    assert.equal(find()?.status, 'undone');
    await assert.rejects(undo(), /已撤销/);
    store.remove('tool-detail', detail.id, detail.ownerId);
    assert.equal(store.get('text-change-journal', detail.id, detail.ownerId), undefined);
  },
);

test(
  'large and binary replacements retain the observed delete precondition, including case aliases',
  native,
  async (t) => {
    const { root, put, call, executor, hooks } = await fixture(t);
    await put('observed.txt', 'original');
    await call('read_file', 'initial', { path: 'observed.txt' });
    await put('observed.txt', Buffer.from([0xff, 0]));
    const { stat } = await import('node:fs/promises');
    const alias = await stat(join(root, 'OBSERVED.txt')).catch(() => null);
    const path = alias ? 'OBSERVED.txt' : 'observed.txt';
    assert.match(
      JSON.stringify((await call('delete_file', 'binary', { path })).content),
      /版本已变化/,
    );
    await put('observed.txt', 'a'.repeat(128001));
    assert.match(
      JSON.stringify((await call('delete_file', 'large', { path })).content),
      /版本已变化/,
    );
    const tool = createProjectTools(
      root,
      ['write_file'],
      executor,
      undefined,
      false,
      undefined,
      undefined,
      hooks,
    )[0];
    assert.equal(
      (await tool.execute('no-reader', { path: 'observed.txt', content: 'overwritten' })).details
        .failed,
      true,
    );
    assert.equal((await stat(join(root, 'observed.txt'))).size, 128001);
  },
);
