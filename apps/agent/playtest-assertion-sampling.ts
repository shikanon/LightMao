import { z } from 'zod';
import { isPlaytestField, playtestConditionValue } from './playtest-conditions.ts';

const marker = z.object({
  observationId: z.string().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/u),
  observedAt: z.iso.datetime(),
  step: z.number().int().nonnegative(),
  phase: z.string().max(64).regex(/^[\p{L}\p{N}_-]+$/u).optional(),
  value: z.union([z.number().finite(), z.string().max(300), z.boolean(), z.null()]).optional(),
  missing: z.literal(true).optional(),
  valueUnavailable: z.literal(true).optional(),
}).strict().refine(m =>
  Number(m.value !== undefined) + Number(!!m.missing) + Number(!!m.valueUnavailable) === 1,
);
const numericMarker = marker.refine(m => typeof m.value === 'number');
export const assertionSamplingSchema = z.object({
  coverage: z.literal('native-observation-samples'),
  provenance: z.literal('game-declared-untrusted'),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  samples: z.number().int().positive(),
  missingSamples: z.number().int().nonnegative(),
  unavailableValueSamples: z.number().int().nonnegative(),
  numericSamples: z.number().int().nonnegative(),
  first: marker,
  last: marker,
  min: numericMarker.optional(),
  max: numericMarker.optional(),
}).strict().refine(s =>
  s.missingSamples + s.unavailableValueSamples + s.numericSamples <= s.samples &&
  s.first.step <= s.last.step &&
  (s.samples === 1 ? s.first.observationId === s.last.observationId : true) &&
  (s.numericSamples === 0 ? !s.min && !s.max : !!s.min && !!s.max &&
    Number(s.min.value) <= Number(s.max.value) &&
    s.min.step >= s.first.step && s.min.step <= s.last.step &&
    s.max.step >= s.first.step && s.max.step <= s.last.step),
);
export type PlaytestAssertionSampling = z.infer<typeof assertionSamplingSchema>;
type Assertion = { field: string; sampledObservations?: PlaytestAssertionSampling };
type SamplingJob = { sourceSha256?: string; steps: number; assertions: Assertion[] };

/** Records actual host observations without evaluating or changing an assertion.
 * Constant space per condition. A passed ever assertion remains latched by the
 * existing verifier; these statistics also retain subsequent observed changes. */
export function recordPlaytestAssertionSamples(
  job: SamplingJob,
  observation: { id: string; gameState?: Record<string, unknown> },
  observedAt: string,
) {
  if (!/^[a-f0-9]{64}$/u.test(job.sourceSha256 ?? '')) return;
  for (const assertion of job.assertions) {
    const actual = playtestConditionValue(observation.gameState, assertion.field);
    const scalar = actual === null || typeof actual === 'boolean' ||
      (typeof actual === 'string' && actual.length <= 300) ||
      (typeof actual === 'number' && Number.isFinite(actual));
    const phase = observation.gameState?.phase;
    const current = marker.safeParse({
      observationId: observation.id, observedAt, step: job.steps,
      ...(typeof phase === 'string' && /^[\p{L}\p{N}_-]{1,64}$/u.test(phase) ? { phase } : {}),
      ...(actual === undefined ? { missing: true } :
        scalar ? { value: actual } : { valueUnavailable: true }),
    });
    if (!current.success) continue;
    const parsed = assertionSamplingSchema.safeParse(assertion.sampledObservations);
    // Do not silently overwrite malformed persisted evidence or a source change.
    if (assertion.sampledObservations !== undefined &&
      (!parsed.success || parsed.data.sourceSha256 !== job.sourceSha256)) continue;
    const previous = parsed.success ? parsed.data : undefined;
    if (previous?.last.observationId === current.data.observationId) continue;
    if (previous && (previous.last.step > current.data.step ||
      previous.last.observedAt > current.data.observedAt)) continue;
    const numeric = typeof current.data.value === 'number';
    const value = {
      coverage: 'native-observation-samples' as const,
      provenance: 'game-declared-untrusted' as const,
      sourceSha256: job.sourceSha256!,
      samples: (previous?.samples ?? 0) + 1,
      missingSamples: (previous?.missingSamples ?? 0) + Number(!!current.data.missing),
      unavailableValueSamples: (previous?.unavailableValueSamples ?? 0) +
        Number(!!current.data.valueUnavailable),
      numericSamples: (previous?.numericSamples ?? 0) + Number(numeric),
      first: previous?.first ?? current.data,
      last: current.data,
      min: numeric && (!previous?.min || Number(current.data.value) < Number(previous.min.value))
        ? current.data : previous?.min,
      max: numeric && (!previous?.max || Number(current.data.value) > Number(previous.max.value))
        ? current.data : previous?.max,
    };
    const valid = assertionSamplingSchema.safeParse(value);
    if (valid.success) assertion.sampledObservations = valid.data;
  }
}

/** Only new native sampling metadata is projected. Old failures retain their
 * original values; missing metadata never becomes a fabricated range. */
export function playtestAssertionSamplingContext(runtime: {
  sourceSha256?: unknown; assertions?: unknown;
}, budget = 950) {
  if (!Array.isArray(runtime.assertions)) return [];
  const candidates: string[] = [];
  const failures = runtime.assertions.filter(a =>
    a && typeof a === 'object' && a.passed === false);
  for (const assertion of failures) {
    const parsed = assertionSamplingSchema.safeParse(assertion.sampledObservations);
    if (!parsed.success || parsed.data.sourceSha256 !== runtime.sourceSha256 ||
      typeof assertion.field !== 'string' ||
      !isPlaytestField(assertion.field)) continue;
    const sampling = parsed.data;
    const sample = (m: PlaytestAssertionSampling['first']) => [
      m.value !== undefined ? m.value : (m.missing ? 'missing' : 'unavailable'),
      m.phase ?? null, m.step,
    ];
    candidates.push(JSON.stringify({
      source: 'native-assertion-observation-samples',
      field: assertion.field, samples: sampling.samples, missing: sampling.missingSamples,
      unavailable: sampling.unavailableValueSamples, numericSamples: sampling.numericSamples,
      first: sample(sampling.first), last: sample(sampling.last),
      ...(sampling.min && sampling.max ? {
        min: sample(sampling.min), max: sample(sampling.max),
      } : {}),
      grantsAcceptance: false,
    }));
  }
  if (!candidates.length) return [];
  const note = '断言采样列为[value,游戏自报phase,step]，仅覆盖实际采样点，原采样ID和时间见归档。末次失败值不代表全程不变。断言是实验条件，先回读trace并核对原片和冻结合同；不得改已确认的游戏行为去迎合测试。实验条件不适用时保留失败，按参考事实修正实验并实测。采样范围不能替代像素、原片对照或验收。';
  const lines: string[] = [];
  // Reserve the coverage statement before selecting complete JSON rows. Long
  // state values never produce a cut JSON record or hide the omission count.
  let available = budget - note.length - 200;
  for (const candidate of candidates) {
    if (lines.length >= 3 || candidate.length + 1 > available) continue;
    lines.push(candidate);
    available -= candidate.length + 1;
  }
  return [
    JSON.stringify({
      source: 'native-assertion-sampling-coverage',
      failedAssertions: failures.length, sampledFailures: candidates.length,
      shownFailures: lines.length, omittedSampleDetails: candidates.length - lines.length,
      grantsAcceptance: false,
    }),
    ...lines,
    note,
  ];
}
