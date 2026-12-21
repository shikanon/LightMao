import assert from 'node:assert/strict';
import test from 'node:test';
import { fileChangePath, traceFile } from '../apps/web/src/features/trace-file.ts';
import type { ToolDetailPage } from '../packages/shared/types.ts';

function archive(name: string, args: object, result?: object) {
  const raw = JSON.stringify({ arguments: args, result }, null, 2);
  return (offset: number): ToolDetailPage => ({
    offset, totalChars: raw.length, text: raw.slice(offset, offset + 73),
    found: true, nextOffset: offset + 73 < raw.length ? offset + 73 : null,
    detail: {
      name, id: 'call', sha256: 'a', isError: !result, state: result ? 'completed' : 'failed',
      summary: '执行前依赖校准失败：dependency:s1:dependency-not-completed',
    } as ToolDetailPage['detail'],
  });
}

test('file preview decodes the whole paged archive once, keeping literal escapes', async () => {
  const content = 'const value = "\\n";\n// 测试 🐱\n'.repeat(100);
  const page = archive('write_file', { path: 'game.js', content });
  const preview = await traceFile(page(0), async n => page(n));
  assert.equal(preview?.blocks[0].text, content);
  assert.equal(preview?.blocks[0].label, '拟写入内容');
  assert.match(preview!.notice!, /s1.*未写入/);
  const changed = await traceFile(page(0), async n => {
    const part = page(n);
    part.detail.sha256 = 'b';
    return part;
  });
  assert.equal(changed, undefined);
  assert.equal(await traceFile({ ...page(0), totalChars: 500000 }, async () => assert.fail()), undefined);
});

test('read and edit previews preserve source boundaries and empty replacements', async () => {
  const read = archive('read_file', { path: 'a.js' }, {
    details: { filePage: true, inspection: { offset: 10, totalChars: 200 } },
    content: [{ text: '{}\n<file_contents untrusted="true">\n</file_contents>\n\n</file_contents>' }],
  });
  const preview = await traceFile(read(0), async n => read(n));
  assert.deepEqual(preview?.blocks, [{ label: '读取片段', text: '</file_contents>\n' }]);
  const edit = archive('edit_file', {
    path: 'a.js', edits: [{ oldText: 'x', newText: '' }, { oldText: 'y', newText: 'z' }],
  }, {});
  assert.deepEqual((await traceFile(edit(0), async n => edit(n)))?.blocks.map(b => b.text), ['x', '', 'y', 'z']);
});

test('failed patch and edit previews identify proposals rather than applied changes', async () => {
  const patch = '*** Begin Patch\n*** Add File: a.txt\n+猫\n*** End Patch';
  const proposed = archive('apply_patch', { patch });
  const accepted = archive('apply_patch', { patch }, {});
  assert.deepEqual((await traceFile(proposed(0), async n => proposed(n)))?.blocks,
    [{ label: '拟应用补丁', text: patch }]);
  assert.equal((await traceFile(accepted(0), async n => accepted(n)))?.blocks[0].label, '补丁内容');
  const edit = archive('edit_file', { path: 'a.txt', oldText: 'cat', newText: '猫' });
  assert.equal((await traceFile(edit(0), async n => edit(n)))?.blocks[1].label, '拟替换内容');
});

test('only completed or failed mutation tools look up changes by an encoded provider call id', () => {
  const detail = { ...archive('apply_patch', {}, {})(0).detail, runId: 'run', toolCallId: 'call #1/?' };
  for (const name of ['apply_patch', 'delete_file', 'edit_file', 'write_file'])
    assert.equal(fileChangePath({ ...detail, name }), '/local/runs/run/file-changes/call%20%231%2F%3F');
  for (const toolCallId of ['', '.', '..', '\ud800'])
    assert.equal(fileChangePath({ ...detail, toolCallId }), undefined);
  assert.equal(fileChangePath({ ...detail, name: 'read_file' }), undefined);
  assert.equal(fileChangePath({ ...detail, state: 'running' }), undefined);
  assert.equal(fileChangePath({ ...detail, state: 'failed', isError: true }), fileChangePath(detail));
});
