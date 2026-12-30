import { checkTerminalPackage } from './check-terminal-package.mjs';
import { checkBrowserPackage } from './check-browser-package.mjs';
import { checkBundledFfmpeg } from './build-ffmpeg.mjs';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';
import { desktopIcon } from './desktop-icon.mjs';
import { auditPackage } from './audit-package.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Requires Windows x64');
const require = createRequire(import.meta.url);
const run = promisify(execFile);
const pkg = require('../package.json');
const { androidPreviewForBuild } = require('../apps/desktop/phone.cjs');
const androidPreview = androidPreviewForBuild(process.cwd(), process.argv.slice(2));
const runtime = dirname(require('electron'));
if ((await readFile(join(runtime, 'version'), 'utf8')).trim() !== pkg.devDependencies.electron)
  throw Error('Unexpected Electron version');
await mkdir('release', { recursive: true });
const output = await mkdtemp(resolve('release', 'desktop-' + pkg.version + '-'));
const app = join(output, 'LightMao');
const source = join(app, 'resources', 'app');
// The checkout and Windows TEMP may use different drives and therefore different pnpm stores.
const shell = ['-NoProfile', '-NonInteractive', '-Command'];
const store = await run(
  'powershell.exe',
  [...shell, 'pnpm.cmd store path --silent; exit $LASTEXITCODE'],
  {
    windowsHide: true,
  },
);
const work = await mkdtemp(join(tmpdir(), 'lightmao-deps-'));
try {
  for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'patches'])
    await cp(path, join(work, path), { recursive: true });
  await run(
    'powershell.exe',
    [
      ...shell,
      'pnpm.cmd install --prefer-offline --prod --ignore-scripts --node-linker=hoisted --frozen-lockfile --store-dir $env:LIGHTMAO_BUILD_STORE; exit $LASTEXITCODE',
    ],
    {
      cwd: work,
      windowsHide: true,
      env: { ...process.env, CI: 'true', LIGHTMAO_BUILD_STORE: dirname(store.stdout.trim()) },
    },
  );
  await cp(runtime, app, { recursive: true });
  const exe = join(app, 'LightMao.exe');
  await rename(join(app, 'electron.exe'), exe);
  const binary = NtExecutable.from(await readFile(exe));
  const resources = NtExecutableResource.from(binary);
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  if (groups.length !== 1) throw Error('Expected one Electron icon group');
  const { icon } = await desktopIcon();
  Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    groups[0].id,
    groups[0].lang,
    icon.icons.map((item) => item.data),
  );
  resources.outputResource(binary);
  await writeFile(exe, new Uint8Array(binary.generate()));
  await rm(join(app, 'resources', 'default_app.asar'), { force: true });
  for (const logo of ['lightmao-logo-45.png', 'lightmao-logo-coral.png'])
    await cp(join('apps/web/src/assets', logo), join(app, 'resources', logo));
  await mkdir(source);
  for (const file of pkg.files) await cp(file, join(source, file), { recursive: true });
  const modules = join(work, 'node_modules');
  await cp(modules, join(source, 'node_modules'), {
    recursive: true,
    filter: (file) =>
      !['.vs', '.vscode', '.git', '.idea', '.DS_Store'].includes(basename(file)) &&
      (dirname(file) !== modules || !basename(file).startsWith('.')),
  });
  const { name, version, type, main, dependencies } = pkg;
  await writeFile(
    join(source, 'package.json'),
    JSON.stringify({ name, version, type, main, dependencies, androidPreview }),
  );
  await checkTerminalPackage(source);
  await checkBrowserPackage(source);
  await checkBundledFfmpeg(source);
  const audit = await auditPackage(source, { sourceTree: true });
  if (audit.links) throw Error('Windows archives cannot rely on symlinks');
  await auditPackage(app);
  const zip = join(output, 'LightMao-' + version + '-win32-x64.zip');
  // Use Python's ZIP writer on Windows. The runner's bsdtar crashes on this dependency tree.
  await run('python', ['-I', '-m', 'zipfile', '-c', zip, 'LightMao'], {
    cwd: output,
    windowsHide: true,
  });
  await run(
    'python',
    [
      '-I',
      '-c',
      "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); z.getinfo('LightMao/LightMao.exe'); z.getinfo('LightMao/resources/app/dist/agent/index.js'); z.getinfo('LightMao/resources/app/apps/desktop/builtin-browser.cjs'); sys.exit(z.testzip())",
      zip,
    ],
    { windowsHide: true },
  );
  await writeFile('release/latest-desktop.json', JSON.stringify({ version, exe, zip }));
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 3 });
}
