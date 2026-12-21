import test from 'node:test';
import assert from 'node:assert/strict';
import {
  maxProjectPatchBytes,
  maxProjectPatchPaths,
  patchPaths,
  planProjectPatch,
} from '../apps/agent/project-patch.ts';

const patch = (...rows: string[]) => ['*** Begin Patch', ...rows, '*** End Patch'].join('\n');
const change = (...hunk: string[]) => patch('*** Update File: a', '@@', ...hunk);
const plan = (text: string, files: Record<string, string> = {}) =>
  planProjectPatch(text, async (path) => (Object.hasOwn(files, path) ? files[path] : null));
const apply = async (before: string, ...hunk: string[]) =>
  (await plan(change(...hunk), { a: before }))[0].after;

test('preflight computes all add, update, move and delete changes without touching files', async () => {
  const request = patch(
    '*** Add File: docs/你好.md',
    '+Heading',
    '+',
    '+*** End Patch',
    '*** Update File: a',
    '@@',
    ' before',
    '-one',
    '+new',
    '@@',
    '-two',
    '+second',
    ' after',
    '*** Update File: old name.ts',
    '*** Move to: src/new.ts',
    '@@',
    '-5',
    '+6',
    '*** Delete File: remove.txt',
  );
  const files = { a: 'before\none\nunchanged\ntwo\nafter', 'old name.ts': '5\n', 'remove.txt': '' };
  assert.deepEqual(patchPaths(request), [
    'docs/你好.md',
    'a',
    'old name.ts',
    'src/new.ts',
    'remove.txt',
  ]);
  assert.deepEqual(await plan(request, files), [
    { path: 'docs/你好.md', before: null, after: 'Heading\n\n*** End Patch\n' },
    { path: 'a', before: files.a, after: 'before\nnew\nunchanged\nsecond\nafter' },
    { path: 'src/new.ts', before: null, after: '6\n' },
    { path: 'old name.ts', before: '5\n', after: null },
    { path: 'remove.txt', before: '', after: null },
  ]);
  const move = patch('*** Update File: a', '*** Move to: b');
  assert.deepEqual(await plan(move, { a: '' }), [
    { path: 'b', before: null, after: '' },
    { path: 'a', before: '', after: null },
  ]);
  await assert.rejects(plan(move, { a: 'one', b: '' }), /已存在/);
  await assert.rejects(plan(patch('*** Add File: a', '+new'), { a: '' }), /已存在/);
  await assert.rejects(plan(patch('*** Delete File: absent')), /不存在/);
  await assert.rejects(plan(request, { ...files, a: 'changed' }), /未匹配/);
  await assert.rejects(
    planProjectPatch(request, async () => {
      throw Error('denied');
    }),
    /denied/,
  );
});

test('anchors and EOF disambiguate exact lines without fuzzy or substring replacements', async () => {
  const a = 'item\nclass Box\nitem\n  item\n';
  assert.equal(
    (await plan(patch('*** Update File: a', '@@ class Box', '-item', '+changed'), { a }))[0].after,
    'item\nclass Box\nchanged\n  item\n',
  );
  assert.equal(await apply('x\nx\n', '-x', '+end', '*** End of File'), 'x\nend\n');
  assert.equal(await apply('abc', '+new', '*** End of File'), 'abc\nnew');
  assert.equal(await apply('', '+new'), 'new\n');
  assert.equal(await apply('a\n\nb\n', ' a', '-', '+added', ' b'), 'a\nadded\nb\n');
  await assert.rejects(apply(a, '-item', '+new'), /不唯一/);
  await assert.rejects(apply(a, '-item', '+new', '*** End of File'), /未匹配/);
  await assert.rejects(apply(a, '- item', '+new'), /未匹配/);
  await assert.rejects(apply(a, '-ite', '+new'), /未匹配/);
  await assert.rejects(apply('x\nx\nx\n', '-x', '-x', '+new'), /不唯一/);
  await assert.rejects(apply(a, '+new'), /相邻原文/);
  await assert.rejects(apply('', '+a', '@@', '+b'), /合并/);
  await assert.rejects(
    plan(patch('*** Update File: a', '@@ missing', '-item', '+new'), { a }),
    /未匹配/,
  );
});

test('updates retain UTF-8 BOM, CRLF, exact whitespace, mixed line endings and final newline style', async () => {
  const a = '\uFEFFabc\r\n  old  \r\nmore\nfinal';
  const request = change(' abc', '-  old  ', '+  new  ', ' more', '@@', '-final', '+end') + '\n';
  assert.equal(
    (await plan(request.replaceAll('\n', '\r\n'), { a }))[0].after,
    '\uFEFFabc\r\n  new  \r\nmore\nend',
  );
  assert.equal(await apply('foo\r\nbar\r\n', '-foo', '+🐱'), '🐱\r\nbar\r\n');
  assert.equal(await apply('foo', '-foo', '+bar'), 'bar');
  assert.equal(await apply('foo', ' foo', '+bar'), 'foo\nbar');
  assert.equal(await apply('foo', '-foo'), '');
  await assert.rejects(apply(a, '-  old', '+new'), /未匹配/);
});

test('same-file edits are ordered and cannot cascade, overlap or silently do nothing', async () => {
  const a = 'abc\ndef\nghi\n';
  await assert.rejects(apply(a, '-abc', '+inserted', '@@', '-inserted', '+new'), /未匹配/);
  await assert.rejects(apply(a, '-abc', '+new', ' def', '@@', '-def', '+later'), /重叠/);
  await assert.rejects(apply(a, '-ghi', '+new', '@@', '-abc', '+earlier'), /顺序/);
  await assert.rejects(apply(a, '-abc', '+abc'), /没有变化/);
  await assert.rejects(apply(a, '-abc', '+new', '@@', '-def', '+def'), /没有变化/);
});

test('patch syntax, path collisions and blocked paths are rejected before any read', async () => {
  const paths = [
    '',
    '/abs',
    'x//a',
    'x/../a',
    './a',
    'x/.git/config',
    'x/',
    'a\\b',
    'C:/test',
    'foo:bar',
    'foo.',
    'file.txt ',
    'a/ b',
    'node_modules/x',
    'secret.json',
    'secrets.foo',
    'id_ed25519',
    'dir/'.repeat(100) + 'x',
    'con',
    'conin$',
    'LPT².txt',
    'doc/PRN .txt',
    'COM0.md',
    'test~1.txt',
    'a'.repeat(256),
  ];
  const invalid = [
    '',
    patch(),
    patch('*** Add File: a'),
    patch('*** Update File: a'),
    patch('*** Update File: a', '@@bad', '+new'),
    change(' context'),
    change('+a\rb'),
    change('+bad\0data'),
    change('+\ud800'),
    change('+a', '*** End of File', '@@', '+bad'),
    change('-old', '+new') + '\nunparsed',
    patch('*** Delete File: a', '+hidden'),
    patch('*** Add File: file', '+body', '*** Delete File: FILE'),
    patch('*** Delete File: é', '*** Delete File: e\u0301'),
    patch('*** Delete File: src/a', '*** Update File: a', '*** Move to: src'),
    patch('*** Update File: a', '*** Move to: A'),
    ...paths.map((path) => patch('*** Delete File: valid', '*** Add File: ' + path, '+text')),
    ...paths.map((path) => patch('*** Update File: valid', '*** Move to: ' + path)),
  ];
  let reads = 0;
  for (const text of invalid) {
    assert.throws(() => patchPaths(text), Error, text);
    await assert.rejects(
      planProjectPatch(text, async () => {
        reads++;
        return null;
      }),
    );
  }
  assert.equal(reads, 0);
});

test('path, hunk and UTF-8 limits also apply to source and reconstructed files', async () => {
  const many = Array.from({ length: maxProjectPatchPaths }, (_, i) => '*** Delete File: ' + i);
  assert.equal(patchPaths(patch(...many)).length, maxProjectPatchPaths);
  assert.throws(() => patchPaths(patch(...many, '*** Delete File: extra')), /路径/);
  assert.throws(
    () => patchPaths(change(...Array(129).fill('-x\n+y').join('\n@@\n').split('\n'))),
    /修改块/,
  );
  assert.throws(() => patchPaths(change('+' + '猫'.repeat(43000))), /字节/);
  const full = 'a\n' + 'x'.repeat(maxProjectPatchBytes - 2);
  await assert.rejects(apply(full, '-a', '+猫'), /字节/);
  await assert.rejects(apply(full + 'x', '-a', '+b'), /字节/);
  await assert.rejects(apply('a\n\0', '-a', '+b'), /文本/);
});

test('a final empty context line can represent the file terminator only at a unique exact EOF', async () => {
  for (const eol of ['\n', '\r\n']) {
    const files = {
      a: 'title=Sunset' + eol + 'color=amber' + eol,
      b: 'height=42' + eol + 'width=60' + eol,
    };
    const dual = patch(
      '*** Update File: a',
      '@@',
      ' title=Sunset',
      '-color=amber',
      '+color=indigo',
      ' ',
      '*** Update File: b',
      '@@',
      ' height=42',
      '-width=60',
      '+width=90',
      ' ',
    );
    assert.deepEqual(
      (await plan(dual, files)).map((f) => f.after),
      [files.a.replace('amber', 'indigo'), files.b.replace('60', '90')],
    );
  }
  assert.equal(await apply('x\n\n', '-x', '+y', ' '), 'y\n\n');
  assert.equal(await apply('x\n', '-x', '+y', '+'), 'y\n\n');
  for (const text of ['x', 'x\nz\n', ' x\n', 'x \n']) {
    await assert.rejects(apply(text, '-x', '+y', ' '), /未匹配/);
  }
  await assert.rejects(apply('x\nx\n', '-x', '+y', ' '), /不唯一/);
  await assert.rejects(apply('x\n', '-x', '+y', '-'), /未匹配/);
  await assert.rejects(apply('x\n', '-x', '+y', ' ', ' '), /未匹配/);
  await assert.rejects(apply('x\n', '-x', '+y', '  '), /未匹配/);
});
