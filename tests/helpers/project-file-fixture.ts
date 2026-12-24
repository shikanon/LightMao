import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { IsolatedExecutor, type IsolatedProcess } from '../../apps/agent/isolation.ts';

// The native sandbox is macOS-only. On other hosts exercise the actual file
// and snapshot workers on disposable test data. Never launch arbitrary tools.
export async function useProjectFiles(t: TestContext, directory: string) {
  if (process.platform === 'darwin') return;
  const base = await realpath(directory);
  const workers = await Promise.all(
    ['file-worker.cjs', 'read-worker.cjs', 'read-regex-worker.cjs', 'project-fingerprint-worker.cjs'].map(async (name) => {
      const path = resolve(import.meta.dirname, '../../dist/runtime', name);
      return { path, source: await readFile(path) };
    }),
  );

  // Keep native readiness checks for everything else, especially Goal reviews.
  const operation = new AsyncLocalStorage<string>();
  const { file, ready } = IsolatedExecutor.prototype;
  t.mock.method(
    IsolatedExecutor.prototype,
    'file',
    function (this: IsolatedExecutor, ...args: Parameters<typeof file>) {
      return operation.run(args[2], () => file.apply(this, args));
    },
  );
  t.mock.method(IsolatedExecutor.prototype, 'ready', function (this: IsolatedExecutor) {
    return operation.getStore()
      ? Promise.resolve({ ...this.status, available: true })
      : ready.call(this);
  });
  t.mock.getter(IsolatedExecutor.prototype, 'executable', () => process.execPath);
  t.mock.method(
    IsolatedExecutor.prototype,
    'spawn',
    async function (
      ...[, args, policy, module]: Parameters<IsolatedExecutor['spawn']>
    ): Promise<IsolatedProcess> {
      const worker = workers.find((w) => module?.source.equals(w.source));
      assert(worker && module?.extension === 'cjs' && !args.length);
      const folder = await realpath(policy.root);
      const path = relative(base, folder);
      assert(path && !isAbsolute(path) && !path.startsWith('..'));
      // Node 24 blocks fsync under --permission. Only the test's private Pi
      // workspace needs durable writes, never a user-supplied project.
      if (policy.writable) {
        assert.equal(operation.getStore(), 'write_file');
        assert.match(path, /^agent[\\/]collaboration[\\/][\w-]+[\\/][\w-]+[\\/]project$/);
      }
      const scratch = await mkdtemp(join(base, 'scratch-'));
      const flags = policy.writable
        ? []
        : [
            '--permission',
            '--allow-fs-read=' + worker.path,
            '--allow-fs-read=' + folder,
            '--allow-fs-read=' + scratch,
            '--allow-fs-write=' + scratch,
          ];
      const child = spawn(process.execPath, [...flags, worker.path], {
        cwd: folder,
        env: { TMPDIR: scratch },
        windowsHide: true,
      });
      const done: IsolatedProcess['done'] = new Promise((accept, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => accept({ code, signal }));
      });
      return {
        child,
        scratch,
        done,
        terminate: () => child.kill(),
        close: () => rm(scratch, { recursive: true, force: true }),
      };
    },
  );
}
