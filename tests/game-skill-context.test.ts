import { gameRule } from './helpers/game-scope.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activateGameSkill, activateGameRoleSkill, isComplexGameSkillTask } from '../apps/agent/game-skill-context.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { skillSummary } from '../packages/skills/format.ts';
import type { Skill } from '../packages/shared/types.ts';
import {
  collaborationIntent,
  collaborationInstructions,
} from '../apps/agent/collaboration-policy.ts';

const objective = '复刻这个游戏视频，制作角色和动画，完成可玩的浏览器游戏并实际试玩。';
function fixture(current?: Skill) {
  const skills = gameDevelopmentSkills.map((skill) => skillSummary(skill));
  const reads: string[] = [];
  const reader = createSkillReader(skills, {} as LocalSkills, 'owner', async (id) => {
    reads.push(id);
    return current || gameDevelopmentSkills.find((entry) => entry.id === id)!;
  });
  return { skills, reader, reads };
}

test('a declared playtest loads only the current versioned entry skill through the ordinary reader', async () => {
  const { skills, reader, reads } = fixture();
  const before = structuredClone(skills);
  const context = await activateGameSkill({
    objective,
    constraints: [gameRule('playtest', objective)],
    planning: false,
    goal: true,
    skills,
    reader,
  });
  assert(context);
  assert.equal(context.skillId, 'game-development-orchestration');
  assert.equal(context.version, skills[0].sha256);
  assert.equal(context.text, gameDevelopmentSkills[0].content);
  assert.equal(context.nextOffset, null);
  assert.deepEqual(reads, ['game-development-orchestration']);
  assert.deepEqual(skills, before, 'Discovery and permissions are never mutated');
  assert(
    !context.text.includes(gameDevelopmentSkills[2].content),
    'Other role bodies remain demand loaded',
  );
});

test('small edits, analysis, Plan and unrelated work do not automatically read game role bodies', async () => {
  const { skills, reader, reads } = fixture();
  for (const [text, planning] of [
    ['把游戏按钮文案改成继续', false],
    ['只分析这个游戏视频，不要实现', false],
    ['做一个公司网站', false],
    [objective, true],
  ] as [string, boolean][]) {
    assert.equal(
      await activateGameSkill({ objective: text, planning, goal: true, skills, reader }),
      undefined,
    );
  }
  assert.deepEqual(reads, []);
});

test('declared asset work reads one current artist body without requiring a whole-game or collaboration request', async () => {
  for (const objective of [
    '根据这段游戏视频，制作与原片一致的一名主角和攻击动画，先展示素材效果并与原视频对比。',
    '为Godot制作主角的攻击序列帧',
    '生成一套游戏技能图标',
    'Make a sprite sheet for a game character',
    'Generate game character attack animations',
    '制作一名主角用于游戏',
    '生成游戏 UI 图标',
    '复刻游戏全部图标',
    'Generate game UI icons',
    'Generate game HUD icons',
  ]) {
    const { skills, reader, reads } = fixture(),
      before = structuredClone(skills);
    const result = await activateGameSkill({
      objective,
      constraints: [gameRule('gameAssets', objective)],
      planning: false,
      goal: false,
      skills,
      reader,
    });
    // Broad game requests may legitimately use the orchestration entry; these
    // asset-only requests must load the artist and not start other roles.
    assert.equal(result?.phase, 'art-production', objective);
    assert.deepEqual(reads, ['game-art-production'], objective);
    assert.deepEqual(skills, before);
    assert.equal(result?.nextOffset, null);
  }
});

test('asset hints do not turn code fixes, explanation, negative generation intent or Plan into production', async () => {
  for (const [objective, planning] of [
    ['生成Godot角色移动脚本', false],
    ['修复游戏攻击动画资源加载报错', false],
    ['Generate game character movement code', false],
    ['只分析这个游戏角色，不要生成素材', false],
    ['讲解如何制作游戏角色动画', false],
    ["Don't generate game character assets", false],
    ['为游戏制作角色攻击序列帧', true],
    ['制作公司网站图标', false],
  ] as const) {
    const { skills, reader, reads } = fixture();
    assert.equal(
      await activateGameSkill({ objective, planning, goal: false, skills, reader }),
      undefined,
      objective,
    );
    assert.deepEqual(reads, []);
  }
});

test('asset-only goals retain the artist after whole-game quality routing and never acquire default gameplay roles', async () => {
  for (const objective of [
    '根据这段游戏视频，制作与原片一致的一名主角和攻击动画，先展示素材效果并与原视频对比。',
    '复刻这个游戏中的主角和攻击动画',
    '复刻游戏角色动画',
    '复刻参考视频里第五波 Boss 的一次完整攻击动作，交付可预览的透明序列帧和原片动作对照。',
    'Recreate this game character and its attack animation',
  ]) {
    const { skills, reader, reads } = fixture();
    const constraints = [gameRule('gameAssets', objective)];
    assert.equal(collaborationIntent(constraints, { goal: true, autoOnly: true }), undefined);
    for (const phase of ['orchestration', 'artifact-review', 'art-production'] as const) {
      const activated = await activateGameSkill({
        objective, constraints,
        planning: false,
        goal: true,
        skills,
        reader,
        phase,
      });
      assert.equal(activated?.skillId, 'game-art-production', objective);
      assert.equal(activated?.phase, 'art-production');
    }
    assert.deepEqual(reads, Array(3).fill('game-art-production'));
    assert.equal(collaborationInstructions({ objective, constraints, goal: true }), '');
    assert.match(
      collaborationInstructions({ objective: objective + '，让子Agent协作', goal: true,
        constraints: [...constraints, gameRule('collaborate', '让子Agent协作')] }),
      /不自动添加玩法/,
    );
  }
});

test('whole-game objectives and canonical amendments keep orchestration despite mentioning assets', async () => {
  for (const input of [
    { objective: '复刻这个游戏，角色和动画尽量一致' },
    { objective: '制作整个游戏，包括角色和图标' },
    { objective: 'Recreate this game including characters and animations' },
    { objective: '制作主角用于游戏，随后开发整个游戏' },
    {
      objective: '根据这段游戏视频制作主角和攻击动画',
      userConstraints: ['随后集成完整游戏，实现可玩的战斗与试玩验收'],
    },
  ]) {
    const { skills, reader } = fixture();
    const constraints = [gameRule('playtest', input.userConstraints?.[0] ?? input.objective)];
    const activated = await activateGameSkill({
      ...input, constraints,
      planning: false,
      goal: true,
      skills,
      reader,
      phase: 'orchestration',
    });
    assert.equal(activated?.skillId, 'game-development-orchestration', JSON.stringify(input));
    assert.match(collaborationInstructions({ ...input, constraints, goal: true }), /玩法、框架/);
  }
});

test('disabled, missing, changed or revoked skills cannot be activated from stale discovery', async () => {
  for (const current of [
    { ...gameDevelopmentSkills[0], enabled: false },
    { ...gameDevelopmentSkills[0], content: 'A later user revision' },
  ]) {
    const { skills, reader } = fixture(current);
    assert.equal(
      await activateGameSkill({ objective, constraints: [gameRule('playtest', objective)], planning: false, goal: true, skills, reader }),
      undefined,
    );
  }
  const { skills, reader, reads } = fixture();
  assert.equal(
    await activateGameSkill({
      objective, constraints: [gameRule('playtest', objective)],
      planning: false,
      goal: true,
      skills: skills.filter((skill) => skill.slug !== 'game-development-orchestration'),
      reader,
    }),
    undefined,
  );
  assert.equal(
    await activateGameSkill({
      objective, constraints: [gameRule('playtest', objective)],
      planning: false,
      goal: true,
      skills: skills.map((skill) => ({ ...skill, enabled: false })),
      reader,
    }),
    undefined,
  );
  assert.deepEqual(reads, []);
});

test('cancellation prevents an automatic resource read and never initiates tools or a role', async () => {
  const { skills, reader, reads } = fixture(),
    controller = new AbortController();
  controller.abort(Error('stopped'));
  await assert.rejects(
    activateGameSkill({
      objective, constraints: [gameRule('playtest', objective)],
      planning: false,
      goal: true,
      skills,
      reader,
      signal: controller.signal,
    }),
    /stopped/,
  );
  assert.deepEqual(reads, []);
});

test('a quality phase replaces the entry with one current art or review body without accumulating all roles', async () => {
  const { skills, reader, reads } = fixture();
  for (const [phase, slug] of [
    ['art-production', 'game-art-production'],
    ['artifact-review', 'game-artifact-review'],
  ] as const) {
    const activated = await activateGameSkill({
      objective, constraints: [gameRule('playtest', objective)],
      planning: false,
      goal: true,
      skills,
      reader,
      phase,
    });
    assert(activated);
    assert.equal(activated.skillId, slug);
    assert.equal(activated.phase, phase);
    assert.equal(activated.text, gameDevelopmentSkills.find((skill) => skill.id === slug)!.content);
    assert(!activated.text.includes(gameDevelopmentSkills[0].content));
  }
  assert.deepEqual(reads, ['game-art-production', 'game-artifact-review']);
});

test('Main player phase and tester receive the full paired audio guidance through the versioned reader', async () => {
  const { skills, reader, reads } = fixture();
  const stock = gameDevelopmentSkills.find(skill => skill.id === 'game-player-testing')!;
  const before = structuredClone(skills);
  const role = {
    id: 'player', name: '音画试玩', kind: 'tester' as const,
    writePaths: [], capabilities: ['project' as const],
  };
  const roleBefore = structuredClone(role);
  const activations = [
    await activateGameSkill({ objective, constraints: [gameRule('playtest', objective)], planning: false, goal: true, phase: 'player-testing', skills, reader }),
    await activateGameRoleSkill({ objective, constraints: [gameRule('playtest', objective)], goal: true, role, skills, reader }),
  ];
  for (const activated of activations) {
    assert(activated);
    assert.equal(activated.skillId, stock.id);
    assert.equal(activated.phase, 'player-testing');
    assert.equal(activated.version, skills.find(skill => skill.id === stock.id)!.sha256);
    assert.equal(activated.path, 'SKILL.md');
    assert.equal(activated.text, stock.content);
    assert(activated.text.length <= 4000);
    assert.equal(activated.nextOffset, null);
    assert.match(activated.text, /原observations选索引/);
    assert.match(activated.text, /actual-audio回实录/);
    assert.match(activated.text, /reference-audio回仍选原片/);
    assert.match(activated.text, /timelineView:"audio"/);
    assert.match(activated.text, /unknown不补事实/);
    assert.match(activated.text, /normalizationNotes/);
    assert.match(activated.text, /独立时钟/);
    for (const other of gameDevelopmentSkills.filter(skill => skill.id !== stock.id))
      assert(!activated.text.includes(other.content), 'only the current player body is loaded');
  }
  assert.deepEqual(reads, [stock.id, stock.id]);
  assert.deepEqual(skills, before);
  assert.deepEqual(role, roleBefore);
});

test('a child receives one role-specific skill while keeping its declared permissions untouched', async () => {
  const { skills, reader, reads } = fixture();
  const cases = [
    { id: 'assets', kind: 'implementer' as const, slug: 'game-art-production' },
    { id: 'framework', kind: 'implementer' as const, slug: 'game-implementation' },
    { id: 'gameplay', kind: 'implementer' as const, slug: 'game-implementation' },
    { id: 'reviewer', kind: 'reviewer' as const, slug: 'game-artifact-review' },
    { id: 'player', kind: 'tester' as const, slug: 'game-player-testing' },
  ];
  for (const entry of cases) {
    const role = {
      id: entry.id,
      name: entry.id,
      kind: entry.kind,
      writePaths: entry.kind === 'implementer' ? ['src/one.js'] : [],
      capabilities: ['project' as const],
    };
    const before = structuredClone(role);
    const activated = await activateGameRoleSkill({ objective, constraints: [gameRule('playtest', objective)], goal: true, role, skills, reader });
    assert.equal(activated?.skillId, entry.slug);
    assert.deepEqual(role, before);
  }
  assert.equal(reads.length, cases.length);
});

test('an explicitly delegated custom media role receives the artist skill for a single action', async () => {
  const { skills, reader, reads } = fixture();
  const role = {
    id: 'boss-art', name: 'Boss攻击美术', kind: 'implementer' as const,
    writePaths: ['work/boss_attack_art/'], capabilities: ['project', 'image', 'video'] as const,
  };
  const input = {
    objective: '复刻参考视频里第五波 Boss 的一次完整攻击动作，交付透明序列帧。',
    goal: true, skills, reader,
    constraints: [gameRule('gameAssets', '交付透明序列帧')],
  };
  const activated = await activateGameRoleSkill({
    ...input, role: { ...role, capabilities: [...role.capabilities] },
  });
  assert.equal(activated?.phase, 'art-production');
  assert.match(activated?.text ?? '', /按关键相位.*最大伸展确定画幅/);
  assert.match(activated?.text ?? '', /静态图与透明动画管线/);
  assert.match(activated?.text ?? '', /预设图片模型动作格→拆帧.*预设视频模型→按实际时序抽帧/);
  assert.equal(await activateGameRoleSkill({ ...input, role: { ...role, capabilities: ['project'] } }), undefined);
  assert.deepEqual(reads, ['game-art-production']);
});

test('phase routing honors a disabled or changed target skill and does not substitute stale content', async () => {
  const original = gameDevelopmentSkills.find((skill) => skill.id === 'game-art-production')!;
  for (const change of [
    { ...original, enabled: false },
    { ...original, content: 'Unversioned replacement' },
  ]) {
    const { skills, reader } = fixture(change);
    assert.equal(
      await activateGameSkill({
        objective, constraints: [gameRule('playtest', objective)],
        planning: false,
        goal: true,
        skills,
        reader,
        phase: 'art-production',
      }),
      undefined,
    );
  }
  const { skills, reader, reads } = fixture();
  assert.equal(
    await activateGameRoleSkill({
      objective: '整理这个仓库的README排版',
      goal: false,
      role: { id: 'reviewer', name: 'reviewer', kind: 'reviewer', writePaths: [] },
      skills,
      reader,
    }),
    undefined,
  );
  assert.deepEqual(reads, []);
});

test('workflow selection follows the current declarations, even when the same wording names other workflows', async () => {
  const { skills, reader, reads } = fixture();
  const base = { objective, planning: false, goal: true, skills, reader };
  assert.equal(await activateGameSkill(base), undefined);
  const playtest = gameRule('playtest', '验收');
  const standalone = gameRule('gameAssets', '只交这一张图');
  assert(isComplexGameSkillTask({ ...base, objective: '验收', constraints: [playtest] }));
  assert(!isComplexGameSkillTask({ ...base, constraints: [playtest], planning: true }));
  assert(!isComplexGameSkillTask({ ...base, constraints: [playtest, standalone] }));
  assert(!isComplexGameSkillTask({ ...base, constraints: [playtest, gameRule('collaborate', '由我单独完成', 'forbid')] }));
  assert(isComplexGameSkillTask({ ...base,
    constraints: [playtest, standalone, gameRule('gameAssets', '需要整作', 'forbid')] }));
  assert.deepEqual(reads, []);
});
