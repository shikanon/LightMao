import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { SkillSummary } from '../../packages/shared/types.ts';
import type { CollaborationRole } from '../../packages/shared/collaboration.ts';
import { collaborationIntent } from './collaboration-policy.ts';
import { isGameAssetProductionTask } from '../../packages/shared/game-task-scope.ts';
import { subagentModelRole } from '../../packages/shared/agent-model-routing.ts';
import { isBrowserGameEngine } from '../../packages/shared/game-engines.ts';

export interface GameSkillActivation {
  skillId: string;
  version: string;
  path: 'SKILL.md';
  text: string;
  nextOffset: number | null;
  phase?: GameSkillPhase;
}
export type GameSkillPhase =
  'orchestration' | 'art-production' | 'artifact-review' | 'implementation' | 'player-testing';
const phaseSkills: Record<GameSkillPhase, string> = {
  orchestration: 'game-development-orchestration',
  'art-production': 'game-art-production',
  'artifact-review': 'game-artifact-review',
  implementation: 'game-implementation',
  'player-testing': 'game-player-testing',
};
function rolePhase(role: CollaborationRole): GameSkillPhase {
  return role.kind === 'reviewer'
    ? 'artifact-review'
    : role.kind === 'tester'
      ? 'player-testing'
      : subagentModelRole(role) === 'art'
        ? 'art-production'
        : 'implementation';
}
export function gameRoleSkillSlug(role: CollaborationRole): string {
  return phaseSkills[rolePhase(role)];
}

/** Task classification is available before reading a phase body. Material
 * inventory is an input to that choice, so it cannot depend on activation. */
export function isComplexGameSkillTask(input: {
  objective: string;
  userConstraints?: readonly string[];
  planning: boolean;
  goal: boolean;
}): boolean {
  return (
    collaborationIntent([input.objective, ...(input.userConstraints || [])].join('\n'), {
      planning: input.planning,
      goal: input.goal,
      autoOnly: true,
    }) === 'complex_game'
  );
}

/** Domain entry guidance is small and version checked by the ordinary reader.
 * This does not activate plugins, launch roles, execute scripts or grant tools. */
export async function activateGameSkill(input: {
  objective: string;
  userConstraints?: readonly string[];
  planning: boolean;
  goal: boolean;
  skills: readonly SkillSummary[];
  reader?: AgentTool;
  signal?: AbortSignal;
  /** Trusted host routing from current evidence, never a model permission. A
   * phase replaces the entry body rather than accumulating every role body. */
  phase?: GameSkillPhase;
  engine?: string;
}): Promise<GameSkillActivation | undefined> {
  if (!input.reader || input.planning) return;
  // A whole-game quality phase cannot widen an asset-only user's deliverable
  // or suppress its artist. A canonical user amendment may widen that scope.
  if (isGameAssetProductionTask(input)) return readGameSkill(input, 'art-production');
  const complex = isComplexGameSkillTask(input);
  if (input.phase && complex) return readGameSkill(input, input.phase,
    input.phase === 'implementation' && isBrowserGameEngine(input.engine ?? '')
      ? 'frontend-game-development' : undefined);
  if (complex) return readGameSkill(input, 'orchestration');
}

/** Load one role's actual, current skill through the same versioned reader.
 * Roles keep their existing tool/path limits regardless of this guidance. */
export async function activateGameRoleSkill(input: {
  objective: string;
  userConstraints?: readonly string[];
  goal: boolean;
  role: CollaborationRole;
  skills: readonly SkillSummary[];
  reader?: AgentTool;
  signal?: AbortSignal;
  engine?: string;
}): Promise<GameSkillActivation | undefined> {
  if (!input.reader) return;
  const phase = rolePhase(input.role);
  if (isGameAssetProductionTask(input))
    return phase === 'art-production' || phase === 'artifact-review'
      ? readGameSkill(input, phase) : undefined;
  if (
    collaborationIntent([input.objective, ...(input.userConstraints || [])].join('\n'), {
      planning: false,
      goal: input.goal,
      autoOnly: true,
    }) !== 'complex_game'
  )
    return;
  return readGameSkill(input, phase, phase === 'implementation' &&
    isBrowserGameEngine(input.engine ?? '') &&
    /framework|架构|框架|渲染/iu.test([input.role.id, input.role.name, input.role.responsibility].join(' '))
      ? 'frontend-game-development' : undefined);
}

async function readGameSkill(
  input: {
    skills: readonly SkillSummary[];
    reader?: AgentTool;
    signal?: AbortSignal;
    phase?: GameSkillPhase;
  },
  phase: GameSkillPhase,
  slug = phaseSkills[phase],
): Promise<GameSkillActivation | undefined> {
  const skill = input.skills.find((entry) => entry.enabled && entry.slug === slug);
  if (!skill?.sha256) return;
  input.signal?.throwIfAborted();
  const result = await input.reader!.execute(
    'host-game-skill-entry',
    { skillId: skill.id, path: 'SKILL.md', offset: 0, limit: 4000 },
    input.signal,
  );
  input.signal?.throwIfAborted();
  if ((result.details as { failed?: boolean } | undefined)?.failed) return;
  const block = result.content.find((part) => part.type === 'text');
  if (!block || block.type !== 'text') return;
  let value: any;
  try {
    value = JSON.parse(block.text);
  } catch {
    return;
  }
  const page = value?.data;
  if (
    value?.source !== 'selected-skill-resource' ||
    value.skillId !== skill.id ||
    value.version !== skill.sha256 ||
    !/^[a-f0-9]{64}$/.test(page?.sha256 || '') ||
    (skill.origin !== 'local' && page.sha256 !== skill.sha256) ||
    page.path !== 'SKILL.md' ||
    page.offset !== 0 ||
    typeof page.text !== 'string' ||
    !page.text.trim() ||
    page.text.length > 4000 ||
    !(page.nextOffset === null || (Number.isSafeInteger(page.nextOffset) && page.nextOffset > 0))
  )
    return;
  return {
    skillId: skill.id,
    version: skill.sha256,
    path: 'SKILL.md',
    text: page.text,
    nextOffset: page.nextOffset,
    ...(phase !== 'orchestration' ? { phase } : {}),
  };
}
