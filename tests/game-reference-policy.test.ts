import { gameRule } from './helpers/game-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gameReferenceRequired, initialGoalReviewInterval } from '../apps/agent/game-reference-policy.ts';

test('selected game-remake references survive handoffs while ordinary asset requests keep optional references', () => {
  const selected = new Set(['selected-video']);
  assert.equal(
    gameReferenceRequired(
      { objective: '复刻视频游戏，角色和动画尽量一致', userConstraints: [], constraints: [gameRule('matchReference', '复刻视频游戏')] },
      selected,
    ),
    true,
  );
  assert.equal(
    gameReferenceRequired(
      { objective: 'Recreate the playable Godot game from this recording', constraints: [gameRule('matchReference', 'from this recording')] },
      selected,
    ),
    true,
  );
  assert.equal(
    gameReferenceRequired(
      { objective: '复刻参考视频里第五波 Boss 的一次攻击动作，交付透明序列帧', constraints: [gameRule('matchReference', '复刻参考视频')] },
      selected,
    ),
    true,
  );
  assert.equal(gameReferenceRequired({ objective: '制作一组原创游戏图标' }, selected), false);
  assert.equal(gameReferenceRequired({ objective: '复刻游戏' }, new Set()), false);
  assert.equal(gameReferenceRequired(undefined, selected), false);
});

test('new recording remakes get time for an implementation cycle while ordinary work retains its cadence', () => {
  const selected = new Set(['recording']);
  assert.equal(initialGoalReviewInterval({ objective: '根据所附游戏录屏完整复刻浏览器游戏', constraints: [gameRule('matchReference', '完整复刻')] }, selected), 12);
  assert.equal(initialGoalReviewInterval({ objective: 'Recreate the playable game from this recording', constraints: [gameRule('matchReference', 'from this recording')] }, selected), 12);
  assert.equal(initialGoalReviewInterval({ objective: '制作一组原创游戏图标' }, selected), 4);
  assert.equal(initialGoalReviewInterval({ objective: '复刻游戏' }, new Set()), 4);
  assert.equal(initialGoalReviewInterval(undefined, selected), 4);
});

test('explicit original-footage fidelity retains reference and review requirements without requiring the word remake', () => {
  const selected = new Set(['recording']);
  for (const goal of [
    { objective: '请根据游戏录屏8到14秒，使用动画视频生成能力和美术Agent制作一项攻击动作素材，保留原片可见的形态和演出。' },
    { objective: '根据这段游戏视频，制作与原片一致的一名主角和攻击动画' },
    { objective: '为游戏制作攻击动画', userConstraints: [{ text: '保持参考视频中的动作与外观', at: '2026-11-13T00:00:00Z' }] },
    { objective: 'Create a game sprite matching the provided footage' },
    { objective: 'Make a game character animation and preserve the visible appearance in the reference video' },
  ]) {
    assert.equal(gameReferenceRequired(goal, selected), false, 'text alone cannot impose a reference');
    const declared = { ...goal, constraints: [gameRule('matchReference', goal.userConstraints?.[0].text ?? goal.objective)] };
    assert.equal(gameReferenceRequired(declared, selected), true, goal.objective);
    assert.equal(initialGoalReviewInterval(declared, selected), 12, goal.objective);
    assert.equal(gameReferenceRequired(declared, new Set()), false);
  }
  for (const objective of [
    '根据游戏参考视频作为灵感，制作原创攻击动画，自由设计形态与动作',
    '为游戏制作一名新角色，参考视频仅用于讨论',
    'Create original game sprites, using the provided footage only as inspiration',
    '不要保持原片外观，制作原创游戏素材',
    '制作游戏角色，外观与原片不一致',
    'Do not preserve the reference video appearance; create original game assets',
  ]) {
    assert.equal(gameReferenceRequired({ objective }, selected), false, objective);
    assert.equal(initialGoalReviewInterval({ objective }, selected), 4);
  }
});

test('a later model declaration can remove a previous fidelity requirement without altering the reference set', () => {
  const selected = new Set(['reference']);
  const constraints = [gameRule('matchReference', '按样本的光影处理')];
  assert(gameReferenceRequired({ constraints }, selected));
  constraints.push(gameRule('matchReference', '改为自由创作', 'forbid'));
  assert(!gameReferenceRequired({ constraints }, selected));
  assert.equal(initialGoalReviewInterval({ constraints }, selected), 4);
});
