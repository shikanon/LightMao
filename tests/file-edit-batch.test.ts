import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { replaceExactFileEdits } from '../apps/agent/file-edit-batch.ts';
import { createProjectTools, editProjectFileBatch } from '../apps/agent/sandbox.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { executionFocusAllows, executionFocusPayload } from '../apps/agent/goal-execution-focus.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const before = 'kind=old; slot=old-slot; untouched=ok';
const edits = [
  { oldText: 'kind=old', newText: 'kind=new-slot' },
  { oldText: 'slot=old-slot', newText: 'slot=new' },
];
const after = 'kind=new-slot; slot=new; untouched=ok';

test('batch anchors resolve against original source without cascading or changing untouched text', () => {
  assert.equal(replaceExactFileEdits(before, [edits[0]]),
    'kind=new-slot; slot=old-slot; untouched=ok');
  assert.equal(replaceExactFileEdits('α=old; β=remove', [{ oldText: '; β=remove', newText: '' }]), 'α=old');
  assert.equal(replaceExactFileEdits(before, edits), after);
  assert.equal(replaceExactFileEdits(before, edits.toReversed()), after);
  assert.equal(replaceExactFileEdits('α=old; β=remove', [
    { oldText: 'α=old', newText: 'α=新' },
    { oldText: '; β=remove', newText: '' },
  ]), 'α=新');
});

test('batch rejects missing, repeated, overlapping and malformed original-source anchors', () => {
  for (const changes of [
    [{ oldText: 'kind=old', newText: 'new' }, { oldText: 'missing', newText: 'new' }],
    [{ oldText: 'old', newText: 'new' }, { oldText: 'untouched=ok', newText: 'new' }],
    [{ oldText: 'kind=old', newText: 'new' }, { oldText: 'kind=old;', newText: 'new' }],
    [{ oldText: 'kind=old', newText: 'new' }, { oldText: 'kind=old', newText: 'other' }],
    [{ oldText: '', newText: 'new' }, { oldText: 'slot=old-slot', newText: 'new' }],
    [{ oldText: 'kind=old', newText: 'new', additional: true }, edits[1]],
    [],
    Array.from({ length: 9 }, () => edits[0]),
  ]) assert.throws(() => replaceExactFileEdits(before, changes));
  const large = Array.from({ length: 5 }, (_, n) => ({
    oldText: String(n) + 'x'.repeat(7999), newText: '',
  }));
  assert.throws(() => replaceExactFileEdits(large.map((e) => e.oldText).join(';'), large));
  assert.throws(() => replaceExactFileEdits(before, [
    { ...edits[0], newText: 'x'.repeat(20000) },
    { ...edits[1], newText: 'x'.repeat(20000) },
  ]));
});

test('singleton array uses current SHA and the same atomic guards without changing other text', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-singleton-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = 'contract.json', input = { path, expectedSha256: hash(before), edits: [edits[0]] };
  await writeFile(join(root, path), before);
  for (const bad of [
    { ...input, expectedSha256: '0'.repeat(64) },
    { path, edits: input.edits },
    { ...input, edits: [] },
    { ...input, oldText: edits[0].oldText },
    { ...input, newText: edits[0].newText },
    { ...input, edits: [{ oldText: 'missing', newText: 'new' }] },
    { ...input, edits: [{ oldText: 'old', newText: 'new' }] },
  ]) {
    await assert.rejects(editProjectFileBatch(root, bad));
    assert.equal(await readFile(join(root, path), 'utf8'), before);
  }
  const result = await editProjectFileBatch(root, input);
  const expected = 'kind=new-slot; slot=old-slot; untouched=ok';
  assert.equal(result.editCount, 1);
  assert.equal(result.previousSha256, hash(before));
  assert.equal(result.sha256, hash(expected));
  assert.equal(await readFile(join(root, path), 'utf8'), expected);
  await assert.rejects(editProjectFileBatch(root, input));
  assert.equal(await readFile(join(root, path), 'utf8'), expected);
});

test('concurrent singleton arrays commit at most one edit of their original version', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-singleton-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = 'contract.json';
  await writeFile(join(root, path), before);
  const results = await Promise.allSettled(edits.map(edit =>
    editProjectFileBatch(root, { path, expectedSha256: hash(before), edits: [edit] })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert(['kind=new-slot; slot=old-slot; untouched=ok', 'kind=old; slot=new; untouched=ok']
    .includes(await readFile(join(root, path), 'utf8')));
});

test('direct sandbox batch commits once and preserves the original file on every rejected batch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-batch-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = 'contract.json';
  await writeFile(join(root, path), before);
  const input = { path, expectedSha256: hash(before), edits };
  for (const bad of [
    { ...input, expectedSha256: '0'.repeat(64) },
    { path, edits },
    { ...input, oldText: edits[0].oldText, newText: edits[0].newText },
    { ...input, edits: [edits[0], { oldText: 'absent', newText: 'new' }] },
    { ...input, edits: [edits[0], { oldText: 'kind=old;', newText: 'new' }] },
  ]) {
    await assert.rejects(editProjectFileBatch(root, bad));
    assert.equal(await readFile(join(root, path), 'utf8'), before);
  }
  const result = await editProjectFileBatch(root, input);
  assert.equal(result.previousSha256, hash(before));
  assert.equal(result.sha256, hash(after));
  assert.equal(result.editCount, 2);
  assert.equal(await readFile(join(root, path), 'utf8'), after);
});

test('direct sandbox concurrent batches cannot both commit against the same original SHA', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-batch-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = 'contract.json';
  await writeFile(join(root, path), before);
  const results = await Promise.allSettled([
    editProjectFileBatch(root, { path, expectedSha256: hash(before), edits }),
    editProjectFileBatch(root, {
      path, expectedSha256: hash(before),
      edits: edits.map((edit) => ({ ...edit, newText: edit.newText + '-other' })),
    }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  const current = await readFile(join(root, path), 'utf8');
  assert([after, 'kind=new-slot-other; slot=new-other; untouched=ok'].includes(current));
});

test('focused single-fragment execution does not accept batch or mixed edit authority', () => {
  const focus = {
    tools: ['edit_file'],
    editable: [{ path: 'main.js', fileSha256: hash(before), contents: before }],
  } as Parameters<typeof executionFocusAllows>[0];
  const single = {
    path: 'main.js', expectedSha256: hash(before),
    oldText: edits[0].oldText, newText: edits[0].newText,
  };
  assert(executionFocusAllows(focus, 'edit_file', single));
  assert.equal(executionFocusAllows(focus, 'edit_file', { ...single, edits }), false);
  assert.equal(executionFocusAllows(focus, 'edit_file', {
    path: 'main.js', expectedSha256: hash(before), edits,
  }), false);
  assert.equal(executionFocusAllows(focus, 'edit_file', {
    path: 'main.js', expectedSha256: hash(before), edits: [edits[0]],
  }), false);
});

test('contract repair accepts singleton arrays only within its bound current editable pages', () => {
  const path = 'docs/game-contract.json';
  const focus = {
    tools: ['edit_file'], contractRepair: true,
    editBinding: { path, expectedSha256: hash(before) },
    editable: [{ path, fileSha256: hash(before), contents: before }],
    contextPages: [{ path: 'read-only.json', fileSha256: hash('context=old'), contents: 'context=old' }],
  } as Parameters<typeof executionFocusAllows>[0];
  const input = { path, expectedSha256: hash(before), edits: [edits[0]] };
  assert(executionFocusAllows(focus, 'edit_file', input));
  for (const bad of [
    { ...input, path: 'main.js' },
    { ...input, expectedSha256: hash('old version') },
    { ...input, oldText: edits[0].oldText },
    { ...input, newText: edits[0].newText },
    { ...input, edits: [] },
    { ...input, edits: [{ oldText: 'context=old', newText: 'new' }] },
  ]) assert.equal(executionFocusAllows(focus, 'edit_file', bad), false);
});

test('project edit schema still projects to the existing focused single-fragment wire request', () => {
  const edit = createProjectTools('/unused', ['edit_file'], {} as IsolatedExecutor)[0];
  const focus = {
    text: 'scoped edit fixture',
    tools: ['edit_file'],
    editBinding: { path: 'main.js', expectedSha256: hash(before) },
  } as Parameters<typeof executionFocusPayload>[1];
  const projected = executionFocusPayload({
    messages: [{ role: 'system', content: focus.text }],
    tools: [{ type: 'function', function: { name: edit.name, parameters: edit.parameters } }],
  }, focus)!;
  const parameters = projected.tools[0].function.parameters;
  assert.equal(parameters.type, 'object');
  assert.equal(parameters.properties.oldText.type, 'string');
  assert.equal(parameters.properties.newText.type, 'string');
  assert.deepEqual(parameters.required, ['oldText', 'newText']);
  assert.equal(parameters.properties.edits, undefined);
});
