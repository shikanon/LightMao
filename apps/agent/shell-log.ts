import { closeSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const shellOutputPageSize = 16 * 1024;
const page = shellOutputPageSize;
const memoryPages = 16;
const scalarEnd = (text: string) => text.replace(/[\ud800-\udbff]$/, '');
const scalarStart = (text: string) => text.replace(/^[\udc00-\udfff]/, '');
export class ShellRequestError extends Error {
  constructor(readonly code: string, message: string, readonly fields: Record<string, unknown> = {}) {
    super(message);
  }
}

type Excerpt = { start: number; text: string };

// Completed pages spill into a private circular file. Fixed UTF-16LE offsets
// keep cursors stable across split UTF-8 chunks, astral characters and seeks.
export class ShellLog {
  private chunks: string[] = [];
  private memoryStart = 0;
  private first = '';
  private fault?: Excerpt;
  private scanTail = '';
  private fd?: number;
  private filename?: string;
  private diskError = false;
  position = 0;
  end = 0;
  constructor(private diskPages = 2048) {} // 64 MiB on disk per spilling process.

  private spill(text: string) {
    if (this.diskError) return;
    try {
      if (this.fd === undefined) {
        const path = join(tmpdir(), 'lightmao-log-' + randomUUID());
        this.fd = openSync(path, 'wx+', 0o600);
        this.filename = path;
        if (process.platform !== 'win32') { unlinkSync(path); this.filename = undefined; }
      }
      const offset = (this.memoryStart % (page * this.diskPages)) * 2;
      if (writeSync(this.fd, Buffer.from(text, 'utf16le'), 0, text.length * 2, offset) !== text.length * 2)
        throw Error('incomplete log page');
    } catch { this.diskError = true; this.close(); }
  }
  close() {
    if (this.fd !== undefined) {
      try { closeSync(this.fd); } catch { /* already closed */ }
      this.fd = undefined;
    }
    if (this.filename) {
      try { unlinkSync(this.filename); } catch { /* Windows cleanup is best effort */ }
      this.filename = undefined;
    }
  }
  append(text: string) {
    if (!text) return;
    if (this.first.length < page) this.first += text.slice(0, page - this.first.length);
    if (!this.fault) {
      const scan = this.scanTail + text;
      const match = /\b(?:error|fatal|exception|panic|failed|failure|traceback|errno|eacces|eperm|enoent)\b|错误|失败|异常/i.exec(scan);
      if (match) {
        const before = scalarStart(scan.slice(Math.max(0, match.index - 128), match.index));
        this.fault = { start: this.end - this.scanTail.length + match.index - before.length,
          text: before + scan.slice(match.index, match.index + 1024) };
      }
      this.scanTail = scan.slice(-160);
    } else if (this.fault.text.length < 1024) this.fault.text += text.slice(0, 1024 - this.fault.text.length);
    this.end += text.length;
    for (let offset = 0; offset < text.length;) {
      if (!this.chunks.length || this.chunks.at(-1)!.length === page) this.chunks.push('');
      const index = this.chunks.length - 1;
      const part = text.slice(offset, offset + page - this.chunks[index].length);
      this.chunks[index] += part;
      offset += part.length;
      if (this.chunks.length > memoryPages) {
        this.spill(this.chunks.shift()!);
        this.memoryStart += page;
      }
    }
  }
  preview() { return scalarStart(this.chunks.slice(-2).join('').slice(-2048)); }
  validate(from = this.position, limit = page) {
    if (!Number.isSafeInteger(from) || from < 0 || from > this.end)
      throw new ShellRequestError('PROCESS_CURSOR_INVALID', '进程输出游标无效，请使用上页返回的 cursor 或省略游标读取未读内容。',
        { cursor: this.position, total_chars: this.end });
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > page)
      throw new ShellRequestError('PROCESS_LIMIT_INVALID', '每页输出长度须为 1 至 16384 个 UTF-16 单元。');
  }
  private chunk(at: number) {
    if (at >= this.memoryStart) return this.chunks[(at - this.memoryStart) / page] ?? '';
    if (this.fd === undefined) return '';
    const bytes = Buffer.allocUnsafe(page * 2);
    if (readSync(this.fd, bytes, 0, bytes.length, (at % (page * this.diskPages)) * 2) !== bytes.length)
      throw Error('incomplete log page');
    return bytes.toString('utf16le');
  }
  read(from = this.position, limit = page) {
    this.validate(from, limit);
    let base = Math.max(0, this.memoryStart - (this.fd === undefined ? 0 : page * this.diskPages));
    const head = scalarEnd(this.first);
    const inHead = base > head.length && from < head.length;
    let start = inHead ? from : Math.max(base, from);
    let index = start - start % page;
    let text: string;
    try { text = inHead ? head : this.chunk(index) + this.chunk(index + page); }
    catch {
      this.diskError = true;
      this.close();
      base = index = start = this.memoryStart;
      text = this.chunk(index) + this.chunk(index + page);
    }
    let offset = start - index;
    if (/[\udc00-\udfff]/.test(text.charAt(offset))) {
      if (start !== base) throw new ShellRequestError('PROCESS_CURSOR_INVALID', '游标位于字符中间，请使用上一页返回的 cursor。');
      offset++;
    }
    const output = scalarEnd(text.slice(offset, offset + limit));
    if (!output.length && offset < text.length)
      throw new ShellRequestError('PROCESS_LIMIT_INVALID', '首个字符占两个 UTF-16 单元，请传 limit 至少为 2。');
    const output_start = index + offset;
    const cursor = output_start + output.length;
    this.position = Math.max(this.position, cursor);
    const tail = this.preview();
    return {
      output, cursor, output_start, truncated: from < output_start, has_more: cursor < this.end, total_chars: this.end,
      ...(this.diskError && { log_error: '磁盘缓存不可用，仍保留开头、首个错误和结尾。' }),
      ...(base > head.length && { missing_range: [head.length, base] }),
      ...(this.end > page && {
        ...(this.fault && { first_error: scalarEnd(this.fault.text), first_error_start: this.fault.start }),
        ...(output_start > 0 && { head: scalarEnd(head.slice(0, 512)) }),
        ...(cursor < this.end && { tail, tail_start: this.end - tail.length }),
      }),
    };
  }
}
