import type { AgentModelRole } from '../shared/types.ts';
import type { CollaborationRole } from '../shared/collaboration.ts';
import { isBrowserGameEngine } from '../shared/game-engines.ts';

/**
 * Bundled game skill routing. These are recommendations only. The host still
 * checks the live skill scope, version, model policy, permissions and paths.
 * A role ID supplied by a user is never a capability.
 */
export const gamePhaseSkills = {
  orchestration: 'game-development-orchestration',
  'art-production': 'game-art-production',
  'artifact-review': 'game-artifact-review',
  implementation: 'game-implementation',
  'player-testing': 'game-player-testing',
} as const;
export type GameSkillPhase = keyof typeof gamePhaseSkills;

export function gamePresetModel(id: string): AgentModelRole | undefined {
  if (id === 'assets') return 'art';
  if (id === 'framework' || id === 'gameplay') return 'coding';
  if (id === 'player') return 'review';
}

export function gameRoleSkill(role: CollaborationRole, modelRole: AgentModelRole, engine?: string) {
  const phase: GameSkillPhase =
    role.kind === 'reviewer'
      ? 'artifact-review'
      : role.kind === 'tester'
        ? 'player-testing'
        : modelRole === 'art'
          ? 'art-production'
          : 'implementation';
  const frontend =
    phase === 'implementation' &&
    isBrowserGameEngine(engine ?? '') &&
    /framework|架构|框架|渲染/iu.test([role.id, role.name, role.responsibility].join(' '));
  return { phase, slug: frontend ? 'frontend-game-development' : gamePhaseSkills[phase] };
}
