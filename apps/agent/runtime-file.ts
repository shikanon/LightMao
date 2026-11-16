import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** Publish complete immutable bytes before making their shared hash path
 * visible. The exclusive hard link also works across executor processes. */
export async function publishRuntimeFile(folder: string, source: Buffer) {
  const hash = createHash('sha256').update(source).digest('hex');
  const path = join(folder, `${hash}.cjs`);
  const check = async () => {
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    if (createHash('sha256').update(bytes).digest('hex') !== hash)
      throw Object.assign(new Error('工具运行文件校验失败'), {
        code: 'SANDBOX_UNAVAILABLE',
        statusCode: 503,
      });
    return true;
  };
  if (await check()) return path;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temporary = join(folder, `.runtime-${hash}-${randomUUID()}.tmp`);
  let created = false;
  try {
    const file = await open(temporary, 'wx', 0o600);
    created = true;
    try {
      await file.writeFile(source);
    } finally {
      await file.close();
    }
    try {
      // A concurrent publisher can win, but nobody can see our partially
      // written temporary file at the final path and no existing file is replaced.
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    if (created) await rm(temporary, { force: true });
  }
  if (!(await check()))
    throw Object.assign(new Error('工具运行文件发布后不存在'), {
      code: 'SANDBOX_UNAVAILABLE',
      statusCode: 503,
    });
  return path;
}
