import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { IsolatedExecutor } from './isolation.ts';

/** Only these fixed Node invocations can read the shared dependency target.
 * The private symlink is not authority to grant read access to any other path. */
export function workspaceCheckTool(executor: IsolatedExecutor, root: string,
  authorize: () => Promise<string>): AgentTool {
  return {
    name: 'check_private_workspace', label: '检查私有工作区',
    description: 'Run the private project’s TypeScript compiler (--noEmit), or Node built-in tests without subprocesses. Reports exit status and bounded diagnostics. Read-only, no install or shell.',
    parameters: Type.Object({ check: Type.Union([Type.Literal('typecheck'), Type.Literal('node-test')]) },
      { additionalProperties: false }),
    execute: async (_, args, signal) => {
      const main = await authorize();
      signal?.throwIfAborted();
      const modules = join(root, 'node_modules'), readPaths: string[] = [];
      if ((await lstat(modules).catch(e => { if (e.code !== 'ENOENT') throw e; }))?.isSymbolicLink()) {
        const target = join(main, 'node_modules');
        if (await realpath(modules) !== target || await realpath(target) !== target)
          throw Error('共享依赖目录身份已变化');
        readPaths.push(target);
      }
      const check = (args as { check?: unknown })?.check;
      if (check !== 'typecheck' && check !== 'node-test') throw Error('未知私有检查');
      const proc = await executor.spawn(executor.executable, check === 'typecheck'
        ? [join(modules, 'typescript/bin/tsc'), '--noEmit', '--pretty', 'false']
        : ['--test', '--test-isolation=none'], { root, writable: false, sensitive: false, readPaths });
      const abort = () => proc.terminate(), timer = setTimeout(abort, 30_000);
      let length = 0;
      const output: Buffer[] = [];
      const consume = (chunk: Buffer) => {
        if (length < 8192) output.push(chunk.subarray(0, 8192 - length));
        length += chunk.length;
        if (length > 1024 * 1024) abort();
      };
      try {
        proc.child.stdout.on('data', consume);
        proc.child.stderr.on('data', consume);
        proc.child.stdin.end();
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        const result = await proc.done;
        signal?.throwIfAborted();
        return { content: [{ type: 'text', text: JSON.stringify({ ...result,
          output: Buffer.concat(output).toString(), truncated: length > 8192 }) }],
          details: { failed: result.code !== 0, exitCode: result.code } };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        await proc.close();
      }
    },
  };
}
