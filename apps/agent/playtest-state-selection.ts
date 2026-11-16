import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import { playtestCondition, playtestConditionMatches, playtestConditionValue } from './playtest-conditions.ts';

const condition = playtestCondition.superRefine((value, context) => {
  if (value.field.length > 160 ||
    (value.op !== 'truthy' && value.value === undefined) ||
    ((value.op === 'gte' || value.op === 'lte') && typeof value.value !== 'number'))
    context.addIssue({ code: 'custom', message: 'Use a bounded state path and a value appropriate for the comparison.' });
});
export const observedStatePairSchema = z.object({
  referenceFrameId: z.string().regex(/^frame-\d+$/),
  actualWhen: z.object({ all: z.array(condition).min(1).max(12) }).strict(),
}).strict();
export type ObservedStatePair = z.infer<typeof observedStatePairSchema>;
export type SavedStateObservation = { name: string; payload: unknown };

/** Caller conditions locate pictures; they do not name or verify a visual
 * phase. The caller must authenticate the trace's owner/project/session first. */
export function resolveObservedStateFramePairs(
  job: Pick<PlaytestJob, 'id' | 'sourceSha256' | 'rendering' | 'captures'>,
  rawPairs: readonly ObservedStatePair[],
  observations: Iterable<SavedStateObservation>,
) {
  const pairs = z.array(observedStatePairSchema).min(1).max(5).parse(rawPairs);
  const fields = [...new Set(pairs.flatMap(pair => pair.actualWhen.all.map(row => row.field)))];
  const captures = new Map((job.captures || []).map(capture => [capture.id, capture]));
  const ambiguous = new Set<string>();
  const states = new Map<string, { sha256: string; values: Record<string, unknown> }>();
  for (const { name, payload } of observations) {
    if (!['浏览器实际观测', 'Godot实际观测'].includes(name) ||
      !payload || typeof payload !== 'object') continue;
    const row = payload as {
      playtestId?: unknown; sourceVersion?: unknown;
      capture?: NonNullable<PlaytestJob['captures']>[number];
      observation?: { id?: unknown; gameState?: Record<string, unknown> };
    };
    const recorded = row.capture, capture = recorded && captures.get(recorded.id);
    const state = row.observation?.gameState;
    if (!capture || ambiguous.has(capture.id) || row.playtestId !== job.id ||
      row.sourceVersion !== job.sourceSha256 || !job.sourceSha256 ||
      capture.sourceSha256 !== job.sourceSha256 || recorded!.sourceSha256 !== job.sourceSha256 ||
      capture.phaseProvenance !== 'game-declared-untrusted' ||
      !capture.observationId || row.observation?.id !== capture.observationId ||
      recorded!.observationId !== capture.observationId ||
      recorded!.sha256 !== capture.sha256 || recorded!.bytes !== capture.bytes ||
      recorded!.seconds !== capture.seconds || recorded!.phase !== capture.phase ||
      recorded!.observedAt !== capture.observedAt || recorded!.capturedAt !== capture.capturedAt ||
      !Number.isFinite(capture.seconds) || capture.seconds < 0 ||
      !state || typeof state !== 'object' || Array.isArray(state) ||
      (name === 'Godot实际观测' && (job.rendering !== 'native-window' ||
        !capture.nativeFrame ||
        JSON.stringify(recorded!.nativeFrame) !== JSON.stringify(capture.nativeFrame)))) continue;
    const stateSha = createHash('sha256').update(JSON.stringify(state)).digest('hex');
    const previous = states.get(capture.id);
    if (previous && previous.sha256 !== stateSha) {
      states.delete(capture.id); ambiguous.add(capture.id); continue;
    }
    // Project requested scalar paths only. Nested numeric paths use the same
    // own-property rules as native playtest conditions, never expressions.
    const values: Record<string, unknown> = {};
    for (const field of fields) {
      const value = playtestConditionValue(state, field);
      if (value === null || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        (typeof value === 'string' && value.length <= 300)) values[field] = value;
    }
    states.set(capture.id, { sha256: stateSha, values });
  }
  const ordered = [...captures.values()].sort((a, b) => a.seconds - b.seconds || a.id.localeCompare(b.id));
  return pairs.map(pair => {
    const matches = ordered.filter(capture => {
      const bound = states.get(capture.id);
      return bound && pair.actualWhen.all.every(row => playtestConditionMatches(
        { ...row, field: 'value' },
        Object.hasOwn(bound.values, row.field) ? { value: bound.values[row.field] } : undefined,
      ));
    });
    const capture = matches[Math.floor(matches.length / 2)];
    if (!capture) throw Object.assign(Error(
      '已保留的实际帧中没有精确匹配状态条件的同源码、同观测核验记录。' +
      '请回读 actions 原记录，或用相同条件 captureTargets 重采。未回退到其他画面。',
    ), { statusCode: 409, code: 'PLAYTEST_STAGE_CAPTURE_MISSING', submission: 'not_started' });
    return { referenceFrameId: pair.referenceFrameId, actualCaptureId: capture.id };
  });
}
