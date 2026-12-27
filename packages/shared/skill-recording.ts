import type { CloudBootstrap, PersonalModel } from './types.ts';

// Keep one model request small enough for the existing image and gateway budgets.
export const recordingLimits = {
  frames: 12,
  actions: 60,
  taskChars: 2000,
  imageChars: 64000,
  goalChars: 6000,
  noteChars: 600,
  durationMs: 30 * 60 * 1000,
};
export type RecordingStep = {
  atMs: number;
  image?: string;
  note?: string;
  marked?: boolean;
};
export type RecordedSkillDraft = { name: string; description: string; content: string };
export type RecordedAction = { atMs: number; note: string };
export type SkillRehearsal = {
  plan: string[];
  checks: string[];
  issues: string[];
  revision?: string;
};

// Bind the review screen to its actual destination, including personal profile changes.
export function recordingTarget(
  cloud: Pick<CloudBootstrap, 'model' | 'agentModelRouting'>,
  personal?: PersonalModel,
) {
  const config = personal?.enabled
    ? personal
    : (cloud.agentModelRouting?.roles.review ?? cloud.model);
  return {
    personal: !!personal?.enabled,
    modelId: config.modelId,
    revision: config.revision ?? 0,
    selection: personal?.enabled ? 0 : (cloud.agentModelRouting?.revision ?? 0),
  };
}
