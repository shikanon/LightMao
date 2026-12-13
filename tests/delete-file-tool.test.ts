import { fixtureLink } from './helpers/fixture-link.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, stat, lstat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools, deleteProjectFile } from '../apps/agent/sandbox.ts';

type ToolResult = {
  content: { type: string; text: string }[];
  details: { failed?: boolean };
};

test(
  'delete_file tool removes a file through the isolated worker and rejects unsafe targets',
  { skip: !['darwin', 'win32'].includes(process.platform), timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-delete-file-'));
    t.after(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    await writeFile(join(dir, 'note.md'), 'hello');
    await mkdir(join(dir, 'adir'), { recursive: true });
    await writeFile(join(dir, 'adir', 'inside.txt'), 'x');

    const executor = new IsolatedExecutor(dir);
    const tool = createProjectTools(dir, ['delete_file'], executor).find(
      (candidate) => candidate.name === 'delete_file',
    );
    assert.ok(tool);

    const ok = (await tool.execute('d1', { path: 'note.md' })) as ToolResult;
    assert.equal(ok.details.failed, undefined);
    const payload = JSON.parse(ok.content.map((c) => c.text).join('')) as { deleted?: boolean };
    assert.equal(payload.deleted, true);
    await assert.rejects(stat(join(dir, 'note.md')));

    const directory = (await tool.execute('d2', { path: 'adir' })) as ToolResult;
    assert.equal(directory.details.failed, true);
    await stat(join(dir, 'adir', 'inside.txt')); // directory untouched

    const escape = (await tool.execute('d3', { path: '../outside.txt' })) as ToolResult;
    assert.equal(escape.details.failed, true);

    const missing = (await tool.execute('d4', { path: 'does-not-exist.md' })) as ToolResult;
    assert.equal(missing.details.failed, true);
  },
);

test('deleteProjectFile enforces regular-file and containment rules in-process', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-delete-direct-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'a.txt'), 'a');
  await deleteProjectFile(dir, 'a.txt');
  await assert.rejects(deleteProjectFile(dir, 'a.txt'), /ENOENT/);

  await mkdir(join(dir, 'adir'), { recursive: true });
  await assert.rejects(deleteProjectFile(dir, 'adir'), /普通文件/);
  await assert.rejects(deleteProjectFile(dir, '../outside.txt'), /超出/);

  // Symlink must never be followed: deleting the link must be refused and the
  // external target must survive (no symlink-escape unlink).
  const outside = join(dir, '..', `${basename(dir)}-outside-target.txt`);
  await writeFile(outside, 'external');
  try {
    await fixtureLink(outside, join(dir, 'link.txt'));
    await assert.rejects(deleteProjectFile(dir, 'link.txt'), /符号链接|symlink/i);
    const linkStat = await lstat(join(dir, 'link.txt'));
    assert.ok(linkStat.isSymbolicLink());
    assert.equal(await readFile(outside, 'utf8'), 'external');
  } finally {
    await rm(outside, { force: true });
  }

  // Optional pre-image hash guard.
  await writeFile(join(dir, 'hashed.txt'), 'v1');
  await assert.rejects(
    deleteProjectFile(dir, 'hashed.txt', undefined, '0'.repeat(64)),
    /版本已变化/,
  );
  assert.equal(await readFile(join(dir, 'hashed.txt'), 'utf8'), 'v1');
});
