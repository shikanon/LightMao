import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import { buildGoalReviewPrompt, parseGoalReviewInput } from '../apps/agent/goal-supervisor-protocol.ts';
import type { AgentGoal } from '../packages/shared/types.ts';

const owner = 'anchor-owner', session = 'anchor-session', project = 'anchor-project';
const objective = '根据录屏复刻游戏并核对实际运行、画面与声音';
const steps = [{
  id: 'loading-hypothesis', text: '检查音频模块是否缺失；如缺失则修复入口',
  acceptance: '当前入口加载并产生可听输出', status: 'pending' as const,
}];
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lm-anchor-provenance-'));
  const store = new Store(join(root, 'local.sqlite'));
  const service = new WorkflowService(store);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const rows = () => JSON.stringify(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all());
  return { store, service, rows };
}

test('canonical initial model anchors retain their provenance and exact text in a read-only supervisor snapshot', async (t) => {
  const f = await fixture(t);
  const goal = f.service.create(owner, session, project, objective, 'ark', {});
  f.service.plan(owner, session, project, { objective, steps });
  const current = f.service.begin(owner, goal.id, 'main-1');
  const before = f.rows();
  const messages = [{ role: 'assistant' as const, text: '当前源码已内联音频，真实试玩已通过；尚未完成声画验收。' }];
  const input = mainReviewSnapshot(current, f.service.view(owner, session).plan, messages);
  assert.equal(current.acceptanceAnchorProvenance, 'initial-model-plan');
  assert.equal(input.contract.acceptanceAnchorProvenance, 'initial-model-plan');
  assert.deepEqual(input.contract.acceptanceAnchors, steps.map((s) => s.text + '；验收：' + s.acceptance));
  assert.equal(input.contract.objective, objective);
  assert.deepEqual(input.contract.userConstraints, []);
  assert.deepEqual(input.conversation, messages);
  const prompt = buildGoalReviewPrompt(input);
  assert(prompt.includes('初始模型计划，不是用户追加约束'));
  assert(prompt.includes('实现假设须结合后续主干报告核对'));
  assert.equal(f.rows(), before);
});

test('explicitly approved plans remain approved and a cache cannot promote model anchors', async (t) => {
  const f = await fixture(t);
  const plan = f.service.plan(owner, session, project, { objective, steps }, true);
  f.service.approvePlan(owner, session, plan.revision);
  const approved = f.service.create(owner, session, project, objective, 'ark', {});
  assert.equal(approved.acceptanceAnchorProvenance, 'approved-plan');
  assert.equal(mainReviewSnapshot(approved, undefined, []).contract.acceptanceAnchorProvenance, 'approved-plan');

  const other = f.service.create(owner, 'other-session', project, objective, 'ark', {});
  f.service.plan(owner, 'other-session', project, { objective, steps });
  f.store.put('agent-goal', owner, { ...other, acceptanceAnchorProvenance: 'approved-plan' });
  const checked = f.service.begin(owner, other.id, 'main-2');
  assert.equal(checked.acceptanceAnchorProvenance, 'initial-model-plan');
  const outline = f.store.get<any>('goal-outline', other.id, owner)!;
  assert.throws(
    () => f.store.put('goal-outline', owner, { ...outline, provenance: 'approved-plan' }),
    /immutable goal record/,
  );
  assert.deepEqual(f.store.get('goal-outline', other.id, owner), outline);
});

test('legacy absent provenance remains unknown and does not change immutable reply parsing', async (t) => {
  const f = await fixture(t);
  const goal = f.service.create(owner, session, project, objective, 'ark', {});
  const legacy: AgentGoal = { ...goal, acceptanceAnchors: steps };
  delete legacy.acceptanceAnchorProvenance;
  const before = structuredClone(legacy);
  const input = mainReviewSnapshot(legacy, undefined, []);
  assert.equal(input.contract.acceptanceAnchorProvenance, 'unknown');
  assert.deepEqual(legacy, before);
  const oldInput = structuredClone(input);
  delete oldInput.contract.acceptanceAnchorProvenance;
  assert.deepEqual(parseGoalReviewInput(oldInput), oldInput);
  assert(buildGoalReviewPrompt(oldInput).includes('来源缺失或unknown不能推定用户批准'));
  assert.throws(() => parseGoalReviewInput({
    ...input, contract: { ...input.contract, acceptanceAnchorProvenance: 'user-request' },
  }));
  f.store.put('agent-goal', owner, { ...goal, acceptanceAnchorProvenance: 'approved-plan' });
  assert.equal(f.service.begin(owner, goal.id, 'legacy-main').acceptanceAnchorProvenance, undefined);
});
