// Independent builtin-only decoder. Never imports the application packer,
// restorer, parser, model guard, game runtime or authored review.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const pathFor = (path: string, key: string) => path + '/' + key.replace(/~/gu, '~0').replace(/\//gu, '~1');
export function auditReviewContext(content: any[]) {
  assert.equal(content[0].type, 'text');
  const p = JSON.parse(content[0].text);
  assert(['lightmao-required-rule-review-context-v1', 'lightmao-required-rule-review-context-v2'].includes(p.protocol));
  const indexed = p.protocol.endsWith('-v2');
  assert(indexed ? Array.isArray(p.dictionary)
    : p.dictionary && typeof p.dictionary === 'object' && !Array.isArray(p.dictionary));
  assert.equal(content.length, p.media.length + 1);
  const data: Buffer[] = p.media.map((m: any, index: number) => {
    assert.equal(m.part, index + 1);
    assert(m.origins.length > 0); assert.equal(new Set(m.origins).size, m.origins.length);
    const part = content[m.part];
    const base64 = m.kind === 'image' ? (() => {
      assert.equal(part.type, 'image_url');
      const prefix = `data:${m.mime};base64,`; assert(part.image_url.url.startsWith(prefix));
      return part.image_url.url.slice(prefix.length);
    })() : (() => {
      assert.equal(m.kind, 'audio'); assert.equal(m.mime, 'audio/wav');
      assert.equal(part.type, 'input_audio'); assert.equal(part.input_audio.format, 'wav');
      return part.input_audio.data;
    })();
    const bytes = Buffer.from(base64, 'base64');
    assert.equal(bytes.toString('base64'), base64); assert.equal(bytes.length, m.bytes);
    assert.equal(sha(bytes), m.sha256); return bytes;
  });
  const used = new Set<string | number>(), occurrences: string[][] = p.media.map(() => []);
  function decode(v: any, path = '', chain: Array<string | number> = []): any {
    if (Array.isArray(v)) return v.map((child, index) => decode(child, pathFor(path, '' + index), chain));
    if (!v || typeof v !== 'object') return v;
    const keys = Object.keys(v);
    if (keys.includes('$lmRef')) {
      assert.equal(keys.length, 1);
      if (indexed) assert(Number.isSafeInteger(v.$lmRef) && v.$lmRef >= 0 && v.$lmRef < p.dictionary.length);
      else { assert.equal(typeof v.$lmRef, 'string'); assert.match(v.$lmRef, /^d[1-9]\d*$/u); }
      assert(Object.hasOwn(p.dictionary, v.$lmRef)); assert(!chain.includes(v.$lmRef));
      used.add(v.$lmRef); return decode(p.dictionary[v.$lmRef], path, [...chain, v.$lmRef]);
    }
    if (keys.includes('$lmMedia')) {
      const i = v.$lmMedia; assert(Number.isSafeInteger(i) && i >= 0 && i < data.length);
      occurrences[i].push(path);
      if (keys.includes('offset')) {
        assert.equal(keys.length, 3); assert.equal(p.media[i].kind, 'audio');
        assert(Number.isSafeInteger(v.offset) && v.offset >= 0);
        assert(Number.isSafeInteger(v.bytes) && v.bytes >= 0 && v.offset + v.bytes <= data[i].length);
        return data[i].subarray(v.offset, v.offset + v.bytes).toString('base64');
      }
      assert.equal(keys.length, 1); return data[i].toString('base64');
    }
    if (keys.includes('$lmJson')) {
      assert.equal(keys.length, 3); assert([0, 2].includes(v.space)); assert(['', '\n'].includes(v.suffix));
      return JSON.stringify(decode(v.$lmJson, path + '/$parsed', chain), null, v.space) + v.suffix;
    }
    if (keys.includes('$lmUtf8')) {
      assert.equal(keys.length, 1); const text = decode(v.$lmUtf8, path + '/$utf8', chain);
      assert.equal(typeof text, 'string'); return Buffer.from(text, 'utf8').toString('base64');
    }
    if (keys.includes('$lmLiteral')) {
      assert.equal(keys.length, 1);
      assert(v.$lmLiteral.every((field: any) => Array.isArray(field) && field.length === 2 && typeof field[0] === 'string'));
      assert.equal(new Set(v.$lmLiteral.map((field: any) => field[0])).size, v.$lmLiteral.length);
      return Object.fromEntries(v.$lmLiteral.map(([key, child]: any) => [key, decode(child, pathFor(path, key), chain)]));
    }
    return Object.fromEntries(Object.entries(v).map(([key, child]) => [key, decode(child, pathFor(path, key), chain)]));
  }
  const restored = decode(p.snapshot), text = JSON.stringify(restored);
  assert.equal(used.size, Object.keys(p.dictionary).length);
  for (const [index, paths] of occurrences.entries())
    assert.deepEqual(paths.sort(), [...p.media[index].origins].sort());
  assert.equal(Buffer.byteLength(text), p.snapshotBytes); assert.equal(sha(text), p.snapshotJsonSha256);
  const keys = p.media.map((m: any, index: number) => [m.kind, m.mime, sha(data[index])].join(':'));
  assert.equal(new Set(keys).size, keys.length, 'Identical typed bytes are transmitted once');
  return restored;
}
export function auditReviewWireBudget(wire: any) {
  // Independently recompute the existing guard's unobserved UTF8 upper bound.
  // This is not tokenizer usage, production gateway authority or inference.
  assert.equal(wire.tools.length, 0); assert.equal(wire.max_tokens, 8192);
  const inputTokens = 1024 + wire.messages.reduce((n: number, m: any) =>
    n + Buffer.byteLength(JSON.stringify(m)) + 64, 0);
  assert(inputTokens + 4096 + 8192 <= 258000);
  return { contextWindowTokens: 258000, inputTokens, outputTokens: 8192,
    requestReserveTokens: 4096, estimateSource: 'unobserved_utf8_upper',
    preciseTokenizer: false, currentTools: 0 };
}
