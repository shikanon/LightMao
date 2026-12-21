import assert from 'node:assert/strict';
import test from 'node:test';
import { diffRows, fileDiff } from '../apps/web/src/features/trace-diff.ts';

test('trace diff counts only source changes and preserves literal markers, line numbers, CRLF and missing EOL', () => {
  const file = fileDiff({
    path: 'file\n+++ untrusted',
    before: '-- a\r\n猫\r\n',
    after: '++ b\r\n猫\r\n<img onerror=x>',
  });
  assert.equal(file.added, 2);
  assert.equal(file.removed, 1);
  assert.equal(file.undo, '还原');
  assert.deepEqual(diffRows(file, 0).slice(1), [
    { kind: '-', old: 1, next: null, text: '-- a\r' },
    { kind: '+', old: null, next: 1, text: '++ b\r' },
    { kind: ' ', old: 2, next: 2, text: '猫\r' },
    { kind: '+', old: null, next: 3, text: '<img onerror=x>' },
    { kind: '\\', old: null, next: null, text: '文件末尾没有换行' },
  ]);
});

test('trace diff indexes bounded pages across distant hunks and mid-hunk edits without dropping lines', () => {
  const text = Array.from({ length: 600 }, (_, n) => String(n + 1));
  const before = text.join('\n');
  text.splice(500, 1, 'first', 'second');
  text.splice(2, 202, ...Array.from({ length: 202 }, (_, n) => 'cat' + n));
  const diff = fileDiff({ path: 'file', before, after: text.join('\n') });
  const pages = diff.pages.map((_, i) => diffRows(diff, i));
  assert(pages.length > 2 && pages.every((page) => page.length <= 160));
  const rows = pages.flat();
  assert.deepEqual(
    rows.filter((r) => r.kind === '-').map((r) => r.old),
    [...Array.from({ length: 202 }, (_, n) => n + 3), 501],
  );
  assert.deepEqual(
    rows.filter((r) => r.kind === '+').map((r) => r.next),
    [...Array.from({ length: 202 }, (_, n) => n + 3), 501, 502],
  );
  assert.equal(diff.added, 204);
  assert.equal(diff.removed, 203);
  assert.deepEqual(diffRows(diff, pages.length), []);
  assert.deepEqual(diffRows(diff, 1), pages[1]);
});

test('trace diff distinguishes creation and deletion of empty files and preserves large fallback changes', () => {
  const add = fileDiff({ path: 'empty', before: null, after: '' });
  const remove = fileDiff({ path: 'empty', before: '', after: null });
  assert.equal(add.label, '新增');
  assert.equal(add.undo, '删除');
  assert.equal(remove.label, '删除');
  assert.equal(remove.undo, '恢复');
  assert.deepEqual([add.pages, remove.pages], [[], []]);
  const diff = fileDiff({ path: 'huge', before: null, after: '\n'.repeat(100001) });
  assert.equal(diff.added, 100001);
  assert.equal(diffRows(diff, diff.pages.length - 1).at(-1)?.next, 100001);
});
