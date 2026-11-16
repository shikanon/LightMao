import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pruneUpgradeBackups } from '../scripts/upgrade-backup-retention.ts';

const run = 'continuous-video-v4-2026-01-01T00-00-00-000Z';
const first = 'pre-upgrade-v4-2026-01-01T00-00-00-000Z';
const second = join(run, 'upgrade20-backup-2026-01-02T00-00-00.000Z-aabbccdd');
const third = join(run, 'upgrade21-backup-1767398400000');
const sqlite = Buffer.alloc(8192);
sqlite.write('SQLite format 3\0');

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), 'lightmao-backups-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const root = join(dataDir, 'verification');
  return { dataDir, root, now: Date.now() + 20 * 60_000 };
}

async function makeBackup(path: string) {
  await mkdir(path, { recursive: true });
  const files = ['local.sqlite', 'server.sqlite'].map((name) => join(path, name));
  for (const file of files) await writeFile(file, sqlite);
  return (await Promise.all([path, ...files].map((p) => lstat(p)))).reduce(
    (bytes, info) => bytes + info.blocks * 512,
    0,
  );
}

test('shares the cap across backup formats, previews the oldest first, and stops at the cap', async (t) => {
  const { dataDir, root, now } = await fixture(t);
  const newestSize = await makeBackup(join(root, third));
  const middleSize = await makeBackup(join(root, second));
  await makeBackup(join(root, first));
  const liveDb = join(dataDir, 'local.sqlite');
  const evidence = join(root, run, 'upgrade37-game-before-2026-01-01T00-00-00-000Z');
  await writeFile(liveDb, sqlite);
  await makeBackup(evidence);
  const config = { dataDir, now, limitBytes: newestSize + middleSize, openPaths: async () => [] };

  const preview = await pruneUpgradeBackups(config);
  assert.deepEqual(preview.planned, [first]);
  assert.deepEqual(preview.removed, []);
  await lstat(join(root, first));

  const applied = await pruneUpgradeBackups({ ...config, apply: true });
  assert.deepEqual(applied.removed, [first]);
  assert.equal(applied.remainingBytes, config.limitBytes);
  await assert.rejects(lstat(join(root, first)), { code: 'ENOENT' });
  assert.deepEqual(await readFile(liveDb), sqlite);
  assert.deepEqual(await readFile(join(evidence, 'local.sqlite')), sqlite);

  const below = await pruneUpgradeBackups({
    ...config,
    apply: true,
    openPaths: async () => {
      throw Error('No scan needed at the cap');
    },
  });
  assert.deepEqual(below.removed, []);
});

test('retains in-use, newly written, and newest backups even if the cap cannot be met yet', async (t) => {
  const { dataDir, root, now } = await fixture(t);
  const busy = join(root, first, 'local.sqlite');
  await makeBackup(dirname(busy));
  await makeBackup(join(root, second));
  const newestSize = await makeBackup(join(root, third));
  const recentDb = join(root, second, 'local.sqlite');
  await utimes(recentDb, now / 1000, now / 1000);
  const config = { dataDir, now, limitBytes: newestSize, apply: true };

  const deferred = await pruneUpgradeBackups({ ...config, openPaths: async () => [busy] });
  assert.deepEqual(deferred.removed, []);
  assert.ok(deferred.remainingBytes > config.limitBytes);
  const applied = await pruneUpgradeBackups({
    ...config,
    now: now + 20 * 60_000,
    openPaths: async () => [],
  });
  assert.deepEqual(applied.removed, [first, second]);
  assert.equal(applied.remainingBytes, newestSize);

  const oversized = await pruneUpgradeBackups({ ...config, limitBytes: newestSize - 1 });
  assert.deepEqual(oversized.removed, []);
  assert.equal(oversized.remainingBytes, newestSize);
});

test('keeps a settled rollback point during creation of a newer backup', async (t) => {
  const { dataDir, root, now } = await fixture(t);
  await makeBackup(join(root, first));
  await makeBackup(join(root, second));
  await makeBackup(join(root, third));
  const recentDb = join(root, third, 'local.sqlite');
  await utimes(recentDb, now / 1000, now / 1000);

  const result = await pruneUpgradeBackups({
    dataDir,
    now,
    limitBytes: 1,
    apply: true,
    openPaths: async () => [],
  });
  assert.deepEqual(result.removed, [first]);
  await lstat(join(root, second));
  await lstat(recentDb);
});

test('ignores incomplete and linked directories and fails closed when open files cannot be checked', async (t) => {
  const { dataDir, root, now } = await fixture(t);
  const outside = join(dataDir, 'other');
  await makeBackup(outside);
  await makeBackup(join(root, second));
  await makeBackup(join(root, third));
  await symlink(outside, join(root, first), 'dir');
  const incomplete = join(root, run, 'upgrade19-backup-1767225600000');
  await mkdir(incomplete);
  await writeFile(join(incomplete, 'local.sqlite'), sqlite);
  const config = { dataDir, now, limitBytes: 1, apply: true };

  await assert.rejects(
    pruneUpgradeBackups({
      ...config,
      openPaths: async () => {
        throw Error('lsof unavailable');
      },
    }),
    /lsof unavailable/,
  );
  await lstat(join(root, second));
  const nestedLink = join(root, second, 'game-source');
  await symlink(outside, nestedLink, 'dir');
  const result = await pruneUpgradeBackups({ ...config, openPaths: async () => [] });
  assert.deepEqual(result.removed, []);
  assert.ok((await lstat(nestedLink)).isSymbolicLink());
  assert.ok((await lstat(join(root, first))).isSymbolicLink());
  assert.deepEqual(await readFile(join(incomplete, 'local.sqlite')), sqlite);
  assert.deepEqual(await readFile(join(outside, 'local.sqlite')), sqlite);
});
