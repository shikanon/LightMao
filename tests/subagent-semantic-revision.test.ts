import test from 'node:test';
import assert from 'node:assert/strict';
import { SubagentSemanticRevision } from '../apps/agent/subagent-semantic-revision.ts';

test('a semantic read survives automatic transcript and host-observation checkpoints', () => {
  const revisions = new SubagentSemanticRevision();
  revisions.observe(148);
  revisions.committed(149, false);
  revisions.committed(150, false);
  assert.doesNotThrow(() => revisions.assertCurrent(148, 150));
  revisions.committed(151, true);
  revisions.committed(152, false);
  assert.doesNotThrow(() => revisions.assertCurrent(151, 152));
  assert.throws(() => revisions.assertCurrent(148, 152), /语义记忆修订/);
});

test('each semantic commit consumes prior reads even for identical semantic data', () => {
  const revisions = new SubagentSemanticRevision();
  revisions.observe(4);
  revisions.assertCurrent(4, 4);
  revisions.committed(5, true);
  revisions.committed(6, false);
  assert.throws(() => revisions.assertCurrent(4, 6));
  revisions.observe(6);
  assert.doesNotThrow(() => revisions.assertCurrent(6, 6));
});

test('read receipts remain scoped to one live worker; a resumed worker needs a current read', () => {
  const original = new SubagentSemanticRevision();
  original.observe(148);
  original.committed(150, false);
  const resumed = new SubagentSemanticRevision();
  resumed.observe(150);
  assert.doesNotThrow(() => original.assertCurrent(148, 150));
  assert.doesNotThrow(() => resumed.assertCurrent(150, 150));
  assert.throws(() => resumed.assertCurrent(148, 150));
});

test('bounded expired receipts require another read, and current legacy checkpoint handles still work', () => {
  const revisions = new SubagentSemanticRevision();
  revisions.observe(0);
  for (let i = 1; i <= 130; i++) revisions.committed(i, false);
  assert.doesNotThrow(() => revisions.assertCurrent(130, 130));
  assert.throws(() => revisions.assertCurrent(0, 130));
  for (const bad of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => revisions.observe(bad));
    assert.throws(() => revisions.assertCurrent(bad, 130));
  }
});

test('a stale semantic draft requires an explicit read even as automatic checkpoints advance', () => {
  const revisions = new SubagentSemanticRevision();
  revisions.observe(238);
  revisions.committed(240, false);
  revisions.assertCurrent(238, 240);
  revisions.committed(241, true);
  revisions.committed(243, false);
  assert.throws(() => revisions.assertCurrent(238, 243), {
    code: 'SUBAGENT_MEMORY_READ_REQUIRED',
  });
  assert.equal(revisions.requiresRead, true);
  revisions.committed(245, false);
  assert.throws(() => revisions.assertCurrent(245, 245), {
    code: 'SUBAGENT_MEMORY_READ_REQUIRED',
  });
  revisions.observe(245);
  revisions.committed(247, false);
  assert.equal(revisions.requiresRead, false);
  assert.doesNotThrow(() => revisions.assertCurrent(245, 247));
});
