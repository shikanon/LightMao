import { createHash } from 'node:crypto';
import type { CapturedPlaytestAudioSample } from '../../packages/shared/types.ts';
import { selectPcm16Wav } from '../../packages/shared/wav.ts';
import {
  playtestAudioWindowSchema, playtestAudioWindowBindingSchema,
  browserPlaytestAudioWindowBindingSchema, nativePlaytestAudioWindowBindingSchema,
  type PlaytestAudioWindow, type PlaytestAudioWindowBinding,
} from '../../packages/shared/playtest-audio-window.ts';
import { inspectCapturedWav, PLAYTEST_AUDIO_LIMITS } from './playtest-audio.ts';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
export function playtestAudioWindowParent(sample: CapturedPlaytestAudioSample) {
  if (sample.provenance === 'godot-movie-writer-audio') return {
    playtestId: sample.playtestId, projectId: sample.projectId, sessionId: sample.sessionId,
    clipId: sample.id, sourceSha256: sample.sourceSha256, sha256: sample.sha256, bytes: sample.bytes,
    manifestSha256: sample.manifestSha256, sampleRate: sample.sampleRate, channels: sample.channels,
    frameCount: sample.frameCount, offsetSeconds: sample.offsetSeconds, durationSeconds: sample.durationSeconds,
    provenance: sample.provenance, clock: sample.clock, movie: sample.parent,
  };
  return {
    playtestId: sample.playtestId, projectId: sample.projectId, sessionId: sample.sessionId,
    clipId: sample.id, sourceSha256: sample.sourceSha256,
    captureSessionId: sample.captureSessionId, sourceWebContentsId: sample.sourceWebContentsId,
    sourceURL: sample.sourceURL, sha256: sample.sha256, bytes: sample.bytes,
    manifestSha256: sample.manifestSha256, webm: sample.webm,
    ...(sample.audiovisualParent ? { audiovisualParent: sample.audiovisualParent } : {}),
    sampleRate: sample.sampleRate, channels: sample.channels, frameCount: sample.frameCount,
    offsetSeconds: sample.offsetSeconds, durationSeconds: sample.durationSeconds,
  };
}
export function matchesPlaytestAudioWindowParent(
  sample: CapturedPlaytestAudioSample, binding: PlaytestAudioWindowBinding,
) {
  if ((binding.version === 'godot-playtest-pcm-window-v1') !==
      (sample.provenance === 'godot-movie-writer-audio')) return false;
  const schema = binding.version === 'godot-playtest-pcm-window-v1'
    ? nativePlaytestAudioWindowBindingSchema.shape.parent : browserPlaytestAudioWindowBindingSchema.shape.parent;
  const actual = schema.safeParse(binding.parent), expected = schema.safeParse(playtestAudioWindowParent(sample));
  // Both sides contain every strict parent field. Canonical schema ordering
  // avoids treating webm/audiovisualParent insertion order as a source change;
  // original sealed bytes, manifests, request hashes and objects stay untouched.
  return actual.success && expected.success && JSON.stringify(actual.data) === JSON.stringify(expected.data);
}

/** Caller reads the sealed WAV, WebM and manifest first. This pure operation
 * verifies that parent PCM and derives a bounded submission without recapture,
 * writes, database effects or provider calls. */
export function selectPlaytestAudioWindow(
  sample: CapturedPlaytestAudioSample, parentBytes: Buffer, requested: PlaytestAudioWindow,
) {
  const window = playtestAudioWindowSchema.parse(requested);
  const { manifestSha256, ...body } = sample;
  const pcm = inspectCapturedWav(parentBytes);
  if (sample.mime !== 'audio/wav' ||
      !['host-webcontents-audio-capture', 'godot-movie-writer-audio'].includes(sample.provenance) ||
      sample.acceptance !== false || sample.playbackMuted !== true ||
      hash(JSON.stringify(body)) !== manifestSha256 ||
      hash(parentBytes) !== sample.sha256 || parentBytes.length !== sample.bytes ||
      Object.entries(pcm).some(([key, value]) => sample[key as keyof CapturedPlaytestAudioSample] !== value))
    throw Error('实际音轨窗口的父清单或PCM已变化');
  const bytes = selectPcm16Wav(parentBytes, {
    bytes: PLAYTEST_AUDIO_LIMITS.clipBytes, seconds: PLAYTEST_AUDIO_LIMITS.clipSeconds + 1,
  }, window);
  const binding = playtestAudioWindowBindingSchema.parse({
    version: sample.provenance === 'godot-movie-writer-audio'
      ? 'godot-playtest-pcm-window-v1' : 'playtest-pcm-window-v1',
    parent: playtestAudioWindowParent(sample), window,
    actual: {
      sha256: hash(bytes), bytes: bytes.length,
      offsetSeconds: sample.offsetSeconds + window.startSample / sample.sampleRate,
      ...inspectCapturedWav(bytes),
    },
  });
  return { bytes, binding };
}
