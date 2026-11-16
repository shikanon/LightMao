import { z } from 'zod';
const sha = z.string().regex(/^[a-f0-9]{64}$/u);

/** An explicit model-input clock. It is NOT a continuous original PTS span.
 * Optional on legacy inputs so their canonical hashes and semantics stay intact. */
export const audioFrameOrderClockSchema = z.object({
  version: z.literal('audio-frame-order-clock-v1'),
  clock: z.literal('decoded-frame-order'),
  originalClock: z.literal('original-container-pts'),
  sourceSha256: sha, timelineReceiptId: sha, timelineReceiptSha256: sha,
  parentPcmSha256: sha, decodedFramesSha256: sha, mappingSha256: sha,
  nativeSampleRate: z.number().int().min(8000).max(384000),
  sampleRate: z.literal(24000), frameCount: z.number().int().positive().max(12.25 * 24000),
  segmentCount: z.number().int().positive().max(1_000_000),
  maximumModelSampleRoundingSeconds: z.literal(1 / 24000),
  semanticSynchronization: z.literal('unverified'),
}).strict();
export type AudioFrameOrderClock = z.infer<typeof audioFrameOrderClockSchema>;
export const audioFrameOrderGuidance =
  '标记clock=decoded-frame-order的音频，其offsetSeconds和观测时间只属于当前模型WAV帧序，不能当作原录屏PTS。' +
  '模型WAV没有填补原PTS间隙或删除重叠；未提供的间隙不是已听到的静音。不要将帧序的声音间隔当作原片的事件间隔或音画同步，' +
  '宿主会用已封存映射逐段核对原PTS。无法从本次输入确认的原片时序保持unknowns。';
