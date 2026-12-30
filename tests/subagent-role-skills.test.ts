import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collaborationInstructions,
  collaborationIntent,
  defaultGameCollaborationPlan,
  subagentSystemPrompt,
  subagentToolNames,
} from '../apps/agent/collaboration-policy.ts';
import { gameRoleSkillSlug } from '../apps/agent/game-skill-context.ts';
import { gameChildGuidance } from '../packages/skills/game-collaboration.ts';
import { subagentModelRole } from '../packages/shared/agent-model-routing.ts';
import type { CollaborationRole } from '../packages/shared/collaboration.ts';

const ordinary = { gameTeamActive: false };
const game = { gameTeamActive: true };
const objective = '复刻完整游戏，开发角色素材、玩法、界面和试玩验证';
const explicit = '请用子 Agent 分工核对三份报价表，再由主 Agent 整理差异';
const playtest = [{action:'playtest',value:'require',quote:objective,messageId:'1'}] as const;
const collaborate = [{action:'collaborate',value:'require',quote:explicit,messageId:'1'}] as const;
const domainTerms =
  /游戏|试玩|gameplay|framework|assets|godot|game_contract|game-contract|playtest|game_asset|当前引擎/iu;

test('ordinary collaborations only load on explicit requests and never acquire an engine or a game plan', () => {
  for (const opts of [ordinary, game, ordinary]) {
    assert.equal(
      collaborationIntent(playtest, opts),
      opts.gameTeamActive ? 'complex_game' : undefined,
    );
    const text = collaborationInstructions({ objective, ...opts, constraints:playtest });
    if (opts.gameTeamActive) assert.match(text, /gameplay.*framework/);
    else assert.equal(text, '');
  }
  assert.equal(collaborationIntent(collaborate, ordinary), 'explicit');
  assert.equal(collaborationIntent(collaborate, { ...ordinary, planning: true }), undefined);
  assert.equal(collaborationIntent(collaborate, { ...ordinary, autoOnly: true }), undefined);
  assert.equal(
    collaborationInstructions({
      objective: explicit,
      ...ordinary,
      userConstraints: ['不要使用子Agent'],
      constraints: [...collaborate,{messageId:'2',quote:'不要使用子Agent',action:'collaborate',value:'forbid'}],
    }),
    '',
  );
  const policy = collaborationInstructions({
    constraints: collaborate,
    objective: explicit,
    ...ordinary,
    goal: true,
    engine: 'godot',
  });
  assert.match(
    policy,
    /plan_subagents.*delegate_subagent.*verify_subagent_result.*apply_subagent_changes/,
  );
  assert.doesNotMatch(policy, domainTerms);
  assert.equal(collaborationInstructions({ ...game, objective: explicit, goal: true, constraints:collaborate }), policy);
  assert(collaborationInstructions({ ...game, objective, constraints:playtest }).startsWith(policy + '\n'));
});

test('same host supplies private context, checkpoints and execution boundaries before optional team guidance', () => {
  const common = { taskContext: true, attachmentReviews: true };
  const base = subagentSystemPrompt(common);
  assert.match(
    base,
    /不得递归委派.*read_subagent_task_context.*recentAttachmentReviews.*read_subagent_memory.*update_subagent_memory/s,
  );
  assert.doesNotMatch(base, domainTerms);
  const flags = {
    engine: 'Three.js',
    inspectAssetPixels: false,
    imageHandoff: false,
    videoHandoff: false,
    incrementalProduction: false,
    sourceSubmissionEnabled: false,
  };
  const framework = gameChildGuidance({ ...flags, sourceSubmissionEnabled: true });
  assert.match(framework, /submit_subagent_source.*Three.js/s);
  assert.doesNotMatch(
    framework,
    /inspect_game_asset_pixels|write_game_asset_handoff|submit_game_asset_production/,
  );
  const artist = gameChildGuidance({
    ...flags,
    inspectAssetPixels: true,
    imageHandoff: true,
    incrementalProduction: true,
    activatedRoleSkill: { skillId: 'art' },
  });
  assert.match(
    artist,
    /inspect_game_asset_pixels.*write_game_asset_handoff.*submit_game_asset_production.*permissions="unchanged"/s,
  );
  assert.doesNotMatch(artist, /submit_subagent_source|videoJobId/);
  for (const roleGuidance of [framework, artist]) {
    assert.equal(subagentSystemPrompt({ ...common, roleGuidance }), base + roleGuidance);
  }
  assert.equal(subagentSystemPrompt(common), base);
});

test('presets are isolated, never grant capabilities and match the actual engine-specific role skill', () => {
  const plan = defaultGameCollaborationPlan({ objective });
  const [art, play, framework] = plan.roles;
  assert.equal(gameRoleSkillSlug(framework, 'Three.js'), 'frontend-game-development');
  assert.equal(gameRoleSkillSlug(framework, 'Web'), 'frontend-game-development');
  assert.equal(gameRoleSkillSlug(framework, 'Godot'), 'game-implementation');
  assert.equal(gameRoleSkillSlug(play, 'Three.js'), 'game-implementation');
  assert.equal(gameRoleSkillSlug(art, 'Godot'), 'game-art-production');
  assert.equal(subagentModelRole(framework, ordinary), 'main');
  assert.equal(subagentModelRole(framework, game), 'coding');
  assert.equal(subagentModelRole({ id: 'assets', kind: 'implementer' }, ordinary), 'main');
  assert.equal(subagentModelRole({ id: 'assets', kind: 'implementer' }, game), 'art');
  const overloaded: CollaborationRole = {
    ...framework,
    capabilities: ['project', 'image', 'video', 'audio', 'game', 'perception'],
  };
  const tools = subagentToolNames(overloaded, ordinary);
  assert(
    tools.includes('read_file') &&
      tools.includes('edit_file') &&
      tools.includes('analyze_attachment'),
  );
  assert.doesNotMatch(
    tools.join(' '),
    /game|playtest|godot|asset|generate_|export_reference_foreground|prepare_frontend_engine/,
  );
  assert(subagentToolNames(overloaded, game).includes('run_browser_playtest'));
  for (const opts of [game, ordinary]) {
    const reviewer = subagentToolNames({ ...overloaded, kind: 'reviewer', writePaths: [] }, opts);
    assert.doesNotMatch(
      reviewer.join(' '),
      /generate_|write_file|edit_file|delegate_subagent|complete_goal/,
    );
  }
  art.writePaths.push('forged/');
  assert.deepEqual(defaultGameCollaborationPlan({ objective }).roles[0].writePaths, [
    'handoffs/assets/',
  ]);
});
