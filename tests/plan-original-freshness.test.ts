import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import type { GoalEvidence, PlanStep } from '../packages/shared/types.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const state = { sourceVersion: sha('source'), environmentVersion: sha('environment') };
const phase: PlanStep = { id: 'visual', text: '核对原结果', acceptance: '原评分满足门槛',
  status: 'completed', action: 'assess',
  target: { kind: 'visual', scope: 'whole-game', referenceId: 'original-reference',
    referenceVersion: sha('reference') },
  expectedEvidence: [{ kind: 'visual-assessment', ref: 'original-job', minScore: 60 }] };
const observed = (): GoalEvidence => ({ ...state, kind: 'visual-assessment', ref: 'original-job',
  sha256: state.sourceVersion, summary: '原评分62',
  assessment: { scope: 'sampled-reference-stages', referenceId: 'original-reference',
    referenceVersion: sha('reference'), receiptSha256: sha('original-output'), score: 62,
    wholeGameVerified: false } });

async function fixture(work: (service: WorkflowService, store: Store) => Promise<void>) {
  const root = mkdtempSync('/tmp/lm-plan-original-freshness-'), store = new Store(root + '/local.sqlite');
  try {
    const service = new WorkflowService(store);
    const goal = service.create('owner', 'session', 'project', '完整游戏复刻', 'ark', { evidencePolicy: 'artifact' });
    service.begin('owner', goal.id, 'run');
    service.checkpoint('owner', goal.id, 'run', { phase: 'start', ...state });
    service.plan('owner', 'session', 'project', { steps: [{ ...phase, status: 'in_progress' }] });
    await service.planWithVerification('owner', 'session', 'project', { steps: [phase] }, false, async () => [observed()]);
    await work(service, store);
    assert.equal(service.goal('owner', 'session')?.status, 'active');
    assert.equal(store.list('goal-completion-candidate').length, 0);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
}

for (const failure of ['original-failed', 'missing-current-evidence', 'score-below-gate'])
  test(`same-runtime completed submission rereads original and refuses ${failure} atomically`, () =>
    fixture(async service => {
      const before = structuredClone(service.view('owner', 'session').plan);
      let calls = 0;
      await assert.rejects(() => service.planWithVerification('owner', 'session', 'project',
        { steps: [{ ...phase, text: '改写说明不改变动作' }] }, false, async (refs, context) => {
          calls++; assert.deepEqual(refs, [{ kind: 'visual-assessment', ref: 'original-job' }]);
          assert.equal(context?.purpose, 'plan-step');
          if (failure === 'original-failed') throw Error('原任务状态未知，不能校准');
          if (failure === 'missing-current-evidence') return [];
          return [{ ...observed(), assessment: { ...observed().assessment!, score: 40 } }];
        }), /原任务状态未知|缺少当前源码/);
      assert.equal(calls, 1);
      assert.deepEqual(service.view('owner', 'session').plan, before);
    }));

test('fresh changed output replaces a same-definition receipt, unchanged output preserves it after reread', () =>
  fixture(async service => {
    const before = structuredClone(service.view('owner', 'session').plan!);
    const changed = { ...observed(), assessment: { ...observed().assessment!,
      receiptSha256: sha('new-original-output'), score: 72 } };
    let calls = 0;
    const fresh = await service.planWithVerification('owner', 'session', 'project',
      { steps: [{ ...phase, text: '另一种说法' }] }, false, async () => { calls++; return [changed]; });
    assert.equal(calls, 1);
    assert.equal(planStepDefinitionHash(fresh.steps[0]), planStepDefinitionHash(before.steps[0]));
    assert.equal(fresh.steps[0].completion?.evidence[0].assessment?.receiptSha256, sha('new-original-output'));
    assert.notDeepEqual(fresh.steps[0].completion, before.steps[0].completion);
    const again = await service.planWithVerification('owner', 'session', 'project',
      { steps: [{ ...phase, text: '修复回读试玩只是解释' }] }, false, async () => { calls++; return [changed]; });
    assert.equal(calls, 2);
    assert.deepEqual(again.steps[0].completion, fresh.steps[0].completion);
    assert.equal(before.steps[0].completion?.evidence[0].assessment?.score, 62);
  }));

test('unspecified evidence ref uses the same-definition old original address only for fresh host read', async () => {
  const noRef = { ...phase, expectedEvidence: [{ kind: 'visual-assessment' as const, minScore: 60 }] };
  await fixture(async service => {
    const goal = service.goal('owner', 'session')!;
    service.checkpoint('owner', goal.id, 'run', { phase: 'tool', ...state,
      verifiedEvidence: [{ ...observed(), sha256: state.sourceVersion }] });
    await service.planWithVerification('owner', 'session', 'project', { steps: [noRef] }, false, async () => [observed()]);
    let refs: unknown;
    const original = structuredClone(service.view('owner', 'session').plan!);
    const fresh = await service.planWithVerification('owner', 'session', 'project',
      { steps: [{ ...noRef, text: '回读原任务' }] }, false, async requested => {
        refs = requested; return [observed()];
      });
    assert.deepEqual(refs, [{ kind: 'visual-assessment', ref: 'original-job' }]);
    assert.deepEqual(fresh.steps[0].completion, original.steps[0].completion);
  });
});

test('same-runtime async plan drift cannot consume fresh evidence into a different plan', () =>
  fixture(async service => {
    await assert.rejects(() => service.planWithVerification('owner', 'session', 'project', { steps: [phase] }, false,
      async () => {
        service.plan('owner', 'session', 'project', { steps: [{ ...phase, status: 'in_progress' }] });
        return [observed()];
      }), /计划已变化/);
    assert.equal(service.view('owner', 'session').plan?.steps[0].status, 'in_progress');
  }));
