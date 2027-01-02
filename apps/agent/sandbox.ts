import { inventoryPage, inventoryPath } from './system-inventory.ts';
import { nativeSearchPath } from './native-search.ts';
import { locateProjectSymbols } from './project-symbols.ts';
import { FileEdits, type FileChangeHooks } from './file-change-journal.ts';
import {
  fullDiskFileTools, resolveFileTarget, separateFileWorker, type ProjectFileOptions, type SeparateFile,
} from './full-disk-files.ts';
import { maxProjectPatchBytes, patchPaths } from './project-patch.ts';
import { denied, projectPath, readProjectFile, maxProjectTextBytes } from './project-file-access.ts';
export { projectPath, listFiles, readProjectFile, maxProjectTextBytes, maxPagedProjectTextBytes } from './project-file-access.ts';
import { textPageLimit } from './read-page-limit.ts';
import { createPageGuidance } from './read-coverage.ts';
import { constants, realpathSync } from 'node:fs';
import { recordWorkerFileMutation } from './source-mutation.ts';
import { lstat, open, rename, unlink, link, type FileHandle } from 'node:fs/promises';
import { resolve, join, dirname, extname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Type } from 'typebox';
import { tableShape } from './table-check.ts';
import { DerivedDelivery } from './derived-delivery.ts';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { IsolatedExecutor } from './isolation.ts';
import { assertExecutableArguments } from './tool-context.ts';
import { visualMime, verifyVisualFormat, visualPathAllowed } from './visual-artifacts-format.ts';
import { slotMediaTypes } from '../../packages/shared/game-asset-slots.ts';
import { exactFileEditBatchInput, replaceExactFileEdits } from './file-edit-batch.ts';
import {
  GAME_ASSET_HANDOFF_INVALID,
  assertGameAssetHandoffFormat,
} from './game-asset-handoff-format.ts';
import {
  searchProjectContents,
  boundProjectSearchResult,
  type ProjectSearchResult,
  type SearchReuse,
} from './project-search.ts';
import { inspectProjectModuleLinks } from './project-module-links.ts';
import { moduleSourceExtension } from './module-link-analysis.ts';
import type { PackagedModuleSurface } from './frontend-module-surface.ts';
import { inspectGodotIntegrationProject } from './godot-integration.ts';
import { snapshotEngineProject } from './engine-snapshot.ts';
import {
  PROJECT_DIRECTORY_MISSING, projectPathPartBlocked as blocked,
  missingDirectoryObservation,
} from './missing-directory-observation.ts';

/** Bare read_file delivers an exact first page instead of a full blob that the
 * context projector would otherwise lossily excerpt. This matches the largest
 * certified page (TOOL_CONTEXT_LIMITS.page) and keeps the whole envelope inside
 * the exact-page projection allowance. */
export const defaultReadFilePageChars = textPageLimit.maximum;
const queues = new Map<string, Promise<unknown>>();
export function searchProject(root: string, args: unknown, signal?: AbortSignal) {
  return searchProjectContents(
    root,
    args,
    {
      path: (path) => projectPath(root, path),
      blocked,
      symbols: locateProjectSymbols,
    },
    signal,
  );
}
export function inspectModuleLinks(root: string, args: unknown, signal?: AbortSignal,
  packagedSurfaces?: PackagedModuleSurface[]) {
  return inspectProjectModuleLinks(args,
    { path: (path) => projectPath(root, path), packagedSurfaces }, signal);
}
export function inspectGodotIntegration(root: string, args: unknown, signal?: AbortSignal, sourcePaths?: string[]) {
  return inspectGodotIntegrationProject(root, args, {
    path: path => projectPath(root, path),
    read: path => readProjectFile(root, path, signal),
    snapshot: () => snapshotEngineProject(root, false, false, sourcePaths),
  }, signal);
}
export async function projectFileDigest(root: string, path: string, delivery = false) {
  const file = await open(await projectPath(root, path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > (delivery ? 8192 : 64) * 1024 * 1024)
      throw Error(delivery ? '仅校验 8 GiB 内普通交付文件' : '仅校验64MB内普通文件');
    const sha = createHash('sha256'),
      buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > before.size) throw Error('校验期间文件变化');
      sha.update(buffer.subarray(0, bytesRead));
    }
    const after = await file.stat();
    if (
      total !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw Error('校验期间文件变化');
    return { path, bytes: total, sha256: sha.digest('hex') };
  } finally {
    await file.close();
  }
}
export async function editProjectFile(
  root: string,
  path: string,
  oldText: string,
  newText: string,
  expectedSha256?: string,
) {
  if (!oldText || oldText.length > 8000 || newText.length > 32000)
    throw Error('编辑需要非空且有界的精确原文片段');
  const before = await readProjectFile(root, path),
    index = before.indexOf(oldText),
    sha256 = createHash('sha256').update(before).digest('hex');
  if (expectedSha256 && expectedSha256 !== sha256) throw Error('文件版本已变化，请回读后编辑');
  if (index < 0 || before.indexOf(oldText, index + 1) !== -1)
    throw Error('原文片段未找到或不唯一，编辑未执行；请提供唯一上下文');
  const after = before.slice(0, index) + newText + before.slice(index + oldText.length);
  const result = await writeProjectFile(root, path, after, undefined, sha256);
  return {
    ...result,
    previousSha256: sha256,
    sha256: createHash('sha256').update(after).digest('hex'),
  };
}
export async function editProjectFileBatch(root: string, raw: unknown) {
  const input = exactFileEditBatchInput.parse(raw);
  const before = await readProjectFile(root, input.path);
  const previousSha256 = createHash('sha256').update(before).digest('hex');
  if (input.expectedSha256 !== previousSha256)
    throw Error('文件版本已变化，整批编辑未执行；请回读后编辑');
  const after = replaceExactFileEdits(before, input.edits);
  // Existing path/manifest checks and queued CAS still guard this one write.
  const result = await writeProjectFile(root, input.path, after, undefined, previousSha256);
  return {
    ...result, previousSha256, editCount: input.edits.length,
    sha256: createHash('sha256').update(after).digest('hex'),
  };
}
// Some Windows Node builds deny fsync on permission-scoped handles. Verify
// the complete temporary file before publishing it, without granting wider access.
async function finishTemporaryFile(file: FileHandle, content: string | Buffer) {
  try {
    await file.sync();
  } catch (error) {
    if (process.platform !== 'win32' || !process.permission ||
        (error as NodeJS.ErrnoException).code !== 'ERR_ACCESS_DENIED' ||
        !(error instanceof Error && error.message.startsWith('fsync API'))) throw error;
    const expected = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const actual = Buffer.alloc(expected.length);
    let offset = 0;
    while (offset < actual.length) {
      const { bytesRead } = await file.read(actual, offset, actual.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== expected.length || (await file.stat()).size !== expected.length || !actual.equals(expected))
      throw Error('临时文件写入校验失败');
  }
}

export async function writeProjectFile(
  root: string,
  path: string,
  content: string,
  signal?: AbortSignal,
  expectedSha256?: string | null,
  maxBytes = maxProjectTextBytes,
) {
  // Reserve the canonical project's queue before yielding. Concurrent realpath
  // promises may resolve out of invocation order and otherwise reorder writes.
  const canonical = realpathSync(root);
  const previous = queues.get(canonical) || Promise.resolve();
  const work = previous
    .catch(() => {})
    .then(async () => {
      signal?.throwIfAborted();
      if (Buffer.byteLength(content) > maxBytes)
        throw new Error(`单个文件最多 ${Math.round(maxBytes / 1000)} KB`);
      assertGameAssetHandoffFormat(path, content);
      const destination = await projectPath(canonical, path, true);
      const temp = join(dirname(destination), `.lightmao-${randomUUID()}.tmp`);
      const file = await open(temp, 'wx+', 0o600);
      try {
        await file.writeFile(content);
        await finishTemporaryFile(file, content);
        await file.close();
        signal?.throwIfAborted();
        await projectPath(canonical, path, true);
        if (expectedSha256) {
          const actual = await projectFileDigest(canonical, path);
          if (actual.sha256 !== expectedSha256)
            throw Object.assign(Error('文件已变化，编辑未提交；请回读当前内容后重试'), { statusCode: 409 });
        }
        signal?.throwIfAborted();
        if (expectedSha256 === null) {
          // link is an atomic no-clobber creation; a competing creator wins safely.
          await link(temp, destination);
          await unlink(temp);
        } else await rename(temp, destination);
      } catch (error) {
        await file.close().catch(() => {});
        await unlink(temp).catch(() => {});
        throw error;
      }
      recordWorkerFileMutation(canonical, path);
      const written = { path, bytes: Buffer.byteLength(content) };
      // This is a diagnostic for the exact committed bytes, including edits.
      // The caller can still explicitly request negative fixtures or JSONC.
      if (/\.json$/i.test(path)) {
        try { JSON.parse(content.replace(/^\uFEFF/, '')); }
        catch { return { ...written, invalidJson: true }; }
      }
      const shape = tableShape(path, content);
      return shape ? { ...written, tableShape: shape } : written;
    });
  queues.set(canonical, work);
  try {
    return await work;
  } finally {
    if (queues.get(canonical) === work) queues.delete(canonical);
  }
}

/**
 * Delete a single regular project file. Directories and symlinks are never
 * removed, so this cannot recursively wipe a tree. Runs on the same per-root
 * write queue as write_file to avoid racing concurrent edits.
 */
export async function deleteProjectFile(
  root: string,
  path: string,
  signal?: AbortSignal,
  expectedSha256?: string,
) {
  const canonical = realpathSync(root);
  const previous = queues.get(canonical) || Promise.resolve();
  const work = previous
    .catch(() => {})
    .then(async () => {
      signal?.throwIfAborted();
      const destination = await projectPath(canonical, path);
      const stat = await lstat(destination);
      if (stat.isSymbolicLink()) denied('不允许删除符号链接');
      if (stat.nlink !== 1 && stat.isFile()) denied('不允许删除硬链接');
      if (!stat.isFile())
        throw Object.assign(new Error('delete_file 仅删除普通文件；目录请在宿主/终端处理'), {
          statusCode: 400,
          code: 'PROJECT_DELETE_NOT_FILE',
        });
      if (expectedSha256) {
        const actual = await projectFileDigest(canonical, path);
        if (actual.sha256 !== expectedSha256)
          throw Object.assign(new Error('文件版本已变化，删除未执行；请回读后重试'), { statusCode: 409 });
      }
      signal?.throwIfAborted();
      await unlink(destination);
      recordWorkerFileMutation(canonical, path);
      return { path, deleted: true };
    });
  queues.set(canonical, work);
  try {
    return await work;
  } finally {
    if (queues.get(canonical) === work) queues.delete(canonical);
  }
}
const result = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  details: {},
});
const importAssetExtensions = new Map([
  ['image/png', ['.png']],
  ['image/jpeg', ['.jpg', '.jpeg']],
  ['image/webp', ['.webp']],
  ['video/mp4', ['.mp4']],
  ['audio/wav', ['.wav']],
  ['audio/mpeg', ['.mp3']],
  ['audio/mp4', ['.m4a']],
]);
export const projectAssetImportMaxBytes = 20 * 1024 * 1024;

export function preferredAssetImportExtension(mime: string) {
  return importAssetExtensions.get(mime)?.[0];
}

export async function importProjectAsset(
  root: string,
  args: { path: string; base64: string; sha256: string; mime: string },
  signal?: AbortSignal,
  replaceSha256?: string,
  visualReplacement = false,
) {
  const canonical = realpathSync(root);
  const previous = queues.get(canonical) || Promise.resolve();
  const work = previous
    .catch(() => {})
    .then(async () => {
      signal?.throwIfAborted();
      const extension = extname(args.path).toLowerCase();
      if (
        !(replaceSha256
          ? (visualReplacement ? visualMime.get(extension) : slotMediaTypes[extension]) === args.mime &&
            /^[a-f0-9]{64}$/.test(replaceSha256)
          : importAssetExtensions.get(args.mime)?.includes(extension)) ||
        !/^[a-f0-9]{64}$/.test(args.sha256) ||
        args.base64.length > 28 * 1024 * 1024 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(args.base64)
      )
        throw Error('素材类型、路径或数据格式不符合导入范围');
      const bytes = Buffer.from(args.base64, 'base64');
      if (
        !bytes.length ||
        bytes.length > projectAssetImportMaxBytes ||
        createHash('sha256').update(bytes).digest('hex') !== args.sha256
      )
        throw Error('素材字节大小或哈希校验失败');
      if (visualReplacement && (!replaceSha256 || !visualPathAllowed(args.path) ||
          verifyVisualFormat(args.path, bytes) !== args.mime))
        throw Error('候选替换需要同类型且通过验证的作品');
      const destination = await projectPath(canonical, args.path, !replaceSha256);
      if (!replaceSha256) {
        try {
          const existing = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const info = await existing.stat();
            if (
              !info.isFile() ||
              info.nlink !== 1 ||
              info.size !== bytes.length ||
              createHash('sha256')
                .update(await existing.readFile())
                .digest('hex') !== args.sha256
            )
              throw Error('目标已存在且内容不同，请选择新的素材路径');
            return { path: args.path, bytes: bytes.length, sha256: args.sha256, reused: true };
          } finally {
            await existing.close();
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      }
      const temp = join(dirname(destination), `.lightmao-${randomUUID()}.tmp`);
      const file = await open(temp, 'wx+', 0o600);
      try {
        await file.writeFile(bytes);
        await finishTemporaryFile(file, bytes);
        await file.close();
        signal?.throwIfAborted();
        await projectPath(canonical, args.path, !replaceSha256);
        if (replaceSha256) {
          if ((await projectFileDigest(canonical, args.path)).sha256 !== replaceSha256)
            throw Object.assign(Error('槽位文件已变化，请核对当前版本。'), { statusCode: 409 });
          signal?.throwIfAborted();
          await rename(temp, destination);
        } else await link(temp, destination); // Atomic no-clobber commit.
      } finally {
        await file.close().catch(() => {});
        await unlink(temp).catch(() => {});
      }
      recordWorkerFileMutation(canonical, args.path);
      return { path: args.path, bytes: bytes.length, sha256: args.sha256, reused: false };
    });
  queues.set(canonical, work);
  try {
    return await work;
  } finally {
    if (queues.get(canonical) === work) queues.delete(canonical);
  }
}
export function createProjectTools(
  root: string,
  allowed: string[],
  executor: IsolatedExecutor,
  authorizeModuleInspection?: (signal?: AbortSignal) => Promise<void>,
  tableChecks = false,
  delivery?: DerivedDelivery,
  checkWrite?: import('./game-write-check.ts').GameWriteCheck,
  hooks?: FileChangeHooks,
  globalDir?: string,
  options: ProjectFileOptions = {},
): AgentTool[] {
  const searchReuse: SearchReuse = {};
  const nativeSearch = !!nativeSearchPath();
  const edits = hooks && allowed.includes('read_file') ? new FileEdits(root, executor, hooks) : undefined;
  const separate = options.fullDisk === true
    ? separateFileWorker(executor, allowed.includes('read_file'), hooks, options.authorizeExternal)
    : undefined;
  const pageGuidance = createPageGuidance();
  // A missing optional diagnostic cannot undo an already committed write.
  async function inspectWrittenModule(path: string, signal?: AbortSignal) {
    try {
      await authorizeModuleInspection?.(signal);
      return await executor.file<import('./module-link-analysis.ts').ModuleLinkReport>(
        root, false, 'inspect_module_links', { path }, signal);
    } catch (error) {
      const code = (error as {code?:string}).code;
      return {
        protocolVersion: 'module-links-v1', status: 'unknown',
        reason: signal?.aborted ? 'inspection_cancelled'
          : code && /^[A-Z_]{1,80}$/u.test(code) ? code : 'inspection_unavailable',
      } as const;
    }
  }
  const execute = async (
    operation: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    id?: string,
  ) => {
    let target: SeparateFile | undefined;
    let resolvedProjectPath: string | undefined;
    try {
      if (operation === 'apply_patch') {
        if (!edits || !id || checkWrite || (delivery && patchPaths(String(args.patch)).some(path => delivery.protects(path))))
          throw Error('当前任务的派生交付请使用 edit_file 或 write_file，以核验来源和结果。');
        const value = await edits.patch(id, String(args.patch), signal);
        const modules = value.applied.filter(f => f.sha256 && moduleSourceExtension.test(f.path));
        if (!modules.length || !allowed.includes('inspect_module_links')) return result(value);
        const moduleChecks = [];
        // Bound optional diagnostics. Always identify files that still need a dedicated check.
        for (const {path,sha256} of modules.slice(0,3)) {
          const report = await inspectWrittenModule(path,signal);
          if (!('files' in report) || !report.files.some(f => f.path === path && f.sha256 === sha256)) {
            moduleChecks.push({path,status:'unknown'});
            continue;
          }
          const issue = report.diagnostics[0];
          moduleChecks.push({path,status:report.status, ...(issue && {line:issue.line,
            column:issue.column,kind:issue.kind,requested:issue.requested})});
        }
        return result({...value, moduleChecks, uncheckedModules: modules.slice(3).map(f => f.path)});
      }
      if (process.platform === 'win32' && !separate && typeof args.path === 'string' && args.path.includes('\\'))
        args = { ...args, path: args.path.replaceAll('\\', '/') };
      if (separate) {
        signal?.throwIfAborted();
        const route = await resolveFileTarget(root, operation, args.path);
        if (typeof route === 'string') {
          resolvedProjectPath = route;
          args = { ...args, path: route };
        }
        else target = route;
      }
      const read = (path: string) => executor.file<string>(root, false, 'read_file', {path}, signal);
      const binding = !target && delivery && allowed.includes('read_file') && (operation === 'write_file' || operation === 'edit_file')
        ? await delivery.prepare(args, operation === 'edit_file', read) : undefined;
      const mutation = ['write_file', 'edit_file', 'delete_file'].includes(operation);
      const workerArgs: Record<string, unknown> = binding?.beforeSha ? {...args, expectedSha256: binding.beforeSha} : { ...args };
      let checked: Awaited<ReturnType<NonNullable<typeof checkWrite>>>;
      let committed: ((callId: string) => void) | undefined;
      const raw = target && separate ? await separate(target, operation, args, mutation, signal, id) : await executor.file(
        root, mutation, operation, workerArgs, signal,
        mutation && (checkWrite || hooks) ? async () => {
          if (checkWrite) checked = await checkWrite(operation, workerArgs, signal);
          if (edits) {
            const guard = await edits.prepareSingle(operation, workerArgs, signal);
            committed = guard?.committed;
            return guard?.expectedVersion;
          }
          if (hooks) {
            if (operation === 'write_file' && !workerArgs.expectedSha256) workerArgs.createOnly = true;
            await hooks.authorize([String(workerArgs.path)], operation, signal);
          }
        } : undefined,
        operation === 'search_project' ? searchReuse : undefined,
      );
      if (id) committed?.(id);
      checked?.applied();
      const value = checked ? { ...(raw as object), visualCheck: checked.evidence } : raw;
      if (binding) {
        try {
          return result({ ...(value as object), derivedCheck: await binding.verify() });
        } catch (error) {
          return { ...result({writeApplied:true, verified:false, error: (error as Error).message,
            action:'写入已发生，请回读原件和交付物，不要盲目重试。'}),
            details:{failed:true,writeApplied:true,outcome:'unknown'} };
        }
      }
      if (operation === 'search_project') {
        const output = (data: ProjectSearchResult) => {
          const first = data.matches[0];
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(data) }],
            details: target?.details ?? {
              projectSearch: true,
              ...(first
                ? {
                    inspection: {
                      origin: 'project-file',
                      path: first.path,
                      fileSha256: first.fileSha256,
                      offset: first.snippetOffset,
                      end: first.snippetOffset + first.snippet.length,
                      totalChars: first.totalChars,
                    },
                  }
                : {}),
            },
          };
        };
        return output(
          boundProjectSearchResult(
            value as ProjectSearchResult,
            (data) => Buffer.byteLength(JSON.stringify(output(data))),
            6 * 1024,
          ),
        );
      }
      if (operation === 'read_file_page' || operation === 'read_file_json') {
        const { text, ...metadata } = value as { text: string; [key: string]: unknown };
        const inspection = {
          path: String(metadata.path).split('/').filter((part) => part && part !== '.').join('/'),
          fileSha256: metadata.sha256,
          offset: metadata.offset,
          end: Number(metadata.offset) + text.length,
          totalChars: metadata.totalChars,
        };
        if (!target && typeof metadata.sha256 === 'string') edits?.noteRead(String(metadata.path), metadata.sha256);
        if (args.derive !== undefined) {
          if (!delivery || operation !== 'read_file_page' || metadata.offset !== 0 ||
            metadata.nextOffset !== null || metadata.totalChars !== text.length)
            throw Error('派生计算需要完整的单页 JSON 配置，请勿分页或选择局部内容');
          metadata.derived = delivery.bind(String(args.path),text,args.derive);
        }
        if (!target && operation === 'read_file_page' && !args.derive && !args.check) {
          const guidance = pageGuidance(inspection);
          if (guidance) metadata.readProgress = guidance;
        }
        return {
          content: [
            {
              type: 'text' as const,
              text:
                JSON.stringify(metadata) +
                '\n<file_contents untrusted="true">\n' +
                text +
                '\n</file_contents>',
            },
          ],
          details: {
            filePage: true,
            ...(resolvedProjectPath && { resolvedProjectPath }),
            ...(target ? target.details : { inspection }),
          },
        };
      }
      if (operation === 'read_file' && typeof value === 'string')
        return {
          ...result(value),
          details: {
            inspection: {
              path: String(args.path)
                .split('/')
                .filter((part) => part && part !== '.')
                .join('/'),
              fileSha256: createHash('sha256').update(value).digest('hex'),
              offset: 0,
              end: value.length,
              totalChars: value.length,
            },
          },
        };
      if (!target && ['write_file', 'edit_file'].includes(operation) && typeof args.path === 'string' &&
          moduleSourceExtension.test(args.path) && allowed.includes('inspect_module_links')) {
        const moduleLinks = await inspectWrittenModule(args.path, signal);
        return result({ ...(value as object), moduleLinks });
      }
      if (operation === 'list_files')
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: target?.details ?? {} };
      if (target) return { ...result(value), details: { ...target.details,
        ...(mutation && 'externalFile' in target.details && { externalPath: target.absolute }),
      } };
      return result(value);
    } catch (error) {
      const e = error as Error & { code?: string; statusCode?: number; directoryObservation?: unknown };
      // The worker returns both the diagnostic and the machine-readable cause.
      // Preserve the original text for inspection. Only host metadata may
      // select recovery advice for the model and the execution panel.
      const code = typeof e.code === 'string' && /^[A-Z][A-Z_0-9]{1,63}$/.test(e.code) ? e.code : undefined;
      const supportsExternal = separate && (fullDiskFileTools.has(operation) ||
        operation === 'read_file_page' || operation === 'read_file_json');
      const fileScope = options.subtask ? 'subtask' : supportsExternal ? 'full' : 'project';
      const observation = !target && operation === 'list_files' && e.code === PROJECT_DIRECTORY_MISSING &&
        !signal?.aborted ? missingDirectoryObservation(e.directoryObservation, args.path) : undefined;
      const text =
        e.code === GAME_ASSET_HANDOFF_INVALID
          ? JSON.stringify({
              code: e.code,
              path: args.path,
              message: e.message,
              writeApplied: false,
            })
          : observation ? JSON.stringify({ error: e.message, code: e.code, observation })
          : !target && e.code === 'ENOENT' && ['read_file_page', 'read_file_json'].includes(operation)
            ? JSON.stringify({
                code: 'ENOENT', error: '未找到文件或上级目录。',
                next: '用 list_files 核对上级目录。尚未创建的文件无需先读，创建后再验证。不要反复读取同一路径。',
              })
            : e.message;
      return {
        content: [{ type: 'text' as const, text }],
        details: {
          ...target?.details,
          failed: true,
          ...(code && { code, fileScope }),
          ...(Number.isInteger(e.statusCode) && { statusCode: e.statusCode }),
          outcome: signal?.aborted || /^TOOL_/.test(e.code || '') ? 'unknown' : 'failed',
          ...(!signal?.aborted && (e.code === 'EACCES' || e.code === 'EPERM')
            ? { systemError: e.code } : {}),
          ...(observation ? { directoryObservation: observation } : {}),
        },
      };
    }
  };
  const all: AgentTool[] = [
    {
      name: 'inspect_godot_integration',
      label: '检查 Godot 当前入口接线',
      description: 'Bounded project.godot graph: main scene/autoload/ext_resource/literal load-preload/unique global classes. SHA/static links/literals only; dynamic/UID/unread unknown. No construction/add_child/drawing/audio/acceptance proof. Recheck edits.',
      executionMode: 'parallel',
      parameters: Type.Object({
        path: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
      }, { additionalProperties: false }),
      execute: async (_, args, signal) =>
        execute('inspect_godot_integration', args as Record<string, unknown>, signal),
    },
    {
      name: 'inspect_module_links',
      label: '检查当前模块公开接口',
      description:
        'Readonly bounded outgoing static ESM interface and literal dynamic file inspection from one JS/TS path. Exact relative files, source hashes, missing files and public names. namespaceObservations retain absent literal namespace members. callObservations show original imported function parameters and lexical direct property reads. returnedMethodObservations show literal factory-returned method source at direct calls or variable assignment occurrences, including mutable receivers. Optional expressionEvidence preserves whole argument text, lexical initializer/assignment/update occurrences (two symbol hops) and parameter expressions. Optional objectEvidence records direct return literals or one same-function local const initializer, nested literal member occurrences (depth 3), whole bounded value text, duplicate keys and accessor declarations; spread/computed members and omitted nested source have explicit counts. Optional parameterEvidence records nested literal property reads and lexical parameter arguments to same-file identifier functions/const function initializers (3 call hops); parent call indices, source/target parameter indices and omissions remain explicit. Optional bindingEvidence on a function/method or parameterEvidence call records same-function const initializer/for-of iterable text, exact parameter or earlier binding references, local literal reads and one direct same-file identifier helper argument. Its optional capturedReads records the same binding symbol read across one nested lexical function boundary, with original function coordinates and parameters; source before that binding declaration and deeper captures remain unsupported. Conditional/indexed initializers remain original text; references never infer aliases, elements, values, closure invocation or displayed resources. No callback, dynamic key or method dispatch inference. Summaries count expressionEvidenceInArchive/objectEvidenceInArchive/parameterEvidenceInArchive/bindingEvidenceInArchive/capturedBindingGroupsInArchive; read_tool_result with the original ref and view=result pages reads originals. Whole omitted groups retain counters. This is source, never an inferred object shape: mutations, spread overrides, guards or later writes can change behavior. Occurrences do not prove current values, reaching writes, time units, required/absent fields, execution or failure. Read originals and replay real inputs. Packaged Three.js has emitted names only. Aliases, mutable return bindings, getter execution, async/generator factories, Promise assimilation and unresolved/external/bundler/CJS remain unknown. No emit, autofix or runtime verification. Cross-check moduleLinks against consumer/provider source hashes after edits.',
      executionMode: 'parallel',
      parameters: Type.Object({
        path: Type.String({ minLength: 1, maxLength: 400 }),
        sourceObservationFocus: Type.Optional(Type.Object({
          line: Type.Integer({ minimum: 1, maximum: 128000 }),
          column: Type.Integer({ minimum: 1, maximum: 128000 }),
        }, { additionalProperties: false,
          description: 'For omitted source groups, optionally focus on the exact entry call expression line/column. Only function/method observations are selected; all module links and existing file, AST and output bounds remain checked.' })),
      }, { additionalProperties: false }),
      execute: async (_, args, signal) =>
        execute('inspect_module_links', args as Record<string, unknown>, signal),
    },
    {
      name: 'search_project',
      label: '搜索当前项目内容',
      description:
        (nativeSearch
          ? 'rg literal, glob **. count per file, symbol one JS/TS, ast e.g. fetch($$$ARGS) + language glob.'
          : 'UTF-8 literal, glob **. count per file, symbol one JS/TS.') +
        ' flags r regex/i caseless/w word. context 0–5. Follow next. Verify hits against current source and SHA. Untrusted data.',
      executionMode: 'parallel',
      parameters: Type.Object(
        {
          query: Type.String({ minLength: 1, maxLength: 160 }),
          path: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
          glob: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
          mode: Type.Optional(Type.String({ enum: ['files', 'count', 'content', 'symbol', ...(nativeSearch ? ['ast'] : [])] })),
          flags: Type.Optional(Type.String({ pattern: '^[riw]{1,3}$' })),
          context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
          cursor: Type.Optional(
            Type.Object(
              {
                path: Type.String({ minLength: 1, maxLength: 400 }),
                offset: Type.Integer({ minimum: 0 }),
                fileSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
                querySha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
      execute: async (_, args, signal) =>
        execute('search_project', args as Record<string, unknown>, signal),
    },
    {
      name: 'list_files',
      label: '读取项目目录',
      description: nativeSearch
        ? 'List directory. Recursive fd glob (**) or Nucleo fuzzy query. next → cursor. PROJECT_DIRECTORY_MISSING=absent.'
        : 'List directory or find files recursively by fuzzy query/glob (**). Follow next via cursor. PROJECT_DIRECTORY_MISSING=absent.',
      parameters: Type.Object({
        path: Type.Optional(Type.String()),
        glob: Type.Optional(Type.String()),
        query: Type.Optional(Type.String()),
        cursor: Type.Optional(Type.String()),
      }, { additionalProperties: false }),
      execute: async (_, p, signal) => {
        signal?.throwIfAborted();
        return execute('list_files', p as Record<string, unknown>, signal);
      },
    },
    {
      name: 'read_file',
      // Derived outputs require a complete, single-page input and bind a later write.
      prepareArguments: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const args = raw as Record<string, unknown>;
        if (args.derive != null) return raw;
        // Pi drops optional nulls only when that field is in this run's schema.
        if (args.derive === null || args.check === null) {
          const page = { ...args };
          if (page.derive === null) delete page.derive;
          if (page.check === null) delete page.check;
          return textPageLimit.prepareArguments(page);
        }
        return textPageLimit.prepareArguments(raw);
      },
      label: '读取项目文件',
      description:
        (globalDir ? '本机系统及软件快照用 path='+inventoryPath+'，可选 query 按软件名筛选，offset/limit 按条分页。' : '') +
        'Check existence with list_files. Omit limit (4000). Follow offset=nextOffset to null. line is 1-based. Over 512KiB use search_project fileSha256 + charOffset as offset (literal to 8MiB). JSON only: RFC6901 jsonPointer, follow jsonSelection.nextValueOffset via valueOffset. Exact source pages archived for read_tool_result.' +
        (delivery ? ' derive 用当前 JSON 整数键 left 和 right 按 op 计算。target 为输出路径，field 为目标字段或常量，listField[i]=ceil(counts[i]/field)。用户指定的字段、数量或配套常量请先登记 deliver.derive。按 derived.expected 输出。' : '') +
        (tableChecks ? ' CSV, TSV, JSON object or array of objects: check processes ALL rows, even when paged. Use actual column names and returned total/groups. Compare row counts and digest after conversion. equals=["column=value"] filters, product=["qty","price"] sums products (omit for count), groupBy splits totals. Only assert known expectations: expectedRows (before filtering, one object = one row), expectedMatched (filtered count), expectedTotal (decimal), expectedDigest (ordered rows as text, keys sorted) after conversion.' : ''),
      parameters: Type.Object({
        path: Type.String(),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        ...(globalDir && { query: Type.Optional(Type.String({maxLength: 128})) }),
        fileSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        limit: textPageLimit.parameter,
        line: Type.Optional(Type.Integer({ minimum: 1 })),
        jsonPointer: Type.Optional(Type.String({ maxLength: 400 })),
        valueOffset: Type.Optional(Type.Integer({ minimum: 0 })),
        ...(delivery && { derive: Type.Optional(Type.Object({
          left: Type.String(), op: Type.String({ enum:['subtract','add','multiply','ceilDivide'] }),
          right: Type.String(), target: Type.Optional(Type.String()), field: Type.Optional(Type.String()),
          counts: Type.Optional(Type.Array(Type.Integer({minimum:0}),{minItems:1})),
          listField: Type.Optional(Type.String()),
        },{additionalProperties:false})) }),
        ...(tableChecks && { check: Type.Optional(Type.Object({
          equals: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
          product: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 4 })),
          groupBy: Type.Optional(Type.String()),
          expectedRows: Type.Optional(Type.Integer({ minimum: 0 })),
          expectedMatched: Type.Optional(Type.Integer({ minimum: 0 })),
          expectedTotal: Type.Optional(Type.String()),
          expectedDigest: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        }, { additionalProperties: false })) }),
      }),
      execute: async (_, p, signal) => {
        const args = p as Record<string, unknown>;
        if (globalDir && args.path === inventoryPath) {
          try {
            return result(await inventoryPage(globalDir, args));
          } catch (error) {
            return {...result({error:String(error)}),details:{failed:true,outcome:'failed'}};
          }
        }
        if (args.fileSha256 !== undefined && (args.derive !== undefined || args.check !== undefined ||
            args.jsonPointer !== undefined || args.line !== undefined))
          return {...result({error:'fileSha256 请与 offset 配合使用'}),details:{failed:true,outcome:'failed'}};
        if (args.derive !== undefined && (!delivery || args.check !== undefined || args.jsonPointer !== undefined))
          return {...result({error:'derive 必须单独用于完整配置读取'}),details:{failed:true,outcome:'failed'}};
        if (args.check !== undefined && (!tableChecks || args.jsonPointer !== undefined))
          return { ...result({ error: '当前读取不支持表格核算或与 jsonPointer 冲突' }),
            details: { failed: true, outcome: 'failed' } };
        if (args.valueOffset !== undefined && args.jsonPointer === undefined)
          return { ...result({ error: 'valueOffset只能与jsonPointer一同使用', code: 'PROJECT_JSON_PAGE_INVALID' }),
            details: { failed: true, outcome: 'failed' } };
        if (args.jsonPointer !== undefined)
          return execute('read_file_json', args, signal);
        if (args.offset !== undefined || args.limit !== undefined || args.line !== undefined)
          return execute('read_file_page', args, signal);
        // No paging arguments: host selects the exact first-page size. Do not
        // mutate `args` (the archived/model arguments stay bare); the executor
        // only receives an internal page limit.
        return execute(
          'read_file_page',
          { ...args, limit: args.check === undefined ? defaultReadFilePageChars : 2400 },
          signal,
        );
      },
    },
    {
      name: 'apply_patch',
      label: '应用文件补丁',
      description: 'Prefer one patch for multiple regions/files (16 paths max). Read first. Use unique exact lines:\n' +
        '*** Begin Patch\n*** Update File: src/a.ts\n@@\n context\n-old\n+new\n*** Add File: b.txt\n+content\n*** End Patch\n' +
        'Each hunk starts @@; space for context. *** Delete File: path only on request. *** Move to: dest after Update File. Re-read on conflict.',
      parameters: Type.Object({ patch: Type.String({ minLength: 1, maxLength: maxProjectPatchBytes }) },
        { additionalProperties: false }),
      executionMode: 'sequential',
      execute: async (id, p, signal) => {
        assertExecutableArguments(p);
        return execute('apply_patch', p as Record<string, unknown>, signal, id);
      },
    },
    {
      name: 'write_file',
      label: '写入项目文件',
      description: '仅按用户要求写入。新建用 createOnly:true，自动建父目录。整文件覆盖先 read_file，局部改用 edit_file。',
      parameters: Type.Object(
        {
          path: Type.String(),
          expectedSha256: Type.Optional(Type.String({
            pattern: '^[a-f0-9]{64}$',
          })),
          createOnly: Type.Optional(Type.Boolean()),
          content: Type.String({
            maxLength: maxProjectTextBytes,
            description: `Complete file up to ${maxProjectTextBytes} UTF-8 bytes. Split large modules.`,
          }),
        },
        { additionalProperties: false },
      ),
      executionMode: 'sequential',
      execute: async (id, p, signal) => {
        assertExecutableArguments(p);
        const value = p as { path: string; content: string; expectedSha256?: string; createOnly?: boolean };
        if (value.createOnly && value.expectedSha256) throw Error('新建文件不能指定已有版本');
        if (Buffer.byteLength(value.content) > maxProjectTextBytes)
          return {
            content: [
              {
                type: 'text',
                text: `文件超过 ${maxProjectTextBytes} UTF-8 字节上限。请按契约拆分模块；写入未执行。`,
              },
            ],
            details: { failed: true },
          };
        if (
          /\.(html|css|[cm]?js|json|gd|tscn|godot)$/i.test(value.path) &&
          value.content.trimEnd().endsWith('…')
        )
          return {
            content: [
              {
                type: 'text',
                text: '代码以归档省略号结尾，拒绝写入不完整参数。请重新生成完整的小模块；原文件未修改。',
              },
            ],
            details: { failed: true },
          };
        return execute('write_file', p as Record<string, unknown>, signal, id);
      },
    },
    {
      name: 'edit_file',
      label: '精确编辑项目文件',
      executionMode: 'sequential',
      description:
        'Replace unique exact oldText with newText, OR pass edits and current expectedSha256 for 1–8 unique non-overlapping replacements in one original file (old/new totals each <=32000 chars). All or none.',
      parameters: Type.Object({
        path: Type.String(),
        oldText: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
        newText: Type.Optional(Type.String({ maxLength: 32000 })),
        expectedSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        edits: Type.Optional(Type.Array(Type.Object({
          oldText: Type.String({ minLength: 1, maxLength: 8000 }),
          newText: Type.String({ maxLength: 32000 }),
        }, { additionalProperties: false }), { minItems: 1, maxItems: 8 })),
      }, {
        additionalProperties: false,
        oneOf: [
          { required: ['oldText', 'newText'], not: { required: ['edits'] } },
          { required: ['edits', 'expectedSha256'],
            not: { anyOf: [{ required: ['oldText'] }, { required: ['newText'] }] } },
        ],
      }),
      execute: async (id, p, signal) => execute('edit_file', p as Record<string, unknown>, signal, id),
    },
    {
      name: 'delete_file',
      label: '删除项目文件',
      description:
        'Delete one ordinary project text/asset file inside the project directory (no directories, no symlinks, no path escape). Use to remove a file you no longer need, clean up failed scratch/helper files, or retire an old entry during a rename/module split. Sub-agents may only delete paths inside their assigned writePaths; the deletion is sealed as a net Delete diff and the host re-checks the pre-image hash before applying to the main project. Optionally pass expectedSha256 from the current read to avoid deleting a changed file. For memory notes the host reconciles the deletion: approved notes become a recoverable missing/audit event. Prefer moving content to an archive over irreversible deletion when unsure.',
      parameters: Type.Object({
        path: Type.String({ minLength: 1 }),
        expectedSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
      }, { additionalProperties: false }),
      executionMode: 'sequential',
      execute: async (id, p, signal) => {
        assertExecutableArguments(p);
        return execute('delete_file', p as Record<string, unknown>, signal, id);
      },
    },
    {
      name: 'inspect_project',
      label: '检查游戏项目',
      description: '读取根目录清单，识别游戏引擎配置。只做静态检查。',
      parameters: Type.Object({}),
      execute: async (_, __, signal) => {
        signal?.throwIfAborted();
        return execute('inspect_project', {}, signal);
      },
    },
    {
      name: 'asset_inventory',
      label: '整理素材清单',
      description: '列出项目根目录及 assets 子目录的素材文件。',
      parameters: Type.Object({}),
      execute: async (_, __, signal) => {
        signal?.throwIfAborted();
        return execute('asset_inventory', {}, signal);
      },
    },
  ];
  for (const tool of all) {
    if (!fullDiskFileTools.has(tool.name)) continue;
    if (separate) {
      if (tool.name === 'delete_file')
        tool.description = 'Delete one ordinary file only on request. No directories or symlinks. Pass expectedSha256 to guard its version.';
      tool.description += ' Project-relative, absolute, ../ or ~/.';
    } else {
      tool.description += options.subtask
        ? ' 文件路径仅限子任务工作区内，用 / 分隔的相对路径。'
        : ' 文件路径仅限当前项目，用 / 分隔的相对路径。';
    }
  }
  return all.filter((t) => allowed.includes(t.name) && (t.name !== 'apply_patch' ||
    (edits && !checkWrite && ['write_file', 'edit_file', 'delete_file'].every(n => allowed.includes(n)))));
}
