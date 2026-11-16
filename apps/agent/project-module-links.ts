import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  analyzeModuleSnapshots, moduleDependencies, moduleLinkLimits, moduleSourceExtension,
  relativeModulePath, type ModuleLinkIssue, type ModuleSnapshot,
} from './module-link-analysis.ts';
import {
  packagedModuleSurfaceSchema, packagedModuleLimits,
  type PackagedModuleSurface, type VerifiedPackagedModule,
} from './frontend-module-surface.ts';

export const moduleLinkInput = z.object({
  path: z.string().min(1).max(400).refine((value) =>
    moduleSourceExtension.test(value) && !/[\\\u0000-\u001f\u007f]/u.test(value)),
  sourceObservationFocus:z.object({
    line:z.number().int().positive().max(moduleLinkLimits.fileBytes),
    column:z.number().int().positive().max(moduleLinkLimits.fileBytes),
  }).strict().optional(),
}).strict();
type Stat = Awaited<ReturnType<typeof lstat>>;
const same = (a: Stat, b: Stat) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const fail = (message: string, code = 'PROJECT_MODULE_SOURCE_CHANGED'): never => {
  throw Object.assign(Error(message), { code });
};

/** The caller supplies read_file's project path policy; no filesystem fallback. */
export async function inspectProjectModuleLinks(
  raw: unknown, policy: { path: (path: string) => Promise<string>;
    packagedSurfaces?: PackagedModuleSurface[] }, signal?: AbortSignal,
) {
  const args = moduleLinkInput.parse(raw);
  signal?.throwIfAborted();
  // Validate the original entry before normalization (../ must not disappear).
  await policy.path(args.path);
  const entry = args.path.split('/').filter((part) => part && part !== '.').join('/');
  const checks = new Map<string, Stat>(), missing = new Set<string>();
  const files: ModuleSnapshot[] = [], issues: ModuleLinkIssue[] = [];
  const catalogue = (policy.packagedSurfaces ?? []).map(s => packagedModuleSurfaceSchema.parse(s));
  if (catalogue.length > packagedModuleLimits.files) throw Error('发行索引超过预算');
  const packaged: VerifiedPackagedModule[] = [];
  const queue = [entry], visited = new Set<string>();
  const dependencyBudget = { nodes: 0, limited: false };
  let bytes = 0, links = 0;
  async function ancestry(path: string) {
    const parts = path.split('/');
    for (let count = 0; count < parts.length; count++) {
      const parent = count ? parts.slice(0, count).join('/') : '.';
      if (checks.has(parent)) continue;
      const destination = await policy.path(parent);
      const stat = await lstat(destination);
      if (!stat.isDirectory()) fail('模块目录不是普通目录');
      checks.set(parent, stat);
    }
  }
  await ancestry(entry);
  while (queue.length) {
    signal?.throwIfAborted();
    const path = queue.shift()!;
    if (visited.has(path)) continue;
    visited.add(path);
    if (files.length + packaged.length >= moduleLinkLimits.files) {
      issues.push({ path, reason: 'file_budget' });
      continue;
    }
    let file;
    try {
      const destination = await policy.path(path);
      await ancestry(path);
      const before = await lstat(destination);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
        fail('模块检查仅允许单链接普通文件', 'PROJECT_MODULE_FILE_FORBIDDEN');
      const candidates = catalogue.filter(s => s.bytes === before.size);
      if (candidates.length && packaged.length < packagedModuleLimits.files &&
        packaged.reduce((n, f) => n + f.bytes, 0) + before.size <= packagedModuleLimits.bytes) {
        file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
        if (!same(before, await file.stat())) fail('读取前发行模块已被替换');
        const hash = createHash('sha256'), buffer = Buffer.alloc(65536);
        let count = 0;
        while (count <= before.size) {
          signal?.throwIfAborted();
          const read = await file.read(buffer, 0, Math.min(buffer.length, before.size + 1 - count), count);
          if (!read.bytesRead) break;
          count += read.bytesRead; hash.update(buffer.subarray(0, read.bytesRead));
        }
        if (count !== before.size || !same(before, await file.stat())) fail('读取期间发行模块变化');
        const actualSha256 = hash.digest('hex');
        const matched = candidates.find(s => s.sha256 === actualSha256);
        checks.set(path, before);
        await file.close(); file = undefined;
        if (matched) {
          packaged.push({ ...matched, path });
          continue;
        }
        issues.push({ path, reason: 'packaged_surface_bytes_mismatch' });
      }
      if (before.size > moduleLinkLimits.fileBytes || bytes + before.size > moduleLinkLimits.sourceBytes) {
        issues.push({ path, reason: before.size > moduleLinkLimits.fileBytes ? 'file_byte_budget' : 'source_byte_budget' });
        checks.set(path, before);
        continue;
      }
      file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!same(before, await file.stat())) fail('读取前模块已被替换');
      const buffer = Buffer.alloc(before.size + 1);
      let count = 0;
      while (count < buffer.length) {
        signal?.throwIfAborted();
        const read = await file.read(buffer, count, buffer.length - count, count);
        if (!read.bytesRead) break;
        count += read.bytesRead;
      }
      if (count !== before.size || !same(before, await file.stat())) fail('读取期间模块内容变化');
      const data = buffer.subarray(0, count);
      if (data.includes(0)) fail('模块不是UTF-8文本', 'PROJECT_MODULE_TEXT_INVALID');
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
      catch { fail('模块不是有效UTF-8文本', 'PROJECT_MODULE_TEXT_INVALID'); }
      checks.set(path, before);
      bytes += count;
      files.push({ path, text: text!, bytes: count,
        sha256: createHash('sha256').update(data).digest('hex') });
      const dependencies = moduleDependencies({ path, text: text! }, dependencyBudget);
      if (dependencyBudget.limited) issues.push({ path, reason: 'ast_node_budget' });
      for (const specifier of dependencies) {
        if (++links > moduleLinkLimits.links) {
          issues.push({ path, reason: 'link_budget' });
          break;
        }
        const target = relativeModulePath(path, specifier);
        if (!target) {
          if ((specifier.startsWith('./') || specifier.startsWith('../')) &&
              !/[\\\u0000-\u001f\u007f?#]/u.test(specifier))
            fail('相对模块路径超出许可范围', 'PROJECT_PATH_FORBIDDEN');
          continue;
        }
        // Check protected/symlink paths even when their extension is unsupported.
        try { await policy.path(target); }
        catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
        }
        if (!moduleSourceExtension.test(target)) continue;
        queue.push(target);
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      if (path === entry) throw error;
      missing.add(path);
      issues.push({ path, reason: 'missing_relative_file' });
    } finally { await file?.close(); }
  }
  if (!files.some((file) => file.path === entry) && !packaged.some(f => f.path === entry))
    fail('入口未在预算内读取；请指定更小模块', 'PROJECT_MODULE_ENTRY_UNREAD');
  signal?.throwIfAborted();
  const result = analyzeModuleSnapshots(entry, files, issues, packaged,args.sourceObservationFocus);
  // Validate both present and absent paths after synchronous analysis.
  for (const [path, before] of checks) {
    signal?.throwIfAborted();
    let after;
    try { after = await lstat(await policy.path(path)); }
    catch { fail('检查结束时模块或目录已变化'); }
    if (!same(before, after!)) fail('检查结束时模块或目录已变化');
  }
  for (const path of missing) {
    signal?.throwIfAborted();
    try {
      await lstat(await policy.path(path));
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') continue;
      throw error;
    }
    fail('检查期间原先缺失的模块已出现');
  }
  return result;
}
