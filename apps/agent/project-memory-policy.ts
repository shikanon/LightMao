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
