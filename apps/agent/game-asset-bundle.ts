import { constants } from 'node:fs';
import { open, mkdir, lstat, unlink, rmdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { maxPagedProjectTextBytes, projectPath, readProjectFile } from './sandbox.ts';
import { resourcePath } from './resource-leases.ts';
import { isStaticTileSheet } from './game-asset-qa-summary.ts';
import { recordWorkerFileMutation, recordWorkerDirectoryMutation } from './source-mutation.ts';

export interface AssetBundleFile {
  path: string;
  base64: string;
  sha256: string;
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function verifyGameAssetReplacement(
  root: string,
  previousDir: string,
  replacement: { kind: unknown; usage?: unknown },
  expectedSha256?: string,
) {
  resourcePath(previousDir);
  const text = await readProjectFile(root, previousDir + '/manifest.json', undefined, maxPagedProjectTextBytes);
  if (expectedSha256 && digest(Buffer.from(text)) !== expectedSha256)
    throw Error('原素材清单SHA不匹配，未写入替代包。');
  const manifest = JSON.parse(text);
  if (manifest?.pipelineVersion !== 'game-assets-v1' || manifest.kind !== replacement.kind ||
      manifest.qa?.technicalPassed !== false)
    throw Error('replaces必须指向本工程同类型且manifest.qa.technicalPassed为false的素材包。已通过技术检查的候选只需指定新的outputDir。');
  if (!isStaticTileSheet(replacement) &&
      !isStaticTileSheet({ kind: manifest.kind, usage: manifest.config?.usage })) return {};
  if (!isStaticTileSheet(replacement) || manifest.config?.usage === 'animation' ||
      !Array.isArray(manifest.frames) || manifest.frames.length > 128 ||
      manifest.frames.some((frame: unknown) => !frame || typeof frame !== 'object' ||
        !('name' in frame) || typeof frame.name !== 'string' || !/^[A-Za-z0-9_-]{1,60}$/u.test(frame.name)))
    throw Error('替代静态素材包需要原包的完整格名与顺序');
  return { tileNames: manifest.frames.map((frame: { name: string }) => frame.name) as string[] };
}

/** Trusted worker operation: create a new, bounded asset directory. Never replace existing bytes. */
export async function commitGameAssetBundle(
  root: string,
  outputDir: string,
  files: AssetBundleFile[],
) {
  return commitBoundedBundle(root, outputDir, files, /^[a-zA-Z0-9_-]+\.(png|json|html|gd|txt)$/);
}

/** Separate trusted library import; ordinary asset callers still cannot write JS. */
export async function commitFrontendRuntimeBundle(root: string, outputDir: string, files: AssetBundleFile[]) {
  if (files.length !== 3 || !['three.mjs', 'license.txt', 'manifest.json'].every(name =>
    files.some(file => file.path === name))) throw Error('前端库文件集合不匹配');
  return commitBoundedBundle(root, outputDir, files, /^(?:three\.mjs|license\.txt|manifest\.json)$/);
}

async function commitBoundedBundle(
  root: string, outputDir: string, files: AssetBundleFile[], allowedName: RegExp,
) {
  resourcePath(outputDir);
  if (outputDir.endsWith('/') || files.length < 3 || files.length > 270)
    throw Error('素材输出须为新的目录，文件数3~270');
  let total = 0;
  const names = new Set<string>();
  const decoded = files.map((f) => {
    if (
      !allowedName.test(f.path) ||
      names.has(f.path) ||
      !/^[a-f0-9]{64}$/.test(f.sha256) ||
      f.base64.length > 24 * 1024 * 1024 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(f.base64)
    )
      throw Error('素材包文件名或数据无效');
    names.add(f.path);
    const bytes = Buffer.from(f.base64, 'base64');
    total += bytes.length;
    if (!bytes.length || total > 64 * 1024 * 1024 || digest(bytes) !== f.sha256)
      throw Error('素材包超过64MiB或字节校验失败');
    return { ...f, bytes };
  });
  if (!names.has('manifest.json')) throw Error('素材包缺少清单');
  const destination = await projectPath(root, outputDir, true);
  try {
    await mkdir(destination, { mode: 0o700 });
    recordWorkerDirectoryMutation(root, outputDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const info = await lstat(destination);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('素材目标不是普通目录');
    const entries = await readdir(destination);
    if (entries.length !== decoded.length || entries.some((name) => !names.has(name)))
      throw Error('输出目录已有不同或未完成的素材，请使用新的outputDir');
    for (const f of decoded) {
      const handle = await open(
        await projectPath(root, outputDir + '/' + f.path),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const s = await handle.stat();
        if (
          !s.isFile() ||
          s.nlink !== 1 ||
          s.size !== f.bytes.length ||
          digest(await handle.readFile()) !== f.sha256
        )
          throw Error('输出目录已有不同素材，请使用新的outputDir');
      } finally {
        await handle.close();
      }
    }
    return { outputDir, files: decoded.length, bytes: total, reused: true };
  }
  const owned: string[] = [];
  try {
    // Manifest is the commit marker and is written only after all frame/atlas bytes are durable.
    for (const f of [
      ...decoded.filter((f) => f.path !== 'manifest.json'),
      decoded.find((f) => f.path === 'manifest.json')!,
    ]) {
      const path = await projectPath(root, outputDir + '/' + f.path, true);
      const handle = await open(path, 'wx', 0o600);
      owned.push(path);
      try {
        await handle.writeFile(f.bytes);
        await handle.sync();
        recordWorkerFileMutation(root, outputDir + '/' + f.path);
      } finally {
        await handle.close();
      }
    }
    return { outputDir, files: decoded.length, bytes: total, reused: false };
  } catch (e) {
    for (const path of owned.reverse()) await unlink(path).catch(() => {});
    await rmdir(destination).then(() => recordWorkerDirectoryMutation(root, outputDir)).catch(() => {});
    throw e;
  }
}
