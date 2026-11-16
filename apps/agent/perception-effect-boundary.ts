import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { PerceptionInput } from '../../packages/shared/perception.ts';

export type PerceptionEffectContext = {
  kind:
    | 'reference-analysis'
    | 'image-observation'
    | 'playtest-audio-observation'
    | 'playtest-video-observation'
    | 'visual-assessment'
    | 'visual-comparison';
  originalSha256?: string;
};
export type PerceptionSubmissionAuthorizer = (
  owner: string,
  input: PerceptionInput,
  context: Readonly<PerceptionEffectContext>,
  stage: 'prepare' | 'dispatch',
) => void;
export interface PerceptionToolScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
}
const boundaries = new WeakMap<object, PerceptionSubmissionAuthorizer>();
const tools = new WeakMap<
  object,
  { boundary: object; name: string; scope: Readonly<PerceptionToolScope> }
>();
const names = new Set(['analyze_reference', 'evaluate_game_visuals', 'inspect_playtest_capture']);

/** A local prepare/read capability. It never grants a paid submission. Only a
 * service with an installed synchronous effect authorizer can register tools. */
export function createPerceptionEffectBoundary(authorize: PerceptionSubmissionAuthorizer) {
  const boundary = Object.freeze({ protocol: 'perception-effect-boundary-v1' });
  boundaries.set(boundary, authorize);
  return boundary;
}
export function authorizePerceptionEffect(
  boundary: object,
  owner: string,
  input: PerceptionInput,
  context: PerceptionEffectContext,
  stage: 'prepare' | 'dispatch',
) {
  const authorize = boundaries.get(boundary);
  if (!authorize) throw Error('Unknown perception effect boundary');
  const result = authorize(owner, input, Object.freeze({ ...context }), stage) as unknown;
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    void Promise.resolve(result).catch(() => {});
    throw Error('Perception effect authorizer must finish synchronously');
  }
}
export function registerPerceptionPreparation<T extends AgentTool>(
  tool: T,
  boundary: object | undefined,
  scope: PerceptionToolScope,
): T {
  if (boundary && boundaries.has(boundary) && names.has(tool.name))
    tools.set(tool, { boundary, name: tool.name, scope: Object.freeze({ ...scope }) });
  return tool;
}
/** Cloned/serialized tools, model arguments, names alone and a different caller
 * cannot impersonate a service's actual guarded execute closure. */
export function isPerceptionPreparation(
  tool: unknown,
  name: string,
  scope: PerceptionToolScope | undefined,
) {
  if (!tool || typeof tool !== 'object' || !scope) return false;
  const registration = tools.get(tool);
  return (
    !!registration &&
    boundaries.has(registration.boundary) &&
    registration.name === name &&
    (['ownerId', 'projectId', 'sessionId', 'runId'] as const).every(
      (key) => registration.scope[key] === scope[key],
    )
  );
}
