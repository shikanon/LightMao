import { z } from 'zod';

export const godotMovieLimits = {
  bytes: 64 * 1024 * 1024, frames: 3600, fps: 60,
  width: 1920, height: 1920, pixels: 1920 * 1080,
  pcmBytes: 60 * 48000 * 4 + 4096, decodeMs: 30000,
} as const;
export const godotMovieViewportSchema = z.object({
  width: z.number().int().min(120).max(godotMovieLimits.width),
  height: z.number().int().min(120).max(godotMovieLimits.height),
}).strict().refine(v => v.width * v.height <= godotMovieLimits.pixels,
  '原生录像视口超过像素预算');
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const blob = z.object({ sha256: sha, bytes: z.number().int().positive() }).strict();
export const godotMovieReceiptSchema = z.object({
  version: z.literal('godot-movie-v1'),
  engineJobId: z.uuid(), projectId: z.uuid(), sourceSha256: sha,
  engine: z.object({ version: z.string().min(1).max(128), sha256: sha }).strict(),
  driverSha256: sha, commandsSha256: sha, observationsSha256: sha,
  decoderSha256: sha,
  viewport: godotMovieViewportSchema,
  container: blob.extend({ mime: z.literal('video/x-msvideo'), bytes: z.number().int().min(12).max(godotMovieLimits.bytes) }),
  video: z.object({
    timeBase: z.literal('1/60'),
    frameCount: z.number().int().min(2).max(godotMovieLimits.frames),
    frameSeconds: z.array(z.number().finite().nonnegative()).min(2).max(godotMovieLimits.frames),
    durationSeconds: z.number().positive().max(60),
    decodedFramesSha256: sha,
    coverage: z.literal('all-decoded-frames'),
  }).strict(),
  pcm: blob.extend({
    bytes: z.number().int().min(46).max(godotMovieLimits.pcmBytes),
    mime: z.literal('audio/wav'), sampleRate: z.number().int().min(8000).max(48000),
    channels: z.union([z.literal(1), z.literal(2)]), frameCount: z.number().int().positive(),
    durationSeconds: z.number().positive().max(60), rms: z.number().min(0).max(1),
    peak: z.number().min(0).max(1), silent: z.boolean(),
    conversion: z.literal('pcm-stream-copy'),
  }),
  provenance: z.literal('godot-movie-writer'),
  clock: z.literal('fixed-engine-time'),
  audioVideoContainer: z.literal('same-original-container'),
  semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false),
  manifestSha256: sha,
}).strict().superRefine((v, ctx) => {
  // Hash validation is performed by the reader; the shared schema validates
  // every frame and PCM endpoint, independently of declared durations.
  if (v.video.frameSeconds.length !== v.video.frameCount ||
    v.video.frameSeconds.some((t, i) => Math.abs(t - i / 60) > 1e-9) ||
    v.video.durationSeconds !== v.video.frameCount / 60 ||
    v.pcm.durationSeconds !== v.pcm.frameCount / v.pcm.sampleRate ||
    Math.abs(v.pcm.durationSeconds - v.video.durationSeconds) > 1 / v.pcm.sampleRate ||
    v.pcm.rms > v.pcm.peak || v.pcm.silent !== (v.pcm.peak === 0))
    ctx.addIssue({ code: 'custom', message: '原生录像逐帧与PCM计量不符' });
});
export type GodotMovieReceipt = z.infer<typeof godotMovieReceiptSchema>;
export type GodotMovieCapture =
  | { status: 'pending'; provenance: 'godot-movie-writer'; acceptance: false }
  | { status: 'available'; receipt: GodotMovieReceipt; acceptance: false }
  | { status: 'unavailable' | 'partial'; reason: string;
      original?: { bytes: number; sha256: string }; acceptance: false };
