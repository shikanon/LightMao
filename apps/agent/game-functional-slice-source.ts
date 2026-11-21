import { createHash } from 'node:crypto';
import { engineSnapshotLimits, type EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { resourcePath } from './resource-leases.ts';
import { GameFunctionalSliceSourceError } from './game-functional-slice-refusal.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const hash = /^[a-f0-9]{64}$/u;
const nativeFilePath = (path: string) => {
  if (!path || path.length > 400 || /[\\\u0000-\u001f\u007f]/u.test(path)) return false;
  try {
    return path.split('/').every(part => !!part &&
      (part === '.gdignore' || resourcePath(part) === part));
  } catch { return false; }
};
function must(v: unknown, reason: string): asserts v {
  if (!v) throw new GameFunctionalSliceSourceError(reason);
}
/** All files from the native fingerprint, including non-runtime documents.
 * Exclusions are not interpreted as proof that missing files are irrelevant. */
export function assertCompleteFunctionalSliceSource(source: EngineSnapshot) {
  must(source && Array.isArray(source.files) && hash.test(source.sha256) &&
    source.files.length <= engineSnapshotLimits.files &&
    source.excludedCount === 0 && Array.isArray(source.excluded) && !source.excluded.length &&
    source.files.every((file, index) => file && typeof file.path === 'string' &&
      nativeFilePath(file.path) && hash.test(file.sha256) &&
      Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= engineSnapshotLimits.file &&
      (!index || source.files[index - 1].path < file.path)) &&
    Number.isSafeInteger(source.totalBytes) && source.totalBytes >= 0 &&
    source.totalBytes <= engineSnapshotLimits.bytes &&
    source.totalBytes === source.files.reduce((sum, file) => sum + file.bytes, 0) &&
    digest(source.files) === source.sha256,
  '切片证据需要可认证的完整原生文件索引；缺失或省略文件不能成为相同源码证明。');
}

/** Host-only read boundary. The caller authenticates project access and pins
 * original Goal/Task/contract/dependency/environment records in its fence.
 * No cache, model-authored packet, recovery or acceptance authority is used. */
export async function withStableFunctionalSliceSource<T>(input: {
  executor: Pick<IsolatedExecutor, 'file' | 'fileSourceBoundary'>;
  root: string;
  expectedSourceSha256: string;
  signal?: AbortSignal;
  assertRecordsCurrent: () => void;
  read: (source: Readonly<EngineSnapshot>) => Promise<T>;
}) {
  const { executor, root, signal } = input;
  signal?.throwIfAborted();
  input.assertRecordsCurrent();
  must(hash.test(input.expectedSourceSha256), '切片证据缺少实际原源码SHA。');
  const activity = executor.fileSourceBoundary(root);
  must(activity.inFlight === 0, '切片证据读取前已有源码写入未结算。');
  const before = await executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, signal);
  assertCompleteFunctionalSliceSource(before);
  if (before.sha256 !== input.expectedSourceSha256)
    throw new GameFunctionalSliceSourceError('切片证据所选源码与实际完整索引不符。', {
      expectedSourceSha256: input.expectedSourceSha256,
      observedSourceSha256: before.sha256,
    });
  input.assertRecordsCurrent();
  const value = await input.read(structuredClone(before));
  signal?.throwIfAborted();
  const after = await executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, signal);
  assertCompleteFunctionalSliceSource(after);
  if (after.sha256 !== input.expectedSourceSha256)
    throw new GameFunctionalSliceSourceError('切片证据读取期间完整源码或原生写入活动发生变化。', {
      expectedSourceSha256: input.expectedSourceSha256,
      observedSourceSha256: after.sha256,
    });
  const finalActivity = executor.fileSourceBoundary(root);
  must(digest(before) === digest(after) && digest(activity) === digest(finalActivity) &&
    finalActivity.inFlight === 0, '切片证据读取期间完整源码或原生写入活动发生变化。');
  signal?.throwIfAborted();
  input.assertRecordsCurrent();
  return { value, source: { before, after, activity },
    grantsPermissions: false as const, grantsAcceptance: false as const };
}
