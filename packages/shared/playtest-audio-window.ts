import { z } from 'zod';
import { browserAudiovisualParentSchema } from './playtest-video.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const sample = z.number().int().min(0).max(31 * 24000);
/** End is exclusive; sample indices are relative to the saved parent PCM. */
export const playtestAudioWindowSchema = z.object({
  startSample: sample,
  endSample: sample,
}).strict().refine((window) => window.endSample > window.startSample &&
  window.endSample - window.startSample <= 12 * 24000,
  '实际音轨窗口须为非空整数采样区间，最多12秒');
export type PlaytestAudioWindow = z.infer<typeof playtestAudioWindowSchema>;

export const browserPlaytestAudioWindowBindingSchema = z.object({
  version: z.literal('playtest-pcm-window-v1'),
  parent: z.object({
    playtestId: z.uuid(), projectId: z.uuid(), sessionId: z.uuid(),
    clipId: z.string().regex(/^audio-[0-2]$/u),
    sourceSha256: sha, captureSessionId: z.uuid(),
    sourceWebContentsId: z.number().int().positive(),
    sourceURL: z.string().min(1).max(2048),
    sha256: sha, bytes: z.number().int().min(46).max(1_800_000),
    manifestSha256: sha,
    audiovisualParent: browserAudiovisualParentSchema.optional(),
    webm: z.object({
      mime: z.literal('audio/webm'), sha256: sha,
      bytes: z.number().int().min(4).max(1_800_000),
    }).strict(),
    sampleRate: z.literal(24000), channels: z.literal(1),
    frameCount: sample,
    offsetSeconds: z.number().finite().nonnegative(),
    durationSeconds: z.number().finite().positive().max(31),
  }).strict(),
  window: playtestAudioWindowSchema,
  actual: z.object({
    sha256: sha, bytes: z.number().int().min(46).max(44 + 12 * 48000),
    offsetSeconds: z.number().finite().nonnegative(),
    durationSeconds: z.number().finite().positive().max(12),
    sampleRate: z.literal(24000), channels: z.literal(1),
    frameCount: sample,
    rms: z.number().min(0).max(1), peak: z.number().min(0).max(1), silent: z.boolean(),
  }).strict(),
}).strict().refine(({ parent, window, actual }) =>
  parent.durationSeconds === parent.frameCount / parent.sampleRate &&
  window.endSample <= parent.frameCount &&
  actual.frameCount === window.endSample - window.startSample &&
  actual.durationSeconds === actual.frameCount / parent.sampleRate &&
  actual.offsetSeconds === parent.offsetSeconds + window.startSample / parent.sampleRate &&
  actual.bytes === 44 + actual.frameCount * 2 &&
  actual.rms <= actual.peak && actual.silent === (actual.peak === 0),
  '实际音轨窗口的父采样、端点或字节计量不符');
const nativeParent = z.object({
  playtestId: z.uuid(), projectId: z.uuid(), sessionId: z.uuid(),
  clipId: z.string().regex(/^audio-[0-1]$/u), sourceSha256: sha,
  sha256: sha, bytes: z.number().int().min(46).max(1_800_000), manifestSha256: sha,
  sampleRate: z.literal(24000), channels: z.literal(1), frameCount: sample,
  offsetSeconds: z.number().finite().nonnegative(),
  durationSeconds: z.number().finite().positive().max(30),
  provenance: z.literal('godot-movie-writer-audio'), clock: z.literal('fixed-engine-time'),
  movie: z.object({
    engineJobId: z.uuid(), movieManifestSha256: sha,
    container: z.object({
      sha256: sha, bytes: z.number().int().min(12).max(64 * 1024 * 1024), mime: z.literal('video/x-msvideo'),
    }).strict(),
    exactPcm: z.object({
      sha256: sha, bytes: z.number().int().positive().max(60 * 48000 * 4 + 4096),
      sampleRate: z.number().int().min(8000).max(48000), channels: z.number().int().min(1).max(2),
    }).strict(),
  }).strict(),
}).strict();
export const nativePlaytestAudioWindowBindingSchema = z.object({
  version: z.literal('godot-playtest-pcm-window-v1'),
  parent: nativeParent, window: playtestAudioWindowSchema,
  actual: browserPlaytestAudioWindowBindingSchema.shape.actual,
}).strict().refine(({ parent, window, actual }) =>
  parent.durationSeconds === parent.frameCount / parent.sampleRate &&
  window.endSample <= parent.frameCount &&
  actual.frameCount === window.endSample - window.startSample &&
  actual.durationSeconds === actual.frameCount / parent.sampleRate &&
  actual.offsetSeconds === parent.offsetSeconds + window.startSample / parent.sampleRate &&
  actual.bytes === 44 + actual.frameCount * 2 &&
  actual.rms <= actual.peak && actual.silent === (actual.peak === 0),
  '原生实际音轨窗口父采样、端点或字节计量不符');
export const playtestAudioWindowBindingSchema = z.union([
  browserPlaytestAudioWindowBindingSchema, nativePlaytestAudioWindowBindingSchema,
]);
export type PlaytestAudioWindowBinding = z.infer<typeof playtestAudioWindowBindingSchema>;
