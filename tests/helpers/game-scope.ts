import type { TaskConstraint } from '../../packages/shared/task-requirements.ts';

/** Explicit test-model declaration. The wording is never used as a classifier. */
export function gameRule(
  action: 'playtest' | 'gameAssets' | 'matchReference' | 'collaborate',
  quote: string,
  value: TaskConstraint['value'] = 'require',
): TaskConstraint {
  return { messageId: 'game-request', action, value, quote };
}
