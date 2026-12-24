// The packaged agent runs these two fixed binaries. Cargo and external
// commands on the user's PATH are never involved at runtime.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const output = resolve('dist/runtime/search');
const fdVersion = '10.5.2';

export async function buildNativeSearch() {
  const cache = join(homedir(), '.cache/lightmao-rust');
  const local = join(cache, 'cargo/bin/cargo');
  const env = { ...process.env };
  if (!env.CARGO_HOME && existsSync(local)) {
    env.RUSTUP_HOME = join(cache, 'rustup');
    env.CARGO_HOME = join(cache, 'cargo');
    env.PATH = join(cache, 'cargo/bin') + ':' + env.PATH;
  }
  if (process.platform === 'win32' || env.LIGHTMAO_NATIVE_SEARCH === '0') {
    await rm(output, { force: true, recursive: true });
    return;
  }
  if (spawnSync('cargo', ['--version'], { env }).status !== 0) {
    await rm(output, { force: true, recursive: true });
    if (env.CI || env.LIGHTMAO_NATIVE_SEARCH === '1')
      throw Error('Native search requires Cargo (stable Rust >= 1.90)');
    console.warn('No Cargo found. Building with the portable search workers only.');
    return;
  }
  const target = resolve(env.CARGO_TARGET_DIR || join(cache, 'target'));
  const tools = join(cache, 'fd');
  const fd = join(tools, 'bin/fd');
  const run = (args, dir) =>
    execFileSync('cargo', args, { env: { ...env, CARGO_TARGET_DIR: dir }, stdio: 'inherit' });
  run(['build', '--locked', '--release', '--manifest-path', 'native/search/Cargo.toml'], target);
  // fd is published as a binary-only crate. Keep it private to this build,
  // never update or replace a copy installed by the user.
  if (
    !existsSync(fd) ||
    execFileSync(fd, ['--version'], { encoding: 'utf8' }).trim() !== 'fd ' + fdVersion
  ) {
    run(
      [
        'install',
        '--locked',
        '--no-default-features',
        '--root',
        tools,
        '--version',
        '=' + fdVersion,
        'fd-find',
      ],
      join(cache, 'fd-target'),
    );
  }
  await mkdir(output, { recursive: true });
  for (const [file, name] of [
    [join(target, 'release/lightmao-search'), 'lightmao-search'],
    [fd, 'fd'],
  ]) {
    await copyFile(file, join(output, name));
    await chmod(join(output, name), 0o755);
  }
  const registry = join(env.CARGO_HOME || join(homedir(), '.cargo'), 'registry/src');
  const crates = await readdir(registry);
  const notices = [];
  for (const [name, path] of [
    ['fd-find-' + fdVersion, 'LICENSE-MIT'],
    ['grep-regex-0.1.14', 'LICENSE-MIT'],
    ['nucleo-matcher-0.3.1', 'LICENSE'],
  ]) {
    const license = crates
      .map((repo) => join(registry, repo, name, path))
      .find((file) => existsSync(file));
    if (!license) throw Error('Missing search dependency notice for ' + name);
    notices.push(
      name +
        ' (unmodified source: https://crates.io/crates/' +
        name.replace(/-(\d+\.\d+\.\d+)$/, '/$1') +
        ')\n' +
        (await readFile(license, 'utf8')),
    );
  }
  notices.push(
    'ast-grep-core / ast-grep-language 0.43.0\n' +
      (await readFile('native/search/ast-grep-LICENSE.txt', 'utf8')),
  );
  await writeFile(join(output, 'NOTICES.txt'), notices.join('\n\n'));
}
