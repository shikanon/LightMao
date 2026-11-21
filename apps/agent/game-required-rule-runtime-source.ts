import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { IsolatedExecutor } from './isolation.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { verifiedArtifactBytes } from './engine-files.ts';
import { assertCompleteFunctionalSliceSource } from './game-functional-slice-source.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

/** Uses the existing read-only native snapshot worker and its existing limits.
 * All indexed files, including binary assets and non-runtime documents, enter
 * the packet. Scratch paths never enter a model request. No source is evaluated,
 * selected by an import, filtered by extension, fetched or modified here. */
export async function collectRequiredRuleRuntimeSource(executor: IsolatedExecutor,
  root: string, expected: Readonly<EngineSnapshot>, signal?: AbortSignal) {
  assertCompleteFunctionalSliceSource(expected);
  signal?.throwIfAborted();
  must((await executor.ready()).available, '完整运行源码读取缺少原生只读沙箱');
  const worker = await readFile(resolve(import.meta.dirname, '../../dist/runtime/file-worker.cjs'));
  const proc = await executor.spawn(executor.executable, [], {
    root, writable: false, sensitive: false,
  }, { source: worker, extension: 'cjs' });
  let stdout = Buffer.alloc(0), exceeded = false, timedOut = false;
  const abort = () => proc.terminate();
  const timer = setTimeout(() => { timedOut = true; abort(); }, 15000);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  proc.child.stdout.on('data', (chunk: Buffer) => {
    // Same default as IsolatedExecutor.runJSON, never raised for this reader.
    if (stdout.length + chunk.length > 1024 * 1024) { exceeded = true; abort(); }
    else stdout = Buffer.concat([stdout, chunk]);
  });
  proc.child.stderr.resume();
  proc.child.stdin.on('error', () => {});
  proc.child.stdin.end(JSON.stringify({ root, operation: 'snapshot_web', args: {} }));
  try {
    const done = await proc.done;
    signal?.throwIfAborted();
    must(done.code === 0 && !exceeded && !timedOut, '完整运行源码原生采集未完成；未省略文件');
    const response = JSON.parse(stdout.toString('utf8'));
    must(response.ok, '完整运行源码原生采集失败；未省略文件');
    const snapshot = response.value as EngineSnapshot;
    assertCompleteFunctionalSliceSource(snapshot);
    must(JSON.stringify(snapshot) === JSON.stringify(expected), '运行源码采集不属于原完整执行版本');
    const files = [];
    for (const file of snapshot.files) {
      signal?.throwIfAborted();
      const bytes = await verifiedArtifactBytes(join(proc.scratch, 'project', file.path), file);
      const text = bytes.toString('utf8');
      files.push({ ...file, encoding: 'base64' as const, data: bytes.toString('base64'),
        // Optional convenience only; base64 always retains the complete bytes.
        ...(Buffer.from(text, 'utf8').equals(bytes) ? { utf8Text: text } : {}) });
    }
    signal?.throwIfAborted();
    return { protocol: 'lightmao-required-rule-runtime-source-v1' as const,
      snapshot, workerSha256: sha(worker), files, completeIndexedBytes: true as const,
      excludedFiles: 0, sourceSemantics: 'unverified' as const,
      grantsAcceptance: false as const, grantsPermissions: false as const };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    await proc.close();
  }
}
