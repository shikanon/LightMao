import { z } from 'zod';

const sample = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const focus = z.string().trim().min(1).max(1200).optional();
export const audioObservationWindowSchema = z.object({
  startSeconds: z.number().min(0).max(1800).multipleOf(0.001),
  durationSeconds: z.number().min(0.1).max(12).multipleOf(0.001),
  focus,
}).strict();
export const nativeAudioSelectionSchema = z.object({
  timelineReceiptId: sha,
  timelineReceiptSha256: sha,
  sampleRate: z.number().int().min(8000).max(384000),
  startPtsSample: sample,
  endPtsSample: sample,
  firstSample: sample,
}).strict().superRefine((v, ctx) => {
  const count = v.endPtsSample - v.startPtsSample;
  if (count <= 0 || count > 12 * v.sampleRate ||
      v.endPtsSample > 1801 * v.sampleRate || v.firstSample + count > 1801 * v.sampleRate)
    ctx.addIssue({ code: 'custom', message: '精确原采样选择必须非空、连续且在12秒/30分钟预算内' });
});
export const nativeAudioWindowSchema = z.object({ native: nativeAudioSelectionSchema, focus }).strict();
export const audioReferenceWindowSchema = z.union([audioObservationWindowSchema, nativeAudioWindowSchema]);
export const playtestAudioReferenceSelectionSchema = z.object({
  referenceId: z.uuid(),
  window: z.union([
    audioObservationWindowSchema.omit({ focus: true }),
    nativeAudioWindowSchema.omit({ focus: true }),
  ]),
}).strict();
export type NativeAudioWindow = z.infer<typeof nativeAudioWindowSchema>;
export type AudioReferenceWindow = z.infer<typeof audioReferenceWindowSchema>;
export type PlaytestAudioReferenceSelection = z.infer<typeof playtestAudioReferenceSelectionSchema>;
export const nativeAudioWindowVersion = 'reference-audio-window-v3-native-selection' as const;
