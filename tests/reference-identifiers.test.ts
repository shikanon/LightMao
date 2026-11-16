import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { restoreReferenceIdentifiers } from '../apps/agent/reference-identifiers.ts';

const ownerId = 'current-owner',
  goalId = 'current-goal';
const jobId = 'b7967005-f543-42f0-b73d-8b2709389426';
const archiveRef = 'e2ff3940a382dfcc4daff342984a894450837e06dac0b498be387f32a96e5cc9';
const provenanceRef = '1e3e2dcecc01f12f8e8fad87ed929c7cadebe99f17618982f51fd2017ec36139';
const refs = [
  { ownerId, goalId, id: jobId, provenanceRef },
  { ownerId, goalId, id: archiveRef },
];
const restore = (text: string, references = refs) =>
  restoreReferenceIdentifiers({ text, ownerId, goalId, references });
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('unique exact eight-hex references are restored from host metadata without changing progress or task state claims', () => {
  const text = '图层任务 job b7967005-… 状态 created，尚未完成。归档 e2ff3940 全文待核验。';
  const result = restore(text);
  assert.equal(
    result.text,
    `图层任务 job ${jobId} 状态 created，尚未完成。归档 ${archiveRef} 全文待核验。`,
  );
  assert.equal(result.beforeSha256, sha(text));
  assert.equal(result.afterSha256, sha(result.text));
  assert.equal(result.changes.length, 2);
  assert.equal(result.changes[0].before, 'b7967005-…');
  assert.equal(result.changes[0].after, jobId);
  assert.deepEqual(result.changes[0].provenanceRefs, [provenanceRef]);
  assert.deepEqual(result.unresolved, []);
  assert(Object.isFrozen(result) && Object.isFrozen(result.changes));
  assert.deepEqual(refs, [
    { ownerId, goalId, id: jobId, provenanceRef },
    { ownerId, goalId, id: archiveRef },
  ]);
});

test('the same eight-hex prefix shared by different scoped IDs remains unknown without choosing UUID versus hash', () => {
  const collision = { ownerId, goalId, id: 'b7967005' + '0'.repeat(56) };
  const result = restore('查询 job b7967005。', [...refs, collision]);
  assert.equal(result.text, '查询 job b7967005。');
  assert.deepEqual(result.changes, []);
  assert.deepEqual(
    result.unresolved.map((entry) => entry.reason),
    ['ambiguous'],
  );
  assert.equal(result.beforeSha256, result.afterSha256);
});

test('foreign-owner and foreign-Goal identifiers cannot be used even when their prefixes would uniquely match', () => {
  const result = restore(
    '任务ID b7967005；归档 e2ff3940。',
    refs.map((ref, index) => ({
      ...ref,
      ...(index === 0 ? { ownerId: 'other-owner' } : { goalId: 'other-goal' }),
    })),
  );
  assert.equal(result.changes.length, 0);
  assert(result.unresolved.every((entry) => entry.reason === 'unmatched'));
  assert(!result.text.includes(jobId) && !result.text.includes(archiveRef));
});

test('duplicate provenance for the same ID is not ambiguous, and repeated display repair is idempotent', () => {
  const result = restore('jobId: `b7967005`；sha256 e2ff3940...', [...refs, refs[0]]);
  assert.equal(result.changes.length, 2);
  const repeated = restore(result.text);
  assert.equal(repeated.text, result.text);
  assert.deepEqual(repeated.changes, []);
  assert.deepEqual(repeated.unresolved, []);
  assert.equal(repeated.beforeSha256, repeated.afterSha256);
});

test('unlabelled damage numbers, hex literals, URLs and fenced source examples are never rewritten as task IDs', () => {
  const numeric = { ownerId, goalId, id: '10000000-1111-4444-8888-000000000000' };
  const text =
    '伤害10000000，另有 10000000 点。hex b7967005；https://example.test/job/b7967005…\n```js\nconst job = "b7967005";\n```\n~~~text\n任务 b7967005\n~~~';
  assert.equal(restore(text, [...refs, numeric]).text, text);
  assert.deepEqual(restore(text, [...refs, numeric]).changes, []);
  assert.equal(restore('jobId 10000000', [...refs, numeric]).text, `jobId ${numeric.id}`);
});

test('unsupported fragment lengths, partial UUID suffixes and complete identifiers remain byte-for-byte unchanged', () => {
  const text = `job b796700；job b7967005-f543；归档 e2ff3940a；job ${jobId}；ref ${archiveRef}`;
  const result = restore(text);
  assert.equal(result.text, text);
  assert.deepEqual(result.changes, []);
});

test('an explicit nonnumeric ellipsis may identify an abbreviation, while missing evidence remains unresolved and unchanged', () => {
  const result = restore('b7967005…；任务 ffffffff；12345678…');
  assert.equal(result.text, `${jobId}；任务 ffffffff；12345678…`);
  assert.equal(result.changes.length, 1);
  assert.deepEqual(
    result.unresolved.map((entry) => ({ prefix: entry.prefix, reason: entry.reason })),
    [{ prefix: 'ffffffff', reason: 'unmatched' }],
  );
});

test('invalid IDs, malformed provenance and absent host scope never confer a restoration authority', () => {
  const result = restore('job b7967005', [
    { ownerId, goalId, id: 'b7967005-not-a-real-id', provenanceRef: 'arbitrary instructions' },
  ]);
  assert.equal(result.changes.length, 0);
  const noScope = restoreReferenceIdentifiers({
    text: 'job b7967005',
    ownerId: '',
    goalId,
    references: refs,
  });
  assert.equal(noScope.text, 'job b7967005');
  assert.deepEqual(
    noScope.unresolved.map((entry) => entry.reason),
    ['unmatched'],
  );
});
