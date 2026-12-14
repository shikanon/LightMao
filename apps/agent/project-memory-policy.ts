import { z } from 'zod';

const mode = z.enum(['current', 'goal', 'guided', 'shadow']);
const schema = z
  .object({
    default: mode.optional(),
    models: z.record(z.string(), mode).optional(),
    projects: z.record(z.string(), mode).optional(),
  })
  .strict();

export type StartupStrategy = import('./memory-intent.ts').IntentContext & {
  guided?: boolean;
  failureMode?: import('./memory-failure-hints.ts').FailureHintMode;
  onDependencyDrift?: (paths: string[]) => void;
  compare?: { intent: string; record: (a: Reference[], b: Reference[]) => void };
};
type Reference = { id: string; revision: number };

/** Host-side experiment settings, independent of project content and tool permissions.
 * Unknown models receive no inferred model capabilities. Shadow never changes the active prompt. */
export function memoryStrategy(
  projectId: string,
  modelId: string,
  raw = process.env.LIGHTMAO_MEMORY_POLICY,
) {
  try {
    const policy = schema.parse(JSON.parse(raw || '{}'));
    if (policy.projects && Object.hasOwn(policy.projects, projectId))
      return policy.projects[projectId];
    if (policy.models && Object.hasOwn(policy.models, modelId)) return policy.models[modelId];
    return policy.default ?? 'goal';
  } catch {
    return 'goal';
  }
}

/** Select a historical view from the task itself. The model cannot turn a
 * present-state check into a historical query just by adding a tool flag. */
export function requestsMemoryHistory(intent: string) {
  return /历史|追溯|回顾|回溯|旧版|原先|过去|以前|之前|上次|曾经|当时|变更记录|沿革|对比版本|回滚前|history\s*[:=]\s*true|\b(?:history|historical|previous|formerly|prior|earlier|before rollback|old version)\b/iu.test(
    intent,
  );
}

// Protect present-state checks without interfering with tasks on the notes themselves.
export function checkCurrentSources(intent: string) {
  return (
    /当前|现行|最新|目前|生效中|\b(?:current|currently|latest|in effect)\b/iu.test(intent) &&
    !requestsMemoryHistory(intent) &&
    !/记忆|笔记|工作稿|原稿|原文|\.md\b|\b(?:memory|memories|notes?|markdown|drafts?)\b/iu.test(intent)
  );
}
