import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import { GoalReviewCapacityError } from '../apps/agent/goal-supervisor-protocol.ts';

test('legal large goals and plans fit supervision; oversized amendments fail before changing Goal, contract, plan or review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-review-admission-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const workflows = new WorkflowService(store);
  try {
    const goal = workflows.create(
      'owner',
      'session',
      'project',
      '原始完整目标'.repeat(666),
      'demo',
      {},
    );
    workflows.plan('owner', 'session', 'project', {
      objective: goal.objective,
      steps: Array.from({ length: 12 }, (_, index) => ({
        id: 'step-' + index,
        status: 'pending',
        text: '步'.repeat(400),
        acceptance: '验'.repeat(600),
      })),
    });
    workflows.amend('owner', 'session', '约'.repeat(3000), 'long-constraint');
    let current = workflows.goal('owner', 'session')!;
    const snapshot = mainReviewSnapshot(current, workflows.view('owner', 'session').plan, []);
    assert.equal(snapshot.contract.objective, goal.objective);
    assert.equal(snapshot.contract.userConstraints[0], '约'.repeat(3000));
    assert.equal(snapshot.plan!.steps.length, 12);
    let rejected = false;
    for (let index = 0; index < 32; index++) {
      const before = store.db
        .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id,owner')
        .all();
      try {
        workflows.amend('owner', 'session', '原'.repeat(5990) + index, 'constraint-' + index);
      } catch (error) {
        assert(error instanceof GoalReviewCapacityError);
        assert.equal(error.submission, 'not_started');
        assert.equal(error.outcome, 'known_local_capacity_rejection');
        assert.deepEqual(
          store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id,owner').all(),
          before,
          'rejection must precede cancelReview, contract append or any Goal mutation',
        );
        rejected = true;
        break;
      }
    }
    assert(rejected, 'the fixed contract must remain reviewable within the same258k policy');
    current = workflows.goal('owner', 'session')!;
    assert.equal(current.status, 'active');
    assert.equal(current.evidence.length, 0);
    assert(current.userConstraints!.length < 32);
    assert.equal(current.userConstraints![0].text, '约'.repeat(3000));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
