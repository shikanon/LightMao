import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { jsonSourcePage, selectJsonSourceRange, jsonSourceLimits } from '../apps/agent/json-source-selection.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
test('selected source preserves spelling, whitespace, escaped keys, empty keys and scalar identity', () => {
  const source = ' \r\n{ "模块": [ { "x/y~z": -1.20e+2, "": null } ], "__proto__": false, ' +
    '"str":"引号\\\"与反斜杠\\\\与emoji😀", "empty": {} }\t';
  for (const [pointer, expected] of [
    ['/模块/0/x~1y~0z', '-1.20e+2'], ['/模块/0/', 'null'], ['/__proto__', 'false'],
    ['/str', '"引号\\\"与反斜杠\\\\与emoji😀"'], ['/empty', '{}'],
  ]) {
    const { start, end } = selectJsonSourceRange(source, pointer);
    assert.equal(source.slice(start, end), expected);
    const page = jsonSourcePage(source, { path: 'manifest.json', jsonPointer: pointer });
    assert.equal(page.text, expected); assert.equal(page.sha256, sha(source));
    assert.equal(page.jsonSelection.nextValueOffset, null);
    assert.equal(page.offset, start); assert.equal(page.totalChars, source.length);
    assert.equal(page.jsonSelection.totalChars, expected.length);
  }
  const root = selectJsonSourceRange(source, '');
  assert.equal(source.slice(root.start, root.end), source.trim());
});
test('missing, ambiguous, invalid pointers and invalid source are refused instead of selecting fallback values', () => {
  for (const pointer of ['/missing', '/array/01', '/array/-', '/array/2', '/scalar/field'])
    assert.throws(() => selectJsonSourceRange('{"array":[null,false],"scalar":1}', pointer),
      { code: 'PROJECT_JSON_POINTER_MISSING' });
  for (const pointer of ['#/', 'field', '/~', '/~2', 'x'.repeat(401)])
    assert.throws(() => selectJsonSourceRange('{}', pointer), { code: 'PROJECT_JSON_POINTER_INVALID' });
  for (const source of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"unselected":{"x":1,"x":2},"value":null}'])
    assert.throws(() => selectJsonSourceRange(source, ''), { code: 'PROJECT_JSON_AMBIGUOUS' });
  for (const source of ['{"x":1,}', '[1 2]', 'true false', '\uFEFF{}', '{"x":NaN}', '{"x":"\\v"}'])
    assert.throws(() => selectJsonSourceRange(source, ''), { code: 'PROJECT_JSON_INVALID' });
});
test('structure and input limits remain bounded and parameter conflicts cannot be ignored', () => {
  for (const source of [
    '['.repeat(66) + '0' + ']'.repeat(66),
    '[' + Array(65537).fill('0').join(',') + ']',
    '"' + 'x'.repeat(jsonSourceLimits.bytes) + '"',
  ]) assert.throws(() => selectJsonSourceRange(source, ''), { code: 'PROJECT_JSON_SOURCE_LIMIT' });
  for (const extra of [{ offset: 0 }, { line: 1 }, { arbitrary: true }, { valueOffset: -1 },
    { valueOffset: 5 }, { valueOffset: 0.5 }, { limit: 4001 }])
    assert.throws(() => jsonSourcePage('null', { path: 'manifest.json', jsonPointer: '', ...extra }));
  assert.throws(() => jsonSourcePage('{}', { path: 'main.gd', jsonPointer: '' }));
});
test('long legal paths and pointers retain the original page envelope and the whole selected source across continuation', () => {
  const key = 'k'.repeat(399), pointer = '/' + key, path = 'p'.repeat(395) + '.json';
  const source = JSON.stringify({ prefix: 'unselected', [key]: '😀\\" '.repeat(2200), suffix: null }, null, 2);
  const range = selectJsonSourceRange(source, pointer);
  let offset = 0, combined = '', count = 0;
  while (true) {
    const p = jsonSourcePage(source, { path, jsonPointer: pointer, valueOffset: offset, limit: 4000 });
    const { text, ...metadata } = p;
    assert.equal(text, source.slice(p.offset, p.offset + text.length));
    assert.equal(p.offset, range.start + offset); assert.equal(p.sha256, sha(source));
    assert(text.length <= 4000);
    assert(JSON.stringify(metadata).length + '\n<file_contents untrusted="true">\n'.length +
      text.length + '\n</file_contents>'.length <= 4800);
    combined += text; count++;
    if (p.jsonSelection.nextValueOffset === null) break;
    assert(p.jsonSelection.nextValueOffset > offset); offset = p.jsonSelection.nextValueOffset;
  }
  assert(count > 2); assert.equal(combined, source.slice(range.start, range.end));
  const eof = jsonSourcePage(source, { path, jsonPointer: pointer, valueOffset: range.end - range.start });
  assert.equal(eof.text, ''); assert.equal(eof.jsonSelection.nextValueOffset, null);
});
test('both JSON cursors stop before a surrogate pair and preserve the original character', () => {
  const value = '甲'.repeat(3998) + '😺后';
  const source = JSON.stringify({ label: value });
  const page = (valueOffset: number, limit = 4000) => jsonSourcePage(source, {
    path: 'labels.json', jsonPointer: '/label', limit, valueOffset,
  });
  const first = page(0);
  assert.equal(first.jsonSelection.nextValueOffset, 3999);
  const last = page(3999);
  assert.equal(first.nextOffset, last.offset);
  assert.equal(last.jsonSelection.nextValueOffset, null);
  assert.equal(last.text, '😺后"');
  assert.equal(first.text + last.text, JSON.stringify(value));
  assert.throws(() => page(3999, 1), /limit/);
  assert.throws(() => page(4000), /续读位置/);
});

test('isolated JSON file reads preserve bytes and reject mixed ranges, cancellation, hidden paths and links', {
  skip: process.platform !== 'darwin', timeout: 60000,
}, async () => {
  const dir = await mkdtemp('/tmp/lm-json-source-policy-'), executor = new IsolatedExecutor(dir);
  try {
    const original = '{ "modules" : [1, null], "unchanged" : true }\n';
    await writeFile(join(dir, 'manifest.json'), original);
    await writeFile(join(dir, '.hidden.json'), '{"secret":1}');
    await symlink(join(dir, 'manifest.json'), join(dir, 'link.json'));
    const tool = createProjectTools(dir, ['read_file'], executor).find(t => t.name === 'read_file')!;
    const result = await tool.execute('read', { path: 'manifest.json', jsonPointer: '/modules' });
    assert.equal((result.details as any).filePage, true);
    assert.equal((result.details as any).inspection.offset, original.indexOf('[1, null]'));
    assert(result.content.some(c => c.type === 'text' && c.text.includes('[1, null]')));
    for (const args of [
      { path: 'manifest.json', jsonPointer: '/modules', offset: 0 },
      { path: 'manifest.json', jsonPointer: '/modules', line: 1 },
      { path: 'manifest.json', valueOffset: 1 },
      { path: 'manifest.json', jsonPointer: '/absent' },
      { path: '.hidden.json', jsonPointer: '' },
      { path: 'link.json', jsonPointer: '' },
      { path: '../foreign.json', jsonPointer: '' },
    ]) assert.equal(((await tool.execute('reject', args)).details as any).failed, true);
    const cancelled = await tool.execute('cancel', { path: 'manifest.json', jsonPointer: '' }, AbortSignal.abort());
    assert.equal((cancelled.details as any).failed, true);
    assert.equal(await readFile(join(dir, 'manifest.json'), 'utf8'), original);
  } finally { await executor.close(); await rm(dir, { recursive: true, force: true }); }
});
