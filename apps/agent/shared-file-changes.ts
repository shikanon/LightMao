import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { projectPath, readProjectFile, writeProjectFile, projectFileDigest } from './sandbox.ts';
import { resourcePath } from './resource-leases.ts';
import { recordWorkerFileMutation } from './source-mutation.ts';

export interface FileChange {
  path: string;
  expected: string | null;
  content: string | null;
}

/** Stable machine-readable code for a delete whose pre-image changed. */
export const MODIFY_DELETE_CONFLICT = 'MODIFY_DELETE_CONFLICT';

export function modifyDeleteConflictError(path: string): Error {
  const error = new Error(
    `${MODIFY_DELETE_CONFLICT}: 删除前文件已被主 Agent 或并发任务修改，拒绝自动删除：${path}`,
  ) as Error & { code?: string };
  error.code = MODIFY_DELETE_CONFLICT;
  return error;
}

/** Recognize the conflict across the worker boundary (class identity may not survive). */
export function isModifyDeleteConflict(error: unknown): boolean {
  if (!error) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return (
    candidate.code === MODIFY_DELETE_CONFLICT ||
    (typeof candidate.message === 'string' && candidate.message.includes(MODIFY_DELETE_CONFLICT))
  );
}

async function digestOrNull(root: string, path: string): Promise<string | null> {
  try {
    return (await projectFileDigest(root, path)).sha256;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return null;
  }
}

export async function applyFileChanges(root: string, changes: FileChange[]) {
  if (
    !changes.length ||
    changes.length > 16 ||
    new Set(changes.map((c) => c.path)).size !== changes.length ||
    JSON.stringify(changes).length > 512000
  )
    throw Error('共享变更最多16个唯一文件、512KB');
  // Resolve each change against the current tree before mutating anything.
  // `alreadyDeleted` marks a delete whose target is already absent (idempotent).
  const plan = [] as { change: FileChange; mode: 'write' | 'delete' | 'alreadyDeleted' }[];
  for (const change of changes) {
    resourcePath(change.path);
    if (
      change.path.endsWith('/') ||
      (change.content !== null && Buffer.byteLength(change.content) > 128000)
    )
      throw Error('共享变更只能写入128KB内普通文件');
    const actual = await digestOrNull(root, change.path);
    if (change.content === null) {
      if (change.expected === null) throw Error('不能删除不存在的文件');
      if (actual === change.expected) plan.push({ change, mode: 'delete' });
      else if (actual === null) plan.push({ change, mode: 'alreadyDeleted' });
      else throw modifyDeleteConflictError(change.path);
    } else {
      if (actual !== change.expected) throw Error(`文件版本已变化，拒绝覆盖：${change.path}`);
      plan.push({ change, mode: 'write' });
    }
  }
  const applied: { path: string; before: string | null; after: string | null }[] = [];
  const result: { path: string; sha256: string | null }[] = [];
  try {
    for (const { change, mode } of plan) {
      if (mode === 'alreadyDeleted') {
        // Concurrent/earlier delete already removed the file: idempotent no-op.
        result.push({ path: change.path, sha256: null });
        continue;
      }
      let before: string | null = null;
      if (change.expected !== null) before = await readProjectFile(root, change.path);
      if (change.content === null) {
        // Re-check immediately before unlink to close the preflight race.
        if ((await digestOrNull(root, change.path)) !== change.expected)
          throw modifyDeleteConflictError(change.path);
        await unlink(await projectPath(root, change.path));
        recordWorkerFileMutation(root, change.path);
        applied.push({ path: change.path, before, after: null });
        result.push({ path: change.path, sha256: null });
      } else {
        await writeProjectFile(root, change.path, change.content, undefined, change.expected);
        const after = createHash('sha256').update(change.content).digest('hex');
        applied.push({ path: change.path, before, after });
        result.push({ path: change.path, sha256: after });
      }
    }
    return { applied: result };
  } catch (e) {
    // Only undo bytes we still own; never erase an unrelated writer's newer content.
    const unresolved: string[] = [];
    for (const file of applied.reverse()) {
      try {
        let current: string | null;
        try {
          current = (await projectFileDigest(root, file.path)).sha256;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          current = null;
        }
        if (current !== file.after) throw Error('已有其他修改');
        if (file.before === null) await unlink(await projectPath(root, file.path));
        else await writeProjectFile(root, file.path, file.before, undefined, file.after);
      } catch {
        unresolved.push(file.path);
      }
    }
    throw Error(
      (e instanceof Error ? e.message : '共享变更失败') +
        (unresolved.length
          ? `；以下文件需核对：${unresolved.join(', ')}`
          : '；本次已写入的文件已回滚'),
    );
  }
}
