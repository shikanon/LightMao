import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gameContractPrerequisite,
  gameContractWriteGuard,
  type GameContractGateInput,
} from '../apps/agent/game-contract-gate.ts';

function input(): GameContractGateInput {
  const goal = {
    goalId: 'host-current-goal',
    contractHash: 'a'.repeat(64),
    objective: '复刻所选参考视频里的完整可玩游戏',
    userConstraints: [],
  };
  return {
    goal,
    constraints: (['playtest','matchReference'] as const).map(action=>({
      messageId:'source',quote:goal.objective,action,value:'require' as const,
    })),
    referenceIds: ['selected-owned-reference'],
    workMode: 'goal',
    collaborationEnabled: true,
    automatic: {
      goalId: goal.goalId,
      contractHash: goal.contractHash,
      result: {
        status: 'waiting_contract',
        reason: 'contract_missing_read_probe_only：尚无契约，探测没有执行或失败的写入',
      },
    },
    hasPlan: false,
    taskCount: 0,
  };
}

test('a selected-reference remake Goal must freeze its contract before implementation, while observation documents and real reads remain usable', () => {
  const context = input();
  assert(gameContractPrerequisite(context));
  for (const path of [
    'src/gameplay/state.js',
    'index.html',
    'runtime/main.ts',
    'project.godot',
    'scenes/main.tscn',
    'gameplay/state.json',
    'docs/../src/main.js',
    'docs/renderer.js',
    'assets/hero.svg',
  ]) {
    const result = gameContractWriteGuard(context, {
      name: 'write_file',
      arguments: { path, content: 'fixture implementation' },
    });
    assert.equal(result?.status, 'not_executed', path);
    assert.equal(result?.not_executed, true);
    assert.equal(result?.code, 'GAME_CONTRACT_REQUIRED');
    assert.match(result!.nextSteps.join(' '), /自动创建父目录/);
    assert.match(result!.reason, /只读检查/);
  }
  for (const path of [
    'docs/game-contract.json',
    './docs/game-contract.json',
    'docs/observations.json',
    'docs/reference/timestamps.csv',
    'docs/observations.tsv',
    'notes/reference.md',
    'README.md',
    '观察记录.txt',
  ])
    for (const name of ['write_file', 'edit_file'])
      assert.equal(
        gameContractWriteGuard(context, { name, arguments: { path } }),
        undefined,
        `${name} ${path}`,
      );
  for (const name of [
    'read_file',
    'list_files',
    'analyze_reference',
    'get_perception_result',
    'read_skill_resource',
    'export_reference_frame',
    'get_media_job',
    'inspect_project',
    'run_browser_playtest',
  ])
    assert.equal(gameContractWriteGuard(context, { name, arguments: {} }), undefined, name);
});

test('manual delegation or indirect project writes cannot bypass the automatic contract prerequisite; model-provided status flags grant nothing', () => {
  for (const name of [
    'plan_subagents',
    'delegate_subagent',
    'import_generated_asset',
    'import_reference_frame',
    'prepare_game_asset',
  ])
    assert.equal(
      gameContractWriteGuard(input(), {
        name,
        arguments: { automatic: { status: 'existing' }, workMode: 'plan', path: 'docs/fake.json' },
      })?.not_executed,
      true,
      name,
    );
  assert.equal(
    gameContractWriteGuard(input(), {
      name: 'mcp_project_write',
      arguments: { path: 'docs/fake.md' },
      externalWrite: true,
    })?.not_executed,
    true,
  );
  assert.equal(
    gameContractWriteGuard(input(), { name: 'mcp_reference_read', arguments: {} }),
    undefined,
  );
});

test('a review protocol failure preserves the actual contract without allowing code or delegation to bypass the prerequisite', () => {
  for (const status of ['waiting_contract', 'needs_reconcile'] as const) {
    const context = input();
    context.automatic!.result = {
      status,
      nextAction: 'reconcile_review',
      reason: '校核格式待调和，不是合同缺陷',
    };
    assert(gameContractPrerequisite(context));
    for (const call of [
      {
        name: 'write_file',
        arguments: { path: 'docs/game-contract.json', content: 'format workaround' },
      },
      { name: 'edit_file', arguments: { path: './docs/game-contract.json' } },
      { name: 'write_file', arguments: { path: 'index.html' } },
      { name: 'delegate_subagent', arguments: { nextAction: 'correct_contract' } },
    ]) {
      const blocked = gameContractWriteGuard(context, call);
      assert.equal(blocked?.code, 'GAME_CONTRACT_REVIEW_UNAVAILABLE');
      assert.equal(blocked?.not_executed, true);
      assert(!blocked!.nextSteps.join(' ').includes('用 write_file 保存'));
    }
    assert.equal(
      gameContractWriteGuard(context, {
        name: 'read_file',
        arguments: { path: 'docs/game-contract.json' },
      }),
      undefined,
    );
    assert.equal(
      gameContractWriteGuard(context, {
        name: 'write_file',
        arguments: { path: 'notes/review-diagnostic.md' },
      }),
      undefined,
    );
    context.automatic!.result = {
      status: 'waiting_contract',
      nextAction: 'correct_contract',
      reason: '原片15秒显示四张卡选两张，/modules/gameplay/note误写成三选二。',
    };
    assert.equal(
      gameContractWriteGuard(context, {
        name: 'edit_file',
        arguments: { path: 'docs/game-contract.json' },
      }),
      undefined,
    );
    const rejected = gameContractWriteGuard(context, {
      name: 'import_generated_asset',
      arguments: { path: 'assets/layer.png' },
    });
    assert.equal(rejected?.code, 'GAME_CONTRACT_REQUIRED');
    assert.equal(rejected?.nextAction, 'correct_contract');
    assert.match(rejected!.reason, /四张卡选两张/u);
    assert.match(rejected!.nextSteps.join(' '), /保留已经生成的素材/u);
  }
});

test('non-Goal, Plan, small repairs, absent references, disabled collaboration, opt-out, existing work and stale Goal bindings receive no new restriction', () => {
  const variants: GameContractGateInput[] = [];
  const base = input();
  variants.push(
    { ...base, goal: undefined },
    { ...base, workMode: 'plan' },
    { ...base, referenceIds: [] },
    { ...base, collaborationEnabled: false },
    { ...base, hasPlan: true },
    { ...base, taskCount: 1 },
    { ...base, automatic: undefined },
    { ...base, automatic: { ...base.automatic!, goalId: 'older-goal' } },
    { ...base, automatic: { ...base.automatic!, contractHash: 'b'.repeat(64) } },
  );
  for (const status of ['skipped', 'started', 'existing', 'needs_reconcile'] as const)
    variants.push({ ...base, automatic: { ...base.automatic!, result: { status } } });
  for (const objective of [
    '修复这个复刻游戏的一个按钮',
    'Fix one button in the recreated game',
    '开发一个游戏',
    '只分析如何复刻这个视频游戏',
    '不要使用子Agent复刻这个游戏',
  ])
    variants.push({ ...base, constraints:[], goal: { ...base.goal!, objective } });
  variants.push({
    ...base,
    constraints:[...base.constraints!,{messageId:'new',action:'collaborate',value:'forbid',quote:'不使用子Agent'}],
    goal: {
      ...base.goal!,
      userConstraints: [{ text: '不使用子Agent', at: new Date().toISOString() }],
    },
  });
  for (const context of variants) {
    assert.equal(gameContractPrerequisite(context), false, JSON.stringify(context));
    assert.equal(
      gameContractWriteGuard(context, {
        name: 'write_file',
        arguments: { path: 'src/gameplay/state.js' },
      }),
      undefined,
    );
  }
});
