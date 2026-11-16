import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, rm } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const GB = 1_000_000_000;
const SETTLE_MS = 10 * 60_000;
// Limit discovery to the historical upgrade layouts under verification.
const STAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}[-.]\d{3,6}Z`;
const continuousRun = new RegExp(`^continuous-video-v\\d+-${STAMP}$`);
const runBackup = new RegExp(
  `^upgrade\\d+(?:-[a-z0-9]+)*-backup-(?:${STAMP}(?:-[a-f0-9]{8})?|\\d{13})$`,
);
const standaloneBackup = new RegExp(`^pre-[a-z0-9-]+-(?:${STAMP}|\\d{8}(?:-\\d{6})?)$`);
const sqliteHeader = Buffer.from('SQLite format 3\0');
const defaultDataDir = fileURLToPath(new URL('../.lightmao', import.meta.url));
const execute = promisify(execFile);

async function statIfPresent(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function isDatabase(path: string) {
  const info = await statIfPresent(path);
  if (!info?.isFile() || info.size < sqliteHeader.length) return false;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(sqliteHeader.length);
    await file.read(bytes, 0, bytes.length, 0);
    return sqliteHeader.equals(bytes);
  } finally {
    await file.close();
  }
}

function createdAt(name: string, fallback: number) {
  const iso = name.match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})[-.](\d{3,6})Z/);
  if (iso) return Date.parse(`${iso[1]}T${iso[2]}:${iso[3]}:${iso[4]}.${iso[5]}Z`);
  const epoch = name.match(/-backup-(\d{13})$/);
  return epoch ? Number(epoch[1]) : fallback;
}

async function inspectTree(
  path: string,
  device: number,
): Promise<{ bytes: number; updatedAt: number; ordinary: boolean; inode: number }> {
  const info = await lstat(path);
  let bytes = info.blocks * 512;
  let updatedAt = Math.max(info.mtimeMs, info.birthtimeMs);
  let ordinary = info.dev === device;
  if (ordinary && info.isDirectory()) {
    for (const name of await readdir(path)) {
      const child = await inspectTree(join(path, name), device);
      bytes += child.bytes;
      updatedAt = Math.max(updatedAt, child.updatedAt);
      ordinary &&= child.ordinary;
    }
  } else {
    ordinary &&= info.isFile() && info.nlink === 1;
  }
  return { bytes, updatedAt, ordinary, inode: info.ino };
}

async function listOpenPaths() {
  const command = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  const uid = process.getuid?.();
  if (uid === undefined) throw Error('Cannot verify which upgrade backups are open');
  const { stdout } = await execute(command, ['-nP', '-F0n', '-u', String(uid)], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  const paths = [...stdout.matchAll(/(?:^|\0|\n)n(\/[^\0]*)\0/g)].map((match) => match[1]);
  if (paths.length === 0) throw Error('Could not verify open files');
  return paths;
}

export async function pruneUpgradeBackups({
  dataDir = defaultDataDir,
  limitBytes = 100 * GB,
  apply = false,
  now = Date.now(),
  openPaths = listOpenPaths,
} = {}) {
  if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) {
    throw Error('Upgrade backup limit must be a positive number of bytes');
  }
  const root = resolve(dataDir, 'verification');
  const rootInfo = await statIfPresent(root);
  const result = {
    limitBytes,
    beforeBytes: 0,
    remainingBytes: 0,
    planned: [] as string[],
    removed: [] as string[],
  };
  if (!rootInfo) return result;
  if (!rootInfo.isDirectory() || (await realpath(root)) !== root) {
    throw Error('Upgrade backup retention requires a real verification directory');
  }

  const locations: Array<{ path: string; name: string }> = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (standaloneBackup.test(entry.name)) locations.push({ path, name: entry.name });
    if (continuousRun.test(entry.name)) {
      for (const child of await readdir(path, { withFileTypes: true })) {
        if (child.isDirectory() && runBackup.test(child.name)) {
          locations.push({ path: join(path, child.name), name: child.name });
        }
      }
    }
  }

  const backups = [];
  for (const { path, name } of locations) {
    if ((await realpath(path)) !== path) continue;
    if (
      !(await isDatabase(join(path, 'local.sqlite'))) ||
      !(await isDatabase(join(path, 'server.sqlite')))
    )
      continue;
    const tree = await inspectTree(path, rootInfo.dev);
    const at = createdAt(name, tree.updatedAt);
    if (Number.isFinite(at)) backups.push({ path, at, ...tree });
  }
  backups.sort((a, b) => a.at - b.at || a.path.localeCompare(b.path));
  result.beforeBytes = result.remainingBytes = backups.reduce(
    (total, backup) => total + backup.bytes,
    0,
  );
  if (result.beforeBytes <= limitBytes || backups.length < 2) return result;

  const opened = await openPaths();
  const settled = backups.filter(
    (backup) =>
      backup.ordinary &&
      Math.max(backup.at, backup.updatedAt) <= now - SETTLE_MS &&
      !opened.some((path) => path === backup.path || path.startsWith(backup.path + sep)),
  );
  let projectedBytes = result.beforeBytes;
  // Retain the newest settled rollback point even while another copy is being written.
  for (const backup of settled.slice(0, -1)) {
    if (projectedBytes <= limitBytes) break;
    const name = relative(root, backup.path);
    result.planned.push(name);
    if (apply) {
      if ((await realpath(backup.path)) !== backup.path) continue;
      const current = await inspectTree(backup.path, rootInfo.dev);
      if (
        !current.ordinary ||
        current.inode !== backup.inode ||
        current.updatedAt !== backup.updatedAt ||
        current.bytes !== backup.bytes
      )
        continue;
      await rm(backup.path, { recursive: true });
      result.removed.push(name);
      result.remainingBytes -= backup.bytes;
    }
    projectedBytes -= backup.bytes;
  }
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean' },
      'data-dir': { type: 'string' },
      'limit-gb': { type: 'string' },
    },
  });
  const result = await pruneUpgradeBackups({
    dataDir: values['data-dir'],
    apply: values.apply,
    limitBytes: values['limit-gb'] === undefined ? undefined : Number(values['limit-gb']) * GB,
  });
  console.log(JSON.stringify(result, null, 2));
  if (values.apply && result.remainingBytes > result.limitBytes) process.exitCode = 1;
}
