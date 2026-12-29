import { access, constants, opendir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { visualPathAllowed } from '../visual-artifacts-format.ts';
import { ComputerError } from './target.ts';

export class UploadError extends ComputerError {}

export async function uploadFiles(paths: string[], o: { root: string; fullAccess?: boolean },
  directory = false, signal?: AbortSignal) {
  if (directory && paths.length !== 1) throw new UploadError('目录上传请指定一个目录。', 'UPLOAD_DIRECTORY');
  const root = await realpath(o.root);
  return Promise.all(
    paths.map(async (input, index) => {
      if (input === '[已隐藏]')
        throw new UploadError('请从项目或用户消息获取原文件路径，不能使用历史占位符。');
      const name = /^~[\\/]/.test(input) ? join(homedir(), input.slice(2)) : input;
      const check = (file: string) => {
        const local = relative(root, file);
        if (!o.fullAccess && (isAbsolute(local) || !visualPathAllowed(local.split(sep).join('/'))))
          throw new UploadError(
            '当前权限只可选择项目内已授权的文件。请核对文件位置或使用本人接管。',
          );
      };
      try {
        const path = resolve(root, name);
        check(path);
        const source = await realpath(path);
        check(source);
        const info = await stat(source);
        if (directory) {
          if (!info.isDirectory()) throw new UploadError('directory 必须是目录。', 'UPLOAD_DIRECTORY');
          // Chromium expands directory inputs recursively. Check the same scope
          // as ordinary file selection, before touching the chooser.
          const pending = [source];
          let count = 0;
          while (pending.length) {
            signal?.throwIfAborted();
            const parent = pending.pop()!;
            for await (const entry of await opendir(parent)) {
              signal?.throwIfAborted();
              const child = join(parent, entry.name);
              check(child);
              if (entry.isDirectory()) pending.push(child);
              else if (entry.isFile()) { await access(child, constants.R_OK); count++; }
              else throw new UploadError('目录含链接或特殊文件，请先选择只含普通文件的目录。', 'UPLOAD_DIRECTORY');
            }
          }
          if (!count) throw new UploadError('目录为空，请核对后再选择。', 'UPLOAD_EMPTY_DIRECTORY');
        } else if (!info.isFile())
          throw new UploadError('请选择普通文件。上传文件夹时使用 directory。');
        await access(source, constants.R_OK);
        return source;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof UploadError) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        throw new UploadError(
          '第 ' +
            (index + 1) +
            ' 个文件读取失败（' +
            (code || 'FILE_READ') +
            '），未发送。请核对文件路径与读取权限。',
          code || 'FILE_READ',
        );
      }
    }),
  );
}
