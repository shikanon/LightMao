import { readFileSync } from 'node:fs';
import { escape, initSync, isInitialized, RRegex } from 'rregex/core';

declare const __LM_REGEX_WASM__: string;

function invalid(reason: string): never {
  throw Object.assign(Error(reason), { code: 'SEARCH_PATTERN_INVALID' });
}

// Keep literal indexOf on the hot path. Only the isolated pattern worker
// embeds the wasm module, so it needs no additional filesystem permissions.
export function compileProjectPattern(query: string, flags?: string) {
  if (!flags) return;
  if (!isInitialized()) {
    const module =
      typeof __LM_REGEX_WASM__ === 'string'
        ? Buffer.from(__LM_REGEX_WASM__, 'base64')
        : readFileSync(new URL(import.meta.resolve('rregex/lib/rregex.wasm')));
    initSync({ module });
  }
  const body = flags.includes('r') ? query : escape(query);
  const source = flags.includes('w') ? '\\b(?:' + body + ')\\b' : body;
  let re: RRegex;
  try {
    re = new RRegex((flags.includes('i') ? '(?mi)' : '(?m)') + source, {
      sizeLimit: 1024 * 1024,
      dfaSizeLimit: 1024 * 1024,
      nestLimit: 40,
    });
  } catch {
    invalid('无效或过于复杂的 Rust 正则，不支持回溯引用或环视');
  }
  if (re.isMatch('')) {
    re.free();
    invalid('搜索表达式不能匹配空字符串');
  }
  return re;
}

// Rust reports byte positions. Convert just the intervening bytes once so
// line/offset, cursor and read_file all refer to the original UTF-16 source.
export function locateMatches(
  text: string,
  bytes: Buffer,
  from: number,
  query: string,
  re: RRegex | undefined,
  limit: number,
  countAll: boolean,
) {
  let byte = re ? Buffer.byteLength(text.slice(0, from)) : 0;
  if (from && /[\uD800-\uDBFF]/.test(text[from - 1]) && /[\uDC00-\uDFFF]/.test(text[from]))
    throw Object.assign(Error('搜索偏移位于字符内部'), { code: 'SEARCH_CURSOR_STALE' });
  const hits: {
    index: number;
    length: number;
    line: number;
    role?: 'call' | 'declaration' | 'reference';
    caller?: string;
  }[] = [];
  let count = 0,
    line = 1,
    seen = 0;
  for (;;) {
    let index: number,
      length = query.length;
    if (re) {
      const hit = re.findAt(text, byte);
      if (!hit) break;
      length = hit.value.length;
      if (!length || length > 400) invalid('正则命中长度需为 1 至 400 个字符，请缩小表达式');
      index = from + bytes.toString('utf8', byte, hit.start).length;
      byte = hit.end;
    } else {
      index = text.indexOf(query, from);
      if (index < 0) break;
    }
    if (count < limit) {
      for (; seen < index; seen++) if (text.charCodeAt(seen) === 10) line++;
      hits.push({ index, length, line });
    }
    from = index + length;
    count++;
    if (!countAll && count >= limit) break;
    // findAt copies the haystack into wasm on each call. Bound both calls
    // and traffic, returning an explicit lower bound for common patterns.
    if (re && (count >= 64 || count * bytes.length >= 8 * 1024 * 1024))
      return { hits, count, lowerBound: true };
  }
  return { hits, count, lowerBound: false };
}
