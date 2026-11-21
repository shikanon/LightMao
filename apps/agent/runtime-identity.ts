import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_RUNTIME_FILES } from './browser-runtime.ts';

type IdentityStatus = 'verified' | 'missing' | 'unreadable' | 'unstable' | 'excluded' | 'symlink';
export type RuntimeComponentIdentity = Readonly<{ status: IdentityStatus; sha256?: string }>;
export interface RuntimeIdentity {
  readonly format: 'lightmao-host-runtime-v1';
  /** Use this startup digest as GoalObserver.runtimeVersion, never recompute per turn. */
  readonly version: string;
  readonly components: {
    readonly entry: RuntimeComponentIdentity;
    readonly sources: Readonly<Record<string, RuntimeComponentIdentity>>;
    readonly workers: Readonly<Record<string, RuntimeComponentIdentity>>;
    readonly binaries: Readonly<Record<string, RuntimeComponentIdentity>>;
  };
}
export interface RuntimeFingerprintOptions {
  /** The actual loaded server entry, supplied by the host (not the active project). */
  entryFile?: string;
  /** Explicit trusted runtime-code roots. Never pass user project or data directories. */
  sourceRoots?: readonly string[];
  /** Known executable files only; no execution, PATH lookup, or recursive app scan. */
  binaries?: Readonly<Record<string, string | undefined>>;
}
const codeExtensions = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const skippedDirectories = new Set([
  'docs',
  'node_modules',
  'tests',
  'test',
  'fixtures',
  'coverage',
  'projects',
  'assets',
]);
const secretName = (name: string) =>
  name.startsWith('.') || /\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(name);
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identity = (status: IdentityStatus, sha256?: string): RuntimeComponentIdentity =>
  Object.freeze({ status, ...(sha256 ? { sha256 } : {}) });
const sameFile = (a: Awaited<ReturnType<typeof lstat>>, b: Awaited<ReturnType<typeof lstat>>) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;
const ioState = (error: unknown): RuntimeComponentIdentity =>
  identity((error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable');

async function hashFile(
  path: string | undefined,
  binary = false,
  fixedRuntimePage = false,
): Promise<RuntimeComponentIdentity> {
  if (!path) return identity('missing');
  const name = basename(path);
  if (
    secretName(name) ||
    (!binary && !fixedRuntimePage && !codeExtensions.has(extname(name).toLowerCase())) ||
    (binary &&
      (/^(?:credentials?|secrets?)(?:[._-]|$)/i.test(name) ||
        /\.(?:json|ya?ml|md|txt|env)$/i.test(name)))
  )
    return identity('excluded');
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // A host-provided executable may be a conventional symlink. Code tree links
    // are never followed into a project, data directory, or external checkout.
    const target = binary ? await realpath(path) : path;
    const before = await lstat(target);
    if (before.isSymbolicLink()) return identity('symlink');
    if (!before.isFile()) return identity('unreadable');
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await handle.stat();
    if (!sameFile(before, opened)) return identity('unstable');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    const current = await lstat(target);
    if (!sameFile(before, after) || !sameFile(before, current)) return identity('unstable');
    return identity('verified', hash.digest('hex'));
  } catch (error) {
    return ioState(error);
  } finally {
    await handle?.close();
  }
}

async function hashCodeTree(root: string): Promise<RuntimeComponentIdentity> {
  if (secretName(basename(root)) || skippedDirectories.has(basename(root)))
    return identity('excluded');
  const files: [string, RuntimeComponentIdentity][] = [];
  const stamps: [string, Awaited<ReturnType<typeof lstat>>][] = [];
  const walk = async (
    directory: string,
    prefix: string,
  ): Promise<RuntimeComponentIdentity | undefined> => {
    try {
      const before = await lstat(directory);
      if (before.isSymbolicLink()) return identity('symlink');
      if (!before.isDirectory()) return identity('unreadable');
      stamps.push([directory, before]);
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (secretName(entry.name)) continue;
        const relative = prefix + entry.name;
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          files.push([relative, identity('symlink')]);
        } else if (entry.isDirectory() && !skippedDirectories.has(entry.name)) {
          const state = await walk(path, relative + '/');
          if (state) files.push([relative + '/', state]);
        } else if (entry.isFile() && codeExtensions.has(extname(entry.name).toLowerCase())) {
          const stat = await lstat(path);
          files.push([relative, await hashFile(path)]);
          stamps.push([path, stat]);
        }
      }
      return undefined;
    } catch (error) {
      return ioState(error);
    }
  };
  const rootState = await walk(root, '');
  if (rootState) return rootState;
  // Reject a mixed snapshot if already-hashed code or a traversed directory
  // changed while the startup inventory was being collected.
  for (const [path, before] of stamps) {
    try {
      if (!sameFile(before, await lstat(path))) return identity('unstable', sha(files));
    } catch {
      return identity('unstable', sha(files));
    }
  }
  const uncertain = files.find(([, component]) => component.status !== 'verified');
  return identity(uncertain?.[1].status || 'verified', sha(files));
}

const workerPaths = {
  ...BROWSER_RUNTIME_FILES,
  fileWorker: 'dist/runtime/file-worker.cjs',
  projectFingerprintWorker: 'dist/runtime/project-fingerprint-worker.cjs',
  goalSupervisor: 'dist/runtime/goal-supervisor-worker.cjs',
  isolationBroker: 'dist/agent/isolation-broker.js',
  engineWorker: 'dist/agent/engine-worker.js',
  gameAssets: 'dist/plugins/game-assets.cjs',
  desktopPreload: 'apps/desktop/preload.cjs',
  frontendLibrary: 'dist/runtime/frontend/threejs/three.mjs',
  frontendManifest: 'dist/runtime/frontend/threejs/manifest.json',
  webGuidanceCli: 'dist/runtime/web-guidance/skills/modern-web-guidance/modern-web.mjs',
  webGuidanceSearch: 'dist/runtime/web-guidance/skills/modern-web-guidance/search.mjs',
  webGuidanceManifest: 'dist/runtime/web-guidance/provenance.json',
} as const;

function installationRoot(entryFile: string) {
  const directory = dirname(entryFile),
    parent = dirname(directory);
  return basename(directory) === 'agent' && ['apps', 'dist'].includes(basename(parent))
    ? dirname(parent)
    : undefined;
}

/** Read-only startup identity. Retain the returned value for the entire loaded service lifetime. */
export async function fingerprintRuntime(
  options: RuntimeFingerprintOptions = {},
): Promise<RuntimeIdentity> {
  const entryFile = resolve(options.entryFile || fileURLToPath(import.meta.url));
  const root = installationRoot(entryFile);
  const roots = [
    ...new Set(
      options.sourceRoots?.map((path) => resolve(path)) ||
        (root && basename(dirname(dirname(entryFile))) === 'apps'
          ? [join(root, 'apps/agent'), join(root, 'packages/shared')]
          : []),
    ),
  ].sort();
  const binaries = { node: process.execPath, ...options.binaries };
  for (const label of Object.keys(binaries))
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(label))
      throw Error('Runtime binary labels must be short logical names');
  const [entry, sources, workers, executableHashes] = await Promise.all([
    hashFile(entryFile),
    Promise.all(
      roots.map(async (path, index) => [`code${index}`, await hashCodeTree(path)] as const),
    ),
    Promise.all(
      Object.entries(workerPaths).map(
        async ([label, path]) =>
          [
            label,
            root
              ? await hashFile(
                  join(root, path),
                  false,
                  path === BROWSER_RUNTIME_FILES.playtestAudioPage || path === BROWSER_RUNTIME_FILES.playtestVideoPage ||
                    path === workerPaths.frontendManifest || path === workerPaths.webGuidanceManifest,
                )
              : identity('missing'),
          ] as const,
      ),
    ),
    Promise.all(
      Object.entries(binaries)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(async ([label, path]) => [label, await hashFile(path, true)] as const),
    ),
  ]);
  const components = Object.freeze({
    entry,
    sources: Object.freeze(Object.fromEntries(sources)),
    workers: Object.freeze(Object.fromEntries(workers)),
    binaries: Object.freeze(Object.fromEntries(executableHashes)),
  });
  return Object.freeze({
    format: 'lightmao-host-runtime-v1',
    version: sha({
      format: 'lightmao-host-runtime-v1',
      components,
      abi: {
        node: process.versions.node,
        electron: process.versions.electron || null,
        platform: process.platform,
        arch: process.arch,
      },
    }),
    components,
  });
}
