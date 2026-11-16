import { z } from 'zod';
import { audioFrameOrderClockSchema } from '../../packages/shared/audio-frame-order-clock.ts';
import { playtestAudioWindowBindingSchema } from '../../packages/shared/playtest-audio-window.ts';
import { perceptionResult } from '../../packages/shared/perception.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const audio = z.object({
  id: z.enum(['actual-audio', 'reference-audio']), kind: z.literal('audio'), sha256: sha,
  bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  seconds: z.number().finite().nonnegative(), durationSeconds: z.number().finite().positive(),
  clock: audioFrameOrderClockSchema.optional(),
}).passthrough();
const jobSchema = z.object({
  id: z.uuid(), purpose: z.literal('audio'),
  requestId: z.string().regex(/^playtest-audio-observation:[a-f0-9]{64}$/u),
  sourceVersion: sha, referenceVersion: sha.optional(), model: z.string().min(1).max(200),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
  inputManifest: z.array(audio).min(1).max(2),
  error: z.string().optional(), result: z.unknown().optional(),
  audioFidelityReview: z.unknown().optional(),
}).passthrough();
const wrapperSchema = z.object({
  playtestId: z.uuid(), captureKind: z.literal('audio'), sourceVersion: sha,
  audioBytes: z.number().int().positive(),
  audio: z.object({
    id: z.string().regex(/^audio-[0-2]$/u), playtestId: z.uuid(), sourceSha256: sha,
    sha256: sha, manifestSha256: sha, bytes: z.number().int().positive(),
    sampleRate: z.literal(24000), channels: z.literal(1), frameCount: z.number().int().positive(),
    offsetSeconds: z.number().finite().nonnegative(), durationSeconds: z.number().finite().positive(),
    provenance: z.enum(['host-webcontents-audio-capture', 'godot-movie-writer-audio']),
    clock: z.literal('fixed-engine-time').optional(),
  }).passthrough(),
  audioWindow: playtestAudioWindowBindingSchema.optional(),
  observation: jobSchema,
}).passthrough();
const clip = (s: string, cap: number) => s.length <= cap ? s : s.slice(0, cap - 1) + '…';

/** Extractive ordinary-audio decision context. The submitted evidence clocks
 * stay independent. This is neither a lineage verifier nor an independent
 * fidelity verdict; full bytes, bindings and observations stay in the archive. */
export function savedPlaytestAudioContext(name: string, value: unknown, limit: number): string | undefined {
  if (!['inspect_playtest_capture', 'get_perception_result'].includes(name)) return;
  const wrapped = name === 'inspect_playtest_capture' ? wrapperSchema.safeParse(value) : undefined;
  if (wrapped && !wrapped.success) return;
  const wrapper = wrapped?.success ? wrapped.data : undefined;
  const parsed = wrapper ? { success: true as const, data: wrapper.observation } : jobSchema.safeParse(value);
  if (!parsed.success) return;
  const job = parsed.data, actual = job.inputManifest[0], reference = job.inputManifest[1];
  // Independent reviews use their existing review-specific context/archive.
  // Ordinary observations can never inherit a historical independent verdict.
  if (job.audioFidelityReview !== undefined || actual.id !== 'actual-audio' || actual.clock ||
    reference && reference.id !== 'reference-audio' ||
    !!reference !== !!job.referenceVersion ||
    reference?.clock && (reference.clock.sourceSha256 !== job.referenceVersion ||
      reference.seconds !== 0 || reference.durationSeconds !== reference.clock.frameCount / reference.clock.sampleRate))
    return;
  if (wrapper) {
    const a = wrapper.audio, binding = wrapper.audioWindow;
    if (job.sourceVersion !== wrapper.sourceVersion || a.sourceSha256 !== wrapper.sourceVersion ||
      a.playtestId !== wrapper.playtestId || a.durationSeconds !== a.frameCount / a.sampleRate ||
      a.provenance === 'godot-movie-writer-audio' && a.clock !== 'fixed-engine-time' ||
      a.provenance === 'host-webcontents-audio-capture' && a.clock !== undefined) return;
    if (binding && (binding.parent.playtestId !== wrapper.playtestId ||
      binding.parent.clipId !== a.id || binding.parent.sourceSha256 !== a.sourceSha256 ||
      binding.parent.manifestSha256 !== a.manifestSha256 || binding.parent.sha256 !== a.sha256 ||
      binding.parent.bytes !== a.bytes || binding.parent.frameCount !== a.frameCount ||
      binding.parent.offsetSeconds !== a.offsetSeconds ||
      (binding.version === 'godot-playtest-pcm-window-v1') !== (a.provenance === 'godot-movie-writer-audio'))) return;
    const submitted = binding?.actual ?? a;
    if (actual.sha256 !== submitted.sha256 || actual.bytes !== submitted.bytes ||
      wrapper.audioBytes !== submitted.bytes || actual.seconds !== submitted.offsetSeconds ||
      actual.durationSeconds !== submitted.durationSeconds) return;
  }
  const checked = job.status === 'completed' ? perceptionResult.safeParse(job.result) : undefined;
  if (checked && (!checked.success || checked.data.audioFidelityReview || checked.data.observations.some(o => {
    const input = job.inputManifest.find(a => a.id === o.evidenceId);
    return !input || o.timeBasis !== undefined ||
      o.startSeconds !== undefined && (o.startSeconds < input.seconds || o.startSeconds > input.seconds + input.durationSeconds) ||
      o.endSeconds !== undefined && (o.endSeconds < input.seconds || o.endSeconds > input.seconds + input.durationSeconds ||
        o.startSeconds !== undefined && o.endSeconds < o.startSeconds);
  }))) return;
  const facts = checked?.success ? checked.data : undefined;
  for (const cap of [160, 100, 64, 40]) {
    const observations = facts?.observations.slice(0, 2).map((o, index) => ({
      index, evidenceId: o.evidenceId, text: clip(o.text, cap), confidence: o.confidence,
      ...(o.startSeconds !== undefined ? { startSeconds: o.startSeconds } : {}),
      ...(o.endSeconds !== undefined ? { endSeconds: o.endSeconds } : {}),
      ...(o.transcript ? { transcript: clip(o.transcript, Math.min(cap, 100)) } : {}),
    })) ?? [];
    const unknowns = facts?.unknowns.slice(0, 2).map(s => clip(s, Math.min(cap, 100))) ?? [];
    const projected = {
      version: 'playtest-audio-observation-context-v1', id: job.id,
      sourceVersion: job.sourceVersion, referenceVersion: job.referenceVersion,
      status: job.status, model: clip(job.model, 80),
      ...(job.error ? { error: clip(job.error, 160) } : {}),
      ...(wrapper ? {
        playtestId: wrapper.playtestId, audioClipId: wrapper.audio.id,
        ...(wrapper.audioWindow ? { actualWindow: wrapper.audioWindow.window } : {}),
        actualCaptureClock: wrapper.audio.provenance === 'godot-movie-writer-audio' ? 'fixed-engine-time' : 'host-capture-offset',
      } : {}),
      audios: job.inputManifest.map(a => ({
        id: a.id, seconds: a.seconds, durationSeconds: a.durationSeconds,
        ...(a.clock ? { clock: { clock: a.clock.clock, sampleRate: a.clock.sampleRate,
          frameCount: a.clock.frameCount, segmentCount: a.clock.segmentCount, mappingSha256: a.clock.mappingSha256 } } : {}),
      })),
      inputManifestFieldsOmitted: true,
      ...(facts ? {
        result: { summary: clip(facts.summary, cap), observations, unknowns },
        ...(facts.summary.length > cap ? { summaryTruncated: true } : {}),
        ...(facts.observations.slice(0, 2).some(o => o.text.length > cap) ||
          facts.unknowns.slice(0, 2).some(s => s.length > Math.min(cap, 100)) ? { textTruncated: true } : {}),
        ...(facts.observations.slice(0, 2).some(o => (o.transcript?.length ?? 0) > Math.min(cap, 100))
          ? { transcriptTruncated: true } : {}),
        ...(facts.transcript ? { aggregateTranscriptOmitted: true } : {}),
        omittedObservations: facts.observations.length - observations.length,
        omittedUnknowns: facts.unknowns.length - unknowns.length,
      } : {}),
      coverage: 'submitted-audio-clips-only', semanticSynchronization: 'unverified', grantsAcceptance: false,
      note: '各证据时间独立；帧序时间不等于原PTS。完整谱系/省略观察见原档；未判保真。',
    };
    const s = JSON.stringify(projected); if (s.length <= limit) return s;
  }
}
