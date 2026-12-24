import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const maxLocatedFileBytes = 8 * 1024 * 1024;

// Stream a bounded, explicitly targeted UTF-8 file. Retain only a read window
// or the first positions, even when a single minified line spans the file.
export async function scanLocatedText(
  file: FileHandle,
  size: number,
  offset: number,
  limit: number,
  query?: string,
  signal?: AbortSignal,
) {
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
  const buffer = Buffer.alloc(65536);
  const hits: { index: number; line: number }[] = [];
  let consumed = 0,
    chars = 0,
    tail = '',
    line = 1,
    count = 0,
    next = offset,
    window = '';
  const base = Math.max(0, offset - 1);
  while (consumed < size) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(
      buffer,
      0,
      Math.min(buffer.length, size - consumed),
      consumed,
    );
    if (!bytesRead)
      throw Object.assign(Error('文件大小变化，请重新搜索'), { code: 'SEARCH_SOURCE_CHANGED' });
    consumed += bytesRead;
    const bytes = buffer.subarray(0, bytesRead);
    hash.update(bytes);
    if (bytes.includes(0)) throw Object.assign(Error('二进制文件'), { code: 'NOT_TEXT' });
    const chunk = decoder.decode(bytes, { stream: consumed < size });
    if (query) {
      const text = tail + chunk,
        start = chars - tail.length;
      const cut = consumed === size ? text.length : Math.max(0, text.length - query.length + 1);
      let cursor = 0;
      const advance = (to: number) => {
        for (; cursor < to; cursor++) if (text.charCodeAt(cursor) === 10) line++;
      };
      while (next - start < cut) {
        const index = text.indexOf(query, Math.max(0, next - start));
        if (index < 0 || index >= cut) break;
        if (count < limit) {
          advance(index);
          hits.push({ index: start + index, line });
        }
        count++;
        next = start + index + query.length;
      }
      if (count < limit) advance(cut);
      tail = text.slice(cut);
    } else if (chars + chunk.length > base && chars < offset + limit + 1) {
      window += chunk.slice(Math.max(0, base - chars), offset + limit + 1 - chars);
    }
    chars += chunk.length;
  }
  return { sha256: hash.digest('hex'), totalChars: chars, window, base, count, hits };
}
