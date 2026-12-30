import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  gameRequestWorkMode,
  automaticGameGoalOptions,
} from '../packages/shared/game-request-mode.ts';
import type { WorkMode } from '../packages/shared/types.ts';

const original =
  '请根据所附游戏录屏，完整复刻为可以直接游玩的浏览器游戏，并通过实际操作和录屏对照持续修正玩法、画面、动画与声音。';
for (const prompt of [
  original,
  '帮我复刻这个游戏',
  '根据所附录屏还原一个可玩的游戏',
  '创建完整的浏览器游戏',
  '从零开发一个游戏，带角色、动画、战斗、声音和实际试玩',
  '帮我做个游戏',
  '制作一个Godot游戏',
  'Build a complete playable browser game from this recording.',
  'Recreate this game including its characters, animation and sound.',
  'Make a game and playtest it.',
  '开发一个完整游戏，并制定实施计划和实际试玩',
  '先分析原游戏录屏，再完整复刻为浏览器游戏',
  '不要制定开发计划，直接开发完整游戏',
  'Build a game with a tutorial explaining how to play.',
  '请用单Agent创建完整游戏',
  '根据录屏创建完整游戏，保留原有计划界面',
  '不要生成素材，用已有图片创建完整游戏',
  'Do not generate images, build a playable game with existing assets.',
  original.replace('浏览器游戏', 'Three.js 3D浏览器游戏'),
  original.replace('浏览器游戏', '纯前端HTML / Canvas 2D浏览器游戏'),
  'Build a complete playable Three.js 3D browser game from this recording.',
  'Make a Threejs game with characters and animations.',
  '创建一个基于Three.js的3D浏览器游戏，生成所需角色素材',
]) {
  test('model-declared playtest admits a Goal: ' + prompt, () => {
    const input = { prompt, access: 'write' as const },
      before = structuredClone(input);
    assert.equal(gameRequestWorkMode(input), 'act');
    assert.equal(gameRequestWorkMode({ ...input, playtest: true }), 'goal');
    assert.deepEqual(input, before);
  });
}
for (const workMode of ['act', 'plan', 'goal'] satisfies WorkMode[])
  test('explicit ' + workMode + ' preserved', () => {
    for (const access of ['read', 'write'] as const)
      assert.equal(
        gameRequestWorkMode({ prompt: original, access, workMode, playtest: true }),
        workMode,
      );
  });
test('read-only admission does not grant a Goal', () => {
  assert.equal(gameRequestWorkMode({ prompt: original, access: 'read', playtest: true }), 'act');
});
for (const prompt of [
  '只分析这个游戏录屏，不要实现',
  '讲解如何复刻这个游戏',
  '怎么制作一个游戏？',
  '请给我开发完整游戏的方案',
  '不要制作游戏，分析一下玩法',
  '禁止开发游戏，给我观察报告',
  "Don't create a game, just analyze this video.",
  'Explain how to make a game.',
  'Plan a full browser game, do not implement it.',
  'Read-only analysis of how to remake this game.',
  'Analyze how to develop a full game.',
  '只做一个开发完整游戏的计划',
  '修复创建游戏时的源码错误',
  'Review this instruction: create a game.',
  '不要写代码，只给我创建完整游戏的建议',
  'Do not write code. Give advice about building a game.',
  '生成游戏技能图标',
  '复刻游戏角色',
  '复刻这个游戏全部图标',
  '制作一名主角用于游戏',
  'Generate game character attack animations.',
  'Make a sprite sheet for a game character.',
  "Recreate this game's characters.",
  '把游戏按钮文案改成继续',
  '修复游戏动画加载错误',
  '调整完整游戏的声音音量',
  'Generate game character movement code.',
  '不要复刻为可以直接游玩的Three.js 3D浏览器游戏，先分析视频',
  'Do not build a game.', // Unsupported negated creation must not become a Goal.
  "Don't create a Three.js 3D browser game, just analyze this video.",
  '生成Three.js游戏角色',
  'Make a Three.js game character.',
  '创建公司网站',
  '复刻这个网站',
  '制作产品宣传视频',
  '继续当前目标',
  '',
])
  test('ordinary act retained: ' + prompt, () => {
    assert.equal(gameRequestWorkMode({ prompt, access: 'write' }), 'act');
  });
test('automatic full-game defaults retain strict reference verification', () => {
  assert.deepEqual(automaticGameGoalOptions, { evidencePolicy: 'playtest', visualMinScore: 90 });
});
