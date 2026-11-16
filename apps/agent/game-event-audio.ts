import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { clipPcm16Wav, inspectPcm16Wav } from '../../packages/shared/wav.ts';
import { snapshotMediaFile } from './media-file-snapshot.ts';
import { resourcePath } from './resource-leases.ts';
import { importProjectAsset } from './sandbox.ts';

export const eventAudioInput = z
  .object({
    mode: z.literal('event-audio'),
    sourcePath: z
      .string()
      .min(1)
      .max(400)
      .regex(/\.wav$/iu),
    expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    outputDir: z
      .string()
      .min(1)
      .max(300)
      .refine((value) => !value.endsWith('/')),
    startMs: z.number().int().min(0).max(59_999).default(0),
    durationMs: z.number().int().min(10).max(5000),
    fadeOutMs: z.number().int().min(0).max(150).optional(),
  })
  .strict();

export async function prepareEventAudio(root: string, raw: unknown) {
  const input = eventAudioInput.parse(raw);
  const sourcePath = resourcePath(input.sourcePath);
  const path = resourcePath(input.outputDir + '/event.wav');
  if (path === sourcePath) throw Error('音效输出不能覆盖源文件');
  const fadeOutMs = input.fadeOutMs ?? Math.min(12, input.durationMs);
  if (fadeOutMs > input.durationMs) throw Error('音效淡出不能长于裁剪窗口');
  const source = await snapshotMediaFile(root, sourcePath, 8);
  if (source.sha256 !== input.expectedSourceSha256) throw Error('源WAV SHA不匹配');
  const { bytes, sourceDurationSeconds } = clipPcm16Wav(
    await readFile(join(process.env.TMPDIR!, 'media', 'content')),
    { bytes: 8 * 1024 * 1024, seconds: 60 },
    { startMs: input.startMs, durationMs: input.durationMs, fadeOutMs },
  );
  const audio = inspectPcm16Wav(bytes, 8 * 1024 * 1024, 5);
  if (audio.silent) throw Error('音效裁剪窗口没有可用采样');
  const imported = await importProjectAsset(root, {
    path,
    mime: 'audio/wav',
    base64: bytes.toString('base64'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  return {
    ...imported,
    sourcePath,
    sourceSha256: source.sha256,
    sourceDurationSeconds,
    startMs: input.startMs,
    fadeOutMs,
    audio,
  };
}
