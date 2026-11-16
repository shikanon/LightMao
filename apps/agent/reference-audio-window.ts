import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import type { IsolatedExecutor } from './isolation.ts';
import { runMediaProcess } from './media-runtime.ts';
import { inspectCapturedWav } from './playtest-audio.ts';

import { audioObservationWindowSchema } from '../../packages/shared/reference-audio-selection.ts';
export { audioObservationWindowSchema, playtestAudioReferenceSelectionSchema } from '../../packages/shared/reference-audio-selection.ts';
export type { PlaytestAudioReferenceSelection } from '../../packages/shared/reference-audio-selection.ts';
export type AudioObservationWindow = z.infer<typeof audioObservationWindowSchema>;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Clip the chosen original track in the media sandbox. Use actual decoded
 * sample PTS and count so silence, delayed starts and discontinuities stay distinct. */
export async function sampleReferenceAudioWindow(options: {
  executor: IsolatedExecutor;
  binary: { path: string; sha256: string };
  source: Buffer;
  window: AudioObservationWindow;
  signal: AbortSignal;
}) {
  const { executor, binary, source, signal, window } = options;
  const start = window.startSeconds.toFixed(3);
  const end = (window.startSeconds + window.durationSeconds).toFixed(3);
  const folder = await mkdtemp(join(tmpdir(), 'lightmao-reference-audio-'));
  try {
    signal.throwIfAborted();
    await writeFile(join(folder, 'original'), source, { flag: 'wx', mode: 0o600, signal });
    const log = await runMediaProcess(
      executor,
      binary,
      folder,
      [
        '-copyts', '-start_at_zero', '-ss', start, '-i', 'original',
        '-map', '0:a:0', '-vn',
        '-af',
        `aresample=24000,aformat=sample_fmts=s16:channel_layouts=mono,atrim=start=${start}:end=${end},asettb=1/24000,ashowinfo`,
        '-c:a', 'pcm_s16le', 'sample.wav',
      ],
      signal,
      25000,
    );
    const bytes = await readFile(join(folder, 'sample.wav'), { signal });
    const pcm = inspectCapturedWav(bytes);
    const frames = [...log.matchAll(/\bn:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:[^\n]*?\bnb_samples:(\d+)/g)];
    const first = Number(frames[0]?.[1]);
    let sampleCount = 0;
    for (const [, pts, count] of frames) {
      if (Math.abs(Number(pts) - first - sampleCount) > 1)
        throw Error('此参考音轨窗口含不连续采样，无法验证时间');
      sampleCount += Number(count);
    }
    if (
      !Number.isSafeInteger(first) ||
      first < Math.round(window.startSeconds * pcm.sampleRate) ||
      first + pcm.frameCount > Math.round(Number(end) * pcm.sampleRate) + 1 ||
      sampleCount !== pcm.frameCount
    )
      throw Error('实际参考音轨时间或PCM长度不符合选定窗口');
    return {
      bytes,
      sample: {
        pipelineVersion: 'reference-audio-window-v1' as const,
        sourceSha256: hash(source),
        decoderSha256: binary.sha256,
        window,
        audio: {
          id: 'reference-audio' as const,
          offsetSeconds: first / pcm.sampleRate,
          sha256: hash(bytes),
          bytes: bytes.length,
          ...pcm,
        },
      },
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
