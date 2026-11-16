import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resourcePath } from './resource-leases.ts';
import { commitFrontendRuntimeBundle, type AssetBundleFile } from './game-asset-bundle.ts';
import { packagedModuleSurfaceSchema } from './frontend-module-surface.ts';

export const frontendEngineInput = z.object({
  engine: z.literal('threejs'),
  outputDir: z.string().min(1).max(300).refine(path => !path.endsWith('/')),
}).strict();
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function readRegular(path: string, limit: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > limit)
      throw Error('前端引擎发行文件无效');
    return await handle.readFile();
  } finally { await handle.close(); }
}
export async function readFrontendEnginePackage() {
  const packaged = resolve(import.meta.dirname, '../../dist/runtime/frontend/threejs');
  const bytes = await readRegular(resolve(packaged, 'manifest.json'), 65536);
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.protocol !== 'lightmao-frontend-runtime-v1' || manifest.engine !== 'threejs' ||
    manifest.version !== '0.187.0' || manifest.entry !== 'three.mjs' ||
    !Array.isArray(manifest.files) || manifest.files.length !== 2)
    throw Error('前端引擎发行清单不匹配');
  const files: AssetBundleFile[] = [];
  for (const name of ['three.mjs', 'license.txt']) {
    const file = manifest.files.find((f: { path?: string }) => f.path === name);
    const data = await readRegular(resolve(packaged, name), 4 * 1024 * 1024);
    if (!file || data.length !== file.bytes || digest(data) !== file.sha256)
      throw Error('前端引擎发行字节不匹配');
    files.push({ path: name, base64: data.toString('base64'), sha256: digest(data) });
  }
  if (manifest.surface !== undefined) {
    const surface = packagedModuleSurfaceSchema.parse(manifest.surface);
    const entry = manifest.files.find((f: { path: string }) => f.path === manifest.entry);
    if (surface.sha256 !== entry.sha256 || surface.bytes !== entry.bytes)
      throw Error('前端引擎导出索引不是当前发行字节');
  }
  files.push({ path: 'manifest.json', base64: bytes.toString('base64'), sha256: digest(bytes) });
  return { manifest, files };
}
/** Host-owned catalogue only. Legacy releases without a surface keep their
 * previous unknown coverage. No project path is accepted here. */
export async function readPackagedFrontendSurfaces() {
  const { manifest } = await readFrontendEnginePackage();
  return manifest.surface === undefined ? [] : [packagedModuleSurfaceSchema.parse(manifest.surface)];
}
/** Private worker operation. Only host-packaged library bytes reach this API. */
export async function installFrontendEngine(root: string, raw: unknown, files: AssetBundleFile[]) {
  const input = frontendEngineInput.parse(raw);
  resourcePath(input.outputDir);
  return commitFrontendRuntimeBundle(root, input.outputDir, files);
}
