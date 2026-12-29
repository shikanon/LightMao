import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import type { Run } from '../packages/shared/types.ts';
async function fixture(fn: (service: WorkflowService, store: Store) => Promise<void> | void) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-workflow-')),
    store = new Store(join(dir, 'local.sqlite'));
  try {
    await fn(new WorkflowService(store), store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const run = (id: string, goalId: string, status: Run['status'] = 'completed'): Run => ({
  id,
  goalId,
  sessionId: 'session',
  projectId: 'project',
  status,
  mode: 'ark',
  prompt: '自然目标',
  startedAt: new Date().toISOString(),
  text: '尚未完成',
  toolCount: 1,
});
test('Plan persists owner-scoped acceptance steps, forbids invented completion in readonly mode and requires exact approval revision', () =>
  fixture((s) => {
    const p = s.plan(
      'alice',
      'session',
      'project',
      {
        objective: '做一个冲刺游戏',
        steps: [
          {
            id: 'build',
            text: '实现移动与冲刺',
            status: 'pending',
            acceptance: '实际输入能移动并有冲刺冷却',
          },
        ],
      },
      true,
    );
    assert.equal(s.view('bob', 'session').plan, undefined);
    assert.throws(() => s.approvePlan('alice', 'session', p.revision + 1));
    assert(s.approvePlan('alice', 'session', p.revision).approvedAt);
    assert.throws(() =>
      s.plan(
        'alice',
        'session',
        'project',
        { objective: 'x', steps: [{ id: 'x', text: 'x', status: 'completed', acceptance: 'x' }] },
        true,
      ),
    );
  }));
test('historical Goal round settings do not stop continuous execution or manufacture completion', () =>
  fixture((s) => {
    let g = s.create('alice', 'session', 'project', '完成可玩游戏', 'ark', {
      maxRounds: 2,
      evidencePolicy: 'runtime',
    });
    s.begin('alice', g.id, 'r1');
    s.finishRun('alice', run('r1', g.id));
    g = s.goal('alice', 'session')!;
    assert.equal(g.status, 'active');
    assert(g.nextRunAt);
    assert.throws(() =>
      s.complete('alice', 'session', [{ kind: 'file', ref: 'main.gd', summary: 'exists' }]),
    );
    s.begin('alice', g.id, 'r2');
    s.finishRun('alice', run('r2', g.id));
    g = s.goal('alice', 'session')!;
    assert.equal(g.status, 'active');
    assert.equal(g.rounds, 2);
    assert.equal(s.begin('alice', g.id, 'r3').rounds, 3);
    assert.equal(g.executionPolicy, 'continuous-v1');
    assert.equal(s.view('bob', 'session').goal, undefined);
  }));
test('paused or restarted goals retain objective without replaying unknown effects or dispatching idle continuations', () =>
  fixture((s, store) => {
    const g = s.create('alice', 'session', 'project', '保留当前目标', 'ark', {
      maxRounds: 3,
      evidencePolicy: 'artifact',
    });
    const current = s.begin('alice', g.id, 'r1');
    assert.throws(() => s.control('alice', 'session', 'pause', current.revision - 1));
    s.control('alice', 'session', 'pause', current.revision);
    s.finishRun('alice', run('r1', g.id, 'cancelled'));
    const paused = s.goal('alice', 'session')!;
    assert.equal(paused.status, 'paused');
    assert.equal(s.due().length, 0);
    s.control('alice', 'session', 'resume', paused.revision);
    const restarted = new WorkflowService(store);
    const restored = restarted.goal('alice', 'session')!;
    assert.equal(restored.status, 'interrupted');
    assert.equal(restored.objective, '保留当前目标');
    assert.equal(restored.rounds, 1);
    assert.equal(restarted.due().length, 0);
  }));
test('capability requests wait for explicit approval, are owner scoped and do not authorize tools by themselves', () =>
  fixture((s) => {
    const g = s.create('alice', 'session', 'project', '实现游戏', 'ark', {
      maxRounds: 3,
      evidencePolicy: 'artifact',
    });
    s.begin('alice', g.id, 'r1');
    const r = s.request('alice', 'session', 'project', 'writer', '需要写入游戏代码');
    assert.equal(s.goal('alice', 'session')!.status, 'waiting_permission');
    assert.equal(s.view('bob', 'session').requests.length, 0);
    assert.throws(() => s.resolve('bob', 'session', r.id, true));
    assert.equal(s.request('alice', 'session', 'project', 'writer', 'still needed').id, r.id);
    s.finishRun('alice', run('r1', g.id));
    assert.equal(s.due().length, 0);
    s.resolve('alice', 'session', r.id, true);
    assert.equal(s.goal('alice', 'session')!.status, 'active');
    assert.equal(s.due().length, 1);
  }));

test('declining a capability pauses the goal, and extra rounds never bypass an unresolved permission', () =>
  fixture((s) => {
    const goal = s.create('alice', 'session', 'project', '实现游戏', 'ark', {
      maxRounds: 1,
      evidencePolicy: 'artifact',
    });
    s.begin('alice', goal.id, 'r1');
    const request = s.request('alice', 'session', 'project', 'writer', '需要写入');
    s.finishRun('alice', run('r1', goal.id));
    let current = s.goal('alice', 'session')!;
    s.extendBudget('alice', 'session', current.revision, 2);
    assert.equal(s.goal('alice', 'session')!.status, 'waiting_permission');
    assert.equal(s.due().length, 0);
    s.resolve('alice', 'session', request.id, false);
    current = s.goal('alice', 'session')!;
    assert.equal(current.status, 'paused');
    assert.equal(s.due().length, 0);
    assert.equal(s.view('alice', 'session').requests.length, 0);
    s.control('alice', 'session', 'resume', current.revision);
    assert.equal(s.due().length, 1);
  }));

test('continuous Goal slots serve the oldest ready continuation instead of repeatedly favoring the oldest stored Goal', () =>
  fixture((_unused, store) => {
    let clock = Date.UTC(2026, 10, 6, 12);
    const service = new WorkflowService(store, () => clock);
    const old = service.create('alice', 'old', 'project', '旧的持续制作目标', 'ark', {
      evidencePolicy: 'artifact',
    });
    const newer = service.create('alice', 'new', 'project', '独立新建的制作目标', 'ark', {
      evidencePolicy: 'artifact',
    });
    const finish = (goal: typeof old, id: string) => {
      service.begin('alice', goal.id, id);
      service.finishRun('alice', { ...run(id, goal.id), sessionId: goal.sessionId });
    };
    finish(old, 'old-1');
    clock += 2000;
    finish(newer, 'new-1');
    clock += 2000;
    finish(old, 'old-2');
    clock += 2000;
    const before = store.db
      .prepare(
        "SELECT id,data FROM records WHERE kind IN ('agent-goal','goal-contract') ORDER BY kind,id",
      )
      .all();
    assert.deepEqual(
      service.due().map((g) => g.id),
      [newer.id, old.id],
    );
    assert.deepEqual(
      store.db
        .prepare(
          "SELECT id,data FROM records WHERE kind IN ('agent-goal','goal-contract') ORDER BY kind,id",
        )
        .all(),
      before,
      'queue inspection does not mutate original records',
    );
    finish(newer, 'new-2');
    clock += 2000;
    assert.deepEqual(
      service.due().map((g) => g.id),
      [old.id, newer.id],
      'the next completed round yields to the still waiting Goal',
    );
    const current = service.goal('alice', 'old')!;
    service.control('alice', 'old', 'pause', current.revision);
    assert.deepEqual(
      service.due().map((g) => g.id),
      [newer.id],
      'fairness does not resume a user pause',
    );
    store.put('agent-goal', 'alice', {
      ...service.goal('alice', 'new')!,
      creditState: { status: 'unknown' },
    });
    assert.deepEqual(service.due(), [], 'unknown credit still prevents dispatch');
  }));

test('pending Goal reviews use request update order rather than Goal creation order without claiming or charging a review', () =>
  fixture((_unused, store) => {
    let clock = Date.UTC(2026, 10, 6, 13);
    const service = new WorkflowService(store, () => clock);
    const older = service.create('alice', 'old-review', 'project', '先创建的目标', 'ark', {
      evidencePolicy: 'artifact',
    });
    service.enableSupervision('alice', 'old-review', {});
    const newer = service.create(
      'alice',
      'new-review',
      'project',
      '后创建但先等待评审的目标',
      'ark',
      { evidencePolicy: 'artifact' },
    );
    service.enableSupervision('alice', 'new-review', {});
    service.begin('alice', older.id, 'review-main-old');
    service.begin('alice', newer.id, 'review-main-new');
    clock += 2000;
    service.finishRun('alice', { ...run('review-main-new', newer.id), sessionId: newer.sessionId });
    clock += 2000;
    service.finishRun('alice', { ...run('review-main-old', older.id), sessionId: older.sessionId });
    const before = store.db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id').all();
    assert.deepEqual(
      service.reviewDue().map((g) => g.id),
      [newer.id, older.id],
    );
    assert.deepEqual(
      store.db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id').all(),
      before,
    );
    assert.equal(store.list('goal-review-intent', 'alice').length, 0);
    assert.equal(store.list('goal-review-usage', 'alice').length, 0);
  }));

test('long original requests and amendments remain intact through supervised Goal creation', async()=>fixture(s=>{
  const objective='目标'.repeat(7999)+'完成';
  const goal=s.create('owner','s','p',objective,'ark',{evidencePolicy:'artifact'});
  assert.equal(goal.objective,objective);
  s.enableSupervision('owner','s');
  const amended=s.amend('owner','s','增加'.repeat(4200)+'验收','m2');
  assert.equal(amended.userConstraints?.[0].text.length,8402);
  assert.equal(amended.objective,objective);
}));
