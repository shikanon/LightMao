import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';

// A renderer can only replace another renderer with the same desktop/agent ABI.
// Hash sources rather than OS-specific bundles. Include uncommitted local builds.
// --cached still lists files removed from the working tree before staging.
// Account for those deletions without masking unexpected read errors.
const deleted = new Set(execFileSync('git', ['ls-files', '-z', '--deleted'], {
  encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
}).split('\0'));
const inputs = execFileSync(
  'git',
  [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    'apps/desktop',
    'apps/agent',
    'apps/plugins',
    'packages',
    'native',
    'patches',
    'examples',
    'scripts/build*.mjs',
    'scripts/package-desktop.mjs',
    'scripts/package-windows.mjs',
    'scripts/desktop-runtime-id.mjs',
    'scripts/desktop-icon.mjs',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
  ],
  { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
)
  .split('\0')
  .filter(name => name && !deleted.has(name))
  .sort();
const { version, ...pkg } = JSON.parse(await readFile('package.json', 'utf8'));
const hash = createHash('sha256').update(JSON.stringify(pkg));
for (const name of inputs) {
  const bytes = await readFile(name);
  const content = bytes.includes(0) ? bytes : bytes.toString('utf8').replace(/\r\n/g, '\n');
  hash.update('\0' + name + '\0').update(createHash('sha256').update(content).digest());
}
await writeFile('dist/web/runtime.json', JSON.stringify({ version, runtime: hash.digest('hex') }));
