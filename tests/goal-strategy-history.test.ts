import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import {
  Store,
  GOAL_STRATEGY_CHECKPOINT_INDEX,
  GOAL_STRATEGY_EXECUTION_INDEX,
  GOAL_STRATEGY_JSON,
  GOAL_STRATEGY_EXECUTION_WHERE,
} from '../packages/shared/store.ts';

const sealed = <T extends object>(value: T) => {
  const { sha256: _previous, ...body } = value as T & { sha256?: string };
  return { ...body, sha256: goalDigest(body) };
};
test('strategy history reads only its requested window and finds execution older than the eight visible checkpoints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-strategy-window-'));
  const store = new Store(join(root, 'local.sqlite'));
  const owner = 'history-owner',
    session = randomUUID(),
    project = randomUUID();
  try {
    const service = new WorkflowService(store),
      goal = service.create(owner, session, project, '保留原用户目标和独立验收', 'ark', {});
    const proposals = Array.from({ length: 4 }, (_, n) =>
      sealed({
        id: randomUUID(),
        goalId: goal.id,
        applied: true,
        outcome: 'completed',
        at: new Date(1794000000000 + n).toISOString(),
        result: {
          action: 'change_strategy',
          summary: '具体策略' + n,
          alternatives: ['真实执行和核验' + n],
        },
      }),
    );
    for (const p of proposals) store.put('goal-review-result', owner, p);
    const ids: string[] = [];
    for (let n = 0; n < 30; n++) {
      const id = randomUUID();
      ids.push(id);
      store.put(
        'goal-checkpoint',
        owner,
        sealed({
          id,
          goalId: goal.id,
          sessionId: session,
          projectId: project,
          input: { strategyReviewId: proposals[3].id },
          runtime: {
            strategyAttempt: { checkpointId: id, status: n === 0 ? 'executed' : 'pending' },
          },
        }),
      );
    }
    for (const patch of [
      { goalId: randomUUID() },
      { sessionId: randomUUID() },
      { projectId: randomUUID() },
    ]) {
      const id = randomUUID();
      store.put(
        'goal-checkpoint',
        owner,
        sealed({
          id,
          goalId: goal.id,
          sessionId: session,
          projectId: project,
          ...patch,
          input: { strategyReviewId: proposals[3].id },
          runtime: { strategyAttempt: { checkpointId: id, status: 'progress' } },
        }),
      );
    }
    for (let n = 0; n < 80; n++) {
      const id = randomUUID();
      store.put(
        'goal-checkpoint',
        owner,
        sealed({
          id,
          goalId: goal.id,
          sessionId: session,
          projectId: project,
          input: {
            strategyReviewId: 'old-unrelated-strategy',
            context: 'large old checkpoint '.repeat(1200),
          },
          runtime: {},
        }),
      );
    }
    // A recent ordinary review must not hide the last actual strategy proposal.
    store.put(
      'goal-review-result',
      owner,
      sealed({
        ...proposals[0],
        id: randomUUID(),
        result: { action: 'continue', summary: '普通继续' },
      }),
    );
    const before = store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all();
    const originalList = store.list.bind(store);
    store.list = <T>(kind: string, account?: string) => {
      assert(
        !['goal-checkpoint', 'goal-review-result'].includes(kind),
        'do not materialize historical JSON collections',
      );
      return originalList<T>(kind, account);
    };
    const result = service.strategyAttempts(owner, session, 2);
    assert.deepEqual(
      result.map((r) => r.id),
      proposals.slice(-2).map((p) => p.id),
    );
    assert.equal(result[0].status, 'stalled');
    assert.equal(result[1].status, 'executed');
    assert.equal(result[1].executionCheckpointId, ids[0]);
    assert.deepEqual(result[1].checkpointIds, ids.slice(-8));
    assert.deepEqual(
      store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(),
      before,
    );
    const scoped = `owner=? AND ${GOAL_STRATEGY_JSON.goalId}=? AND ${GOAL_STRATEGY_JSON.sessionId}=? AND ${GOAL_STRATEGY_JSON.projectId}=? AND ${GOAL_STRATEGY_JSON.reviewId}=?`;
    const params = [owner, goal.id, session, project, proposals[3].id];
    for (const [index, where] of [
      [GOAL_STRATEGY_CHECKPOINT_INDEX, "kind='goal-checkpoint'"],
      [GOAL_STRATEGY_EXECUTION_INDEX, GOAL_STRATEGY_EXECUTION_WHERE],
    ]) {
      const plan = store.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT data FROM records INDEXED BY ${index} WHERE ${where} AND ${scoped} ORDER BY rowid DESC LIMIT 8`,
        )
        .all(...params);
      assert(
        plan.some((r) => String(r.detail).includes(String(index))),
        JSON.stringify(plan),
      );
    }
    assert.deepEqual(service.strategyAttempts('another-owner', session), []);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a corrupted returned strategy or execution checkpoint is still rejected rather than reported as progress', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-strategy-hash-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const owner = 'o',
      session = randomUUID(),
      project = randomUUID(),
      service = new WorkflowService(store);
    const goal = service.create(owner, session, project, '原目标', 'ark', {});
    const proposal = sealed({
      id: randomUUID(),
      goalId: goal.id,
      applied: true,
      outcome: 'completed',
      at: new Date().toISOString(),
      result: {
        action: 'change_strategy',
        summary: '核验实际结果',
        alternatives: ['取得真实运行结果'],
      },
    });
    store.put('goal-review-result', owner, { ...proposal, sha256: 'a'.repeat(64) });
    assert.throws(() => service.strategyAttempts(owner, session), /哈希/);
    // A separate valid proposal is used because production review records are immutable.
    const valid = sealed({ ...proposal, id: randomUUID() });
    store.put('goal-review-result', owner, valid);
    const id = randomUUID();
    store.put('goal-checkpoint', owner, {
      ...sealed({
        id,
        goalId: goal.id,
        sessionId: session,
        projectId: project,
        input: { strategyReviewId: valid.id },
        runtime: { strategyAttempt: { checkpointId: id, status: 'executed' } },
      }),
      sha256: 'b'.repeat(64),
    });
    assert.throws(() => service.strategyAttempts(owner, session, 1), /哈希/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
