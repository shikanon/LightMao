import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { capabilityIntent } from '../apps/agent/capability-context.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
const tools: AgentTool[] = [
  'read_file',
  'write_file',
  'plan_subagents',
  'delegate_subagent',
  'generate_video',
].map((name) => ({
  name,
  label: name,
  description: name,
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: 'text', text: '{}' }], details: {} }),
}));
test('a reviewer suggestion about read-only game state cannot remove capabilities authorized by the actual Goal', () => {
  const prompt = '继续；render.js与main.js只读createGameState/updateGame状态，再接入口。';
  const goal = { objective: '复刻参考视频的可玩游戏，角色动画和图标尽量一致', userConstraints: [] };
  const inferred = capabilityIntent({ prompt, goal });
  assert.equal(inferred, goal.objective);
  const actual = capabilityLoader(tools, inferred, false, (t) => t, { goal: true, gameTeamActive: true })
    .select()
    .map((t) => t.name);
  for (const name of ['write_file', 'plan_subagents', 'delegate_subagent'])
    assert(actual.includes(name));
  assert(
    capabilityLoader(tools, prompt, false)
      .select()
      .some((t) => t.name === 'write_file'),
    'reading game state is not a request to make the whole project read-only',
  );
});
test('real user constraints remain the capability input, while restored groups still intersect current plugin authorization', () => {
  const input = capabilityIntent({
    prompt: 'review建议生成video',
    goal: {
      objective: '制作可玩游戏',
      userConstraints: [{ text: '角色动画使用本会话参考图', at: new Date().toISOString() }],
    },
  });
  assert(input.includes('角色动画使用本会话参考图'));
  assert(!input.includes('review建议'));
  assert.equal(capabilityIntent({ prompt: '只读工程，不修改' }), '只读工程，不修改');
  const actual = capabilityLoader(
    tools.filter((t) => t.name !== 'generate_video'),
    input,
    false,
    (t) => t,
    { goal: true, loadedGroups: ['video', 'invalid-admin'] },
  ).select();
  assert(!actual.some((t) => t.name === 'generate_video'));
  assert(!actual.some((t) => t.name.includes('admin')));
});
