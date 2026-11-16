import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
  constants,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BROWSER_RUNTIME_FILES } from '../packages/shared/browser-runtime-assets.ts';
export const FROZEN_RUNTIME_REQUIRED_FILES = [...Object.values(BROWSER_RUNTIME_FILES), 'dist/agent/index.js',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/agent/evaluation-runtime.js',
  'dist/runtime/frontend/threejs/manifest.json', 'dist/runtime/frontend/threejs/three.mjs',
  'dist/runtime/frontend/threejs/license.txt', 'dist/runtime/web-guidance/provenance.json',
  'dist/runtime/web-guidance/skills/modern-web-guidance/modern-web.mjs',
  'dist/runtime/web-guidance/skills/modern-web-guidance/search.mjs'];

/** Framework-only copy for isolated evaluation. Never copy databases,
 * credentials, project files, sessions, caches or existing generated media. */
export function freezeAgentRuntime(sourceRoot, targetRoot) {
  sourceRoot = resolve(sourceRoot);
  targetRoot = resolve(targetRoot);
  const relativeTarget = relative(sourceRoot, targetRoot).split(sep).join('/');
  if (/^(?:dist|apps\/desktop)(?:\/|$)/.test(relativeTarget))
    throw Error('Target may not be inside copied runtime inputs');
  if (existsSync(targetRoot))
    throw Error('Target already exists; do not overwrite or reuse a prior evaluation runtime');
  const required = FROZEN_RUNTIME_REQUIRED_FILES;
  for (const path of required) {
    const stat = lstatSync(join(sourceRoot, path));
    if (!stat.isFile() || stat.isSymbolicLink())
      throw Error('Missing regular runtime component: ' + path);
  }
  if (!lstatSync(join(sourceRoot, 'node_modules')).isDirectory())
    throw Error('Framework dependencies are unavailable');
  mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  const files = [];
  function copy(path) {
    const from = join(sourceRoot, path),
      to = join(targetRoot, path),
      stat = lstatSync(from);
    if (stat.isSymbolicLink()) throw Error('Runtime input may not be a symlink: ' + path);
    if (stat.isDirectory()) {
      mkdirSync(to, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(from).sort()) copy(join(path, name));
    } else if (stat.isFile()) {
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      const bytes = readFileSync(to),
        sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== createHash('sha256').update(readFileSync(from)).digest('hex'))
        throw Error('Runtime input changed during copy');
      files.push({ path, bytes: bytes.length, sha256 });
    } else throw Error('Runtime input is not a regular file: ' + path);
  }
  copy('dist');
  copy('apps/desktop');
  files.sort((a, b) => a.path.localeCompare(b.path));
  writeFileSync(
    join(targetRoot, 'package.json'),
    JSON.stringify({ type: 'module', private: true }) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  symlinkSync(join(sourceRoot, 'node_modules'), join(targetRoot, 'node_modules'), 'dir');
  const value = {
    protocol: 'lightmao-frozen-agent-runtime-v1',
    files,
    sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    dataCopied: false,
    dependencies: 'framework dependencies only, shared via node_modules',
    nativeSmokeRequired: true,
  };
  writeFileSync(join(targetRoot, 'runtime-manifest.json'), JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  return value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target)
    throw Error('Usage: node scripts/freeze-agent-runtime.mjs SOURCE_ROOT NEW_TARGET');
  const value = freezeAgentRuntime(source, target);
  console.log(
    JSON.stringify({
      target: resolve(target),
      files: value.files.length,
      sha256: value.sha256,
      nativeSmokeRequired: true,
    }),
  );
}
