import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink, lstat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { Download } from 'playwright-core';
import { ComputerError } from './target.ts';

const allowed =
  /^\.(?:pdf|txt|md|json|csv|tsv|docx|xlsx|pptx|zip|png|jpe?g|gif|webp|avif|heic|mp4|mov|webm|m4v|mp3|m4a|wav|ogg|flac)$/i;
const unsafe = /[\p{Cc}\p{Cf}\\/:?*<>"|]/u;

export function downloadName(name: string) {
  if (
    !name ||
    name !== name.trim() ||
    name.startsWith('.') ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./iu.test(name) ||
    unsafe.test(name) ||
    Buffer.byteLength(name) > 240 ||
    !allowed.test(extname(name))
  )
    throw new ComputerError('文件名或类型不支持。仅保存常用文档、图片、音视频和 ZIP 文件。');
  return name;
}

// Only inspect the exact file chosen by the user. Never inventory Downloads.
export async function verifyFile(path: string, since: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const name = downloadName(basename(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    if (
      !initial.isFile() ||
      !initial.size ||
      initial.nlink !== 1 ||
      initial.birthtimeMs < since - 1500 ||
      initial.size > 2 ** 31
    )
      throw new ComputerError('无法确认这是本次新下载的完整文件，请手动检查。');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    const after = await lstat(path);
    if (
      bytes !== initial.size ||
      initial.size !== after.size ||
      initial.mtimeMs !== after.mtimeMs ||
      after.dev !== initial.dev ||
      after.ino !== initial.ino ||
      after.nlink !== 1
    )
      throw new ComputerError('文件仍在变化，请等待浏览器完成下载后核对。');
    return { name, bytes, sha256: hash.digest('hex'), extension: extname(name).toLowerCase() };
  } finally {
    await file.close();
  }
}

// A browser-provided name is only a suggestion. Publish a complete file without
// overwriting existing files, including a link created while the dialog was open.
export async function saveDownload(
  download: Download,
  choose: (name: string) => Promise<string | undefined>,
  signal: AbortSignal,
) {
  const timeout = AbortSignal.timeout(60000);
  const abort = AbortSignal.any([timeout, signal]);
  const cancel = () => {
    void download.cancel().catch(() => {});
  };
  abort.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const name = downloadName(download.suggestedFilename());
    const source = await download.path().catch(() => {
      throw new ComputerError('浏览器没有完成下载。请检查文件大小和站点限制，不要重复提交。');
    });
    abort.throwIfAborted();
    abort.removeEventListener('abort', cancel);
    const info = await lstat(source);
    if (!info.isFile() || !info.size || info.size > 64 * 1024 * 1024)
      throw new ComputerError('独立网页下载仅接受非空且不超过 64 MiB 的文件。');
    const path = await choose(name);
    signal.throwIfAborted();
    if (!path) throw new ComputerError('已取消保存，未写入所选目录。');
    if (extname(downloadName(basename(path))).toLowerCase() !== extname(name).toLowerCase())
      throw new ComputerError('保存文件时请保留原扩展名。');
    const since = Date.now();
    const stage = join(dirname(path), '.lightmao-' + randomUUID() + '.part');
    const file = await open(stage, 'wx', 0o600);
    try {
      const bytes = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await file.writeFile(bytes.createReadStream({ autoClose: false }), { signal });
      } finally {
        await bytes.close();
      }
      if ((await file.stat()).size !== info.size) throw new ComputerError('下载不完整。');
      signal.throwIfAborted();
      await link(stage, path).catch((e) => {
        if (e.code === 'EEXIST') throw new ComputerError('所选文件已存在，没有覆盖原文件。');
        throw e;
      });
    } finally {
      await file.close();
      await unlink(stage);
    }
    return await verifyFile(path, since, signal);
  } finally {
    abort.removeEventListener('abort', cancel);
    await download.cancel().catch(() => {});
    await download.delete().catch(() => {});
  }
}
