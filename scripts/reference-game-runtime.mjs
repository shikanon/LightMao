import { readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { FROZEN_RUNTIME_REQUIRED_FILES } from './freeze-agent-runtime.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
/** Host-only CLI selection, never a model tool, imported project or session field.
 * Check every frozen file before importing executable bytes and again at exit. */
export async function authenticateReferenceRuntime(root, expectedSha256) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 || '')) throw Error('A frozen runtime requires its explicit SHA256');
  root = await realpath(resolve(root));
  if (await readFile(join(root, 'package.json'), 'utf8') !==
    JSON.stringify({ type: 'module', private: true }) + '\n')
    throw Error('Frozen runtime module configuration changed');
  const metadata = await lstat(join(root, 'runtime-manifest.json'));
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 4 * 1024 * 1024)
    throw Error('Invalid frozen runtime manifest');
  const manifest = JSON.parse(await readFile(join(root, 'runtime-manifest.json'), 'utf8'));
  if (manifest.protocol !== 'lightmao-frozen-agent-runtime-v1' || manifest.dataCopied !== false ||
    !Array.isArray(manifest.files) || manifest.files.length > 20000 ||
    manifest.sha256 !== expectedSha256 || sha(JSON.stringify(manifest.files)) !== expectedSha256)
    throw Error('Frozen runtime manifest authentication failed');
  const paths = new Set();
  for (const file of manifest.files) {
    if (typeof file.path !== 'string' || !/^(?:dist|apps\/desktop)\//.test(file.path) ||
      file.path.includes('\\') || file.path.split('/').some(part => !part || part === '.' || part === '..') ||
      paths.has(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.bytes) || file.bytes < 0)
      throw Error('Invalid frozen runtime file identity');
    paths.add(file.path);
    const path = join(root, file.path);
    if (relative(root, await realpath(path)) !== file.path) throw Error('Frozen runtime path resolves through a link');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== file.bytes ||
      sha(await readFile(path)) !== file.sha256) throw Error('Frozen runtime bytes changed: ' + file.path);
  }
  if (FROZEN_RUNTIME_REQUIRED_FILES.some(path => !paths.has(path)))
    throw Error('Frozen runtime lacks required engine, guide or service components');
  return { protocol: manifest.protocol, root, sha256: expectedSha256, fileCount: paths.size,
    dataCopied: false, authenticatedAt: new Date().toISOString(),
    dependencies: manifest.dependencies };
}
export async function loadReferenceRuntime(root, expectedSha256) {
  if (!root) {
    const api = await import('../apps/api/server.ts');
    const agent = await import('../apps/agent/server.ts');
    const helpers = await import('../apps/agent/evaluation-runtime.ts');
    return { ...api, ...agent, ...helpers, identity: { mode: 'working-tree' } };
  }
  const identity = await authenticateReferenceRuntime(root, expectedSha256);
  const api = await import(pathToFileURL(join(identity.root, 'dist/api/server.js')).href);
  const agent = await import(pathToFileURL(join(identity.root, 'dist/agent/server.js')).href);
  const helpers = await import(pathToFileURL(join(identity.root, 'dist/agent/evaluation-runtime.js')).href);
  return { ...api, ...agent, ...helpers, identity: { mode: 'frozen-release', ...identity } };
}
