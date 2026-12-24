import { createHash } from 'node:crypto';
import fuzzysort from 'fuzzysort';
import { z } from 'zod';
import { listFiles } from './project-file-access.ts';
import { validProjectGlob, matchesProjectPath } from './project-glob.ts';

export const directoryInput = z
  .object({
    path: z.string().min(1).max(400).default('.'),
    glob: z.string().min(1).max(80).refine(validProjectGlob).optional(),
    query: z.string().trim().min(1).max(160).optional(),
    cursor: z
      .string()
      .regex(/^[a-f0-9]{64}:\d{1,7}$/)
      .optional(),
  })
  .strict();

export async function listDirectoryPage(root: string, raw: unknown, signal?: AbortSignal) {
  const { path, query, glob, cursor } = directoryInput.parse(raw);
  const recursive = !!(query || glob);
  const rows: { name: string; type: string }[] = [];
  let partial = false;
  let scanned = 0;
  const visit = async (prefix: string, depth: number) => {
    const entries = await listFiles(root, prefix ? path + '/' + prefix : path, signal);
    for (const entry of entries) {
      if (recursive && ++scanned > 50000) {
        partial = true;
        return;
      }
      const name = prefix ? prefix + '/' + entry.name : entry.name;
      if (name.length > 400 || /[\\\u0000-\u001f\u007f]/.test(name)) {
        partial = true;
        continue;
      }
      if (recursive && entry.type === 'directory') {
        if (depth < 24) await visit(name, depth + 1);
        else partial = true;
      } else if (!glob || matchesProjectPath(name, glob)) rows.push({ name, type: entry.type });
    }
  };
  await visit('', 0);
  const ranked = query ? fuzzysort.go(query, rows, { key: 'name' }).map((r) => r.obj) : rows;
  return directoryPage({ path, query, glob, cursor }, ranked, partial);
}

export function directoryPage(
  { path, query, glob, cursor }: z.infer<typeof directoryInput>,
  ranked: { name: string; type: string }[],
  partial: boolean,
) {
  const recursive = !!(query || glob);
  // Preserve the original small, single-directory response.
  if (
    !recursive &&
    !cursor &&
    !partial &&
    ranked.length <= 150 &&
    JSON.stringify(ranked).length <= 1500
  )
    return ranked;
  const signature = createHash('sha256')
    .update(JSON.stringify([path, query, glob, partial, ranked]))
    .digest('hex');
  const offset = cursor ? Number(cursor.split(':')[1]) : 0;
  if (cursor && (!cursor.startsWith(signature + ':') || !offset || offset >= ranked.length))
    throw Object.assign(Error('目录或查找条件已变化，请从第一页重新列举'), {
      code: 'DIRECTORY_CURSOR_STALE',
    });
  const entries = [];
  // Keep the complete cursor and every delivered entry inside the model's
  // 1580-character projection, including when the directory name is long.
  const budget = 1280 - JSON.stringify(path).length;
  let chars = 0;
  for (const entry of ranked.slice(offset, offset + 150)) {
    const n = JSON.stringify(entry).length + 1;
    if (chars + n > budget) {
      if (!entries.length) throw Error('路径过长，请从更短的子目录进行查找');
      break;
    }
    chars += n;
    entries.push(entry);
  }
  const end = offset + entries.length;
  return {
    protocol: 'project-directory-page-v1',
    path,
    entries,
    total: ranked.length,
    complete: !partial && end === ranked.length,
    truncated: partial || end < ranked.length,
    next: end < ranked.length ? signature + ':' + end : null,
    ...(partial ? { narrow: '目录扫描未覆盖全部路径，请指定更小的子目录' } : {}),
  };
}
