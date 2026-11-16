import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const browserAudiovisualParentSchema = z.object({
  videoClipId: z.string().regex(/^video-[0-2]$/),
  videoManifestSha256: sha, containerSha256: sha,
  containerBytes: z.number().int().positive().max(4 * 1024 * 1024),
  rawPcmSha256: sha, rawPcmBytes: z.number().int().positive().max(6 * 1024 * 1024),
  rawSampleRate: z.number().int().min(8000).max(48000),
  rawChannels: z.number().int().min(1).max(2),
  rawTimelineSha256: sha,
  conversion: z.literal('ffmpeg-mono-24000-pcm16'),
}).strict();
export type BrowserAudiovisualParent = z.infer<typeof browserAudiovisualParentSchema>;
export interface BrowserAudiovisualAudio {
  clipId: string;
  rawPcm: { sha256: string; bytes: number; sampleRate: number; channels: number;
    frameCount: number; durationSeconds: number; peak: number; rms: number; silent: boolean };
  /** PTS in a declared 1/sampleRate time base. PCM is decoded frame order;
   * gaps and overlaps are retained, never silently filled or flattened. */
  frames: { ptsSamples: number; firstSample: number; frameCount: number }[];
  timelineSha256: string;
  firstSeconds: number; lastEndSeconds: number;
  modelWav: BrowserAudiovisualAudio['rawPcm'];
  audioWebm: { bytes: number; sha256: string };
  conversion: 'ffmpeg-mono-24000-pcm16';
  semanticSynchronization: 'unverified';
}

export interface BrowserVideoSource {
  captureId: string;
  sourceWebContentsId: number;
  sourceURL: string;
  sourceFrameProcessId: number;
  sourceFrameRoutingId: number;
  hostAudioMuted: true;
  startedAt: string;
  startedMonotonicNs: string;
  captureReadyAt: string;
  captureReadyMonotonicNs: string;
  /** New captures use a host lower bound acknowledged before MediaRecorder.start;
   * absent on historical receipts whose clocks were recorded after the response. */
  captureClockBoundary?: 'host-ack-before-recorder-start';
}
export interface BrowserVideoSettings {
  width: number; height: number; frameRate: number; displaySurface: 'browser';
}
export type BrowserVideoStart =
  | (BrowserVideoSource & { status: 'started'; maxSeconds: number; maxBytes: number;
    fps: number; settings: BrowserVideoSettings; mime: string; includeAudio?: true })
  | { status: 'unavailable'; reason: string };
export type BrowserVideoResult =
  | (BrowserVideoSource & {
    status: 'captured'; webmBase64: string; webmBytes: number; webmSha256: string;
    mime: string; settings: BrowserVideoSettings;
    endedAt: string; endedMonotonicNs: string; stopReason: 'finish' | 'max_seconds';
    decodedTimeline: 'not-inspected'; audioCaptured: boolean; enableLocalEcho?: false; acceptance: false;
  })
  | { status: 'unavailable'; reason: string };
export interface PlaytestVideoSample {
  id: string; playtestId: string; projectId: string; sessionId: string; sourceSha256: string;
  source: BrowserVideoSource;
  endedAt: string; endedMonotonicNs: string; stopReason: 'finish' | 'max_seconds';
  offsetSeconds: number;
  webm: { mime: string; bytes: number; sha256: string };
  settings: BrowserVideoSettings;
  timeline: {
    frameSeconds: number[]; frameCount: number; firstSeconds: number; lastSeconds: number;
    maximumObservedGapSeconds: number; coverage: 'all-decoded-frames'; droppedFrames: 'unknown';
  };
  decoderSha256: string;
  startObservation: { observationId: string; observedAt: string; step: number; phase?: string;
    phaseProvenance: 'game-declared-untrusted' };
  endObservation?: PlaytestVideoSample['startObservation'];
  provenance: 'host-webcontents-video-capture'; audioCaptured: boolean;
  audio?: BrowserAudiovisualAudio; acceptance: false;
  manifestSha256: string;
}
export interface PlaytestVideoCapture {
  status: 'pending' | 'recording' | 'available' | 'unavailable';
  requestedSeconds: number; samples: PlaytestVideoSample[]; reason?: string;
  provenance: 'host-webcontents-video-capture'; audioCaptured: boolean; acceptance: false;
}
export interface NativePlaytestVideoSample {
  id: 'native-video';
  playtestId: string; projectId: string; sessionId: string; sourceSha256: string;
  engineJobId: string; movieManifestSha256: string;
  manifestSha256: string;
  container: import('./godot-movie.ts').GodotMovieReceipt['container'];
  timeline: import('./godot-movie.ts').GodotMovieReceipt['video'] & { firstSeconds: number; lastSeconds: number };
  provenance: 'godot-movie-writer'; clock: 'fixed-engine-time';
  audioCaptured: true; acceptance: false;
}
