import { execFile } from 'node:child_process';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Only retire complete local builds after a newer package has passed verification.
export async function cleanupDesktopBuilds() {
  const root = resolve('release');
  const latest = JSON.parse(await readFile(join(root, 'latest-desktop.json'), 'utf8'));
  const appPath = 'LightMao-darwin-arm64/LightMao.app';
  const current = join(root, `desktop-${latest.version}-${latest.id}`);
  if (latest.app !== join(current, appPath) || await realpath(latest.app) !== latest.app) return;
  const { stdout } = await run('/bin/ps', ['-axo', 'comm=']);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^desktop-\d+\.\d+\.\d+-[a-f0-9-]{36}$/.test(entry.name)) continue;
    const dir = join(root, entry.name);
    if (dir === current || stdout.includes(dir + '/')) continue;
    const files = await readdir(dir);
    if (!files.includes('package-receipt.json')) continue;
    const old = JSON.parse(await readFile(join(dir, 'package-receipt.json'), 'utf8'));
    if (entry.name !== `desktop-${old.version}-${old.id}` || old.app !== join(dir, appPath) ||
        !(Date.parse(old.at) < Date.parse(latest.at))) continue;
    const expected = ['file-manifest.json', 'package-receipt.json', 'LightMao-darwin-arm64',
      `LightMao-${old.version}-macos-arm64.dmg`];
    if (files.length !== expected.length || !files.every(name => expected.includes(name))) continue;
    if (await realpath(old.app) !== old.app) continue;
    const contents = await readdir(join(dir, 'LightMao-darwin-arm64'));
    if (!contents.every(name => ['LightMao.app', 'LICENSE', 'LICENSES.chromium.html', 'version'].includes(name))) continue;
    await run('/usr/bin/trash', [dir]);
    console.info('Moved old desktop build to Trash', entry.name);
  }
}
