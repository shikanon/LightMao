import { z } from 'zod';
import { audioFrameOrderClockSchema } from '../../packages/shared/audio-frame-order-clock.ts';
import { perceptionResult } from '../../packages/shared/perception.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const jobSchema = z.object({
  id: z.uuid(), purpose: z.literal('audio'),
  requestId: z.string().regex(/^reference-window:[a-f0-9]{64}$/u),
  sourceVersion: sha, model: z.string().min(1).max(200),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
  error: z.string().optional(), result: z.unknown().optional(),
  inputManifest: z.array(z.object({
    id: z.literal('reference-audio'), kind: z.literal('audio'), sha256: sha,
    bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    seconds: z.literal(0), durationSeconds: z.number().finite().positive(),
    clock: audioFrameOrderClockSchema,
  }).passthrough()).length(1),
}).passthrough();
const clip = (s: string, limit: number) => s.length <= limit ? s : s.slice(0, limit - 1) + '…';

/** Extractive decision context, not a provenance verifier. Times stay on the
 * submitted WAV clock. Main uses the original indexed observation to request
 * its sealed PTS mapping; this projection never maps, quantizes or accepts it.
 * Legacy clocks and other audio-job families retain their original summaries. */
export function savedAudioObservationContext(name: string, value: unknown, limit: number): string | undefined {
  if (!['analyze_reference', 'get_perception_result'].includes(name)) return;
  const parsed = jobSchema.safeParse(value); if (!parsed.success) return;
  const job = parsed.data, audio = job.inputManifest[0], clock = audio.clock;
  if (clock.sourceSha256 !== job.sourceVersion || audio.durationSeconds !== clock.frameCount / clock.sampleRate) return;
  const checked = job.status === 'completed' ? perceptionResult.safeParse(job.result) : undefined;
  if (checked && (!checked.success || checked.data.observations.some(o =>
    o.evidenceId !== audio.id || o.timeBasis !== undefined ||
    o.startSeconds !== undefined && o.startSeconds > audio.durationSeconds ||
    o.endSeconds !== undefined && (o.endSeconds > audio.durationSeconds ||
      o.startSeconds !== undefined && o.endSeconds < o.startSeconds)))) return;
  const facts = checked?.success ? checked.data : undefined;
  for (const cap of [160, 120, 80, 48]) {
    const observations = facts?.observations.slice(0, 2).map((o, index) => ({
      index, evidenceId: o.evidenceId, text: clip(o.text, cap), confidence: o.confidence,
      ...(o.startSeconds !== undefined ? { startSeconds: o.startSeconds } : {}),
      ...(o.endSeconds !== undefined ? { endSeconds: o.endSeconds } : {}),
      ...(o.transcript ? { transcript: clip(o.transcript, Math.min(cap, 100)) } : {}),
    })) ?? [];
    const unknowns = facts?.unknowns.slice(0, 2).map(s => clip(s, Math.min(cap, 100))) ?? [];
    const projected = {
      version: 'reference-audio-observation-context-v1', id: job.id,
      sourceVersion: job.sourceVersion, status: job.status, model: clip(job.model, 80),
      ...(job.error ? { error: clip(job.error, 160) } : {}),
      audio: { evidenceId: audio.id, seconds: audio.seconds, durationSeconds: audio.durationSeconds,
        clock: clock.clock, sampleRate: clock.sampleRate, frameCount: clock.frameCount,
        mappingSha256: clock.mappingSha256, segmentCount: clock.segmentCount },
      ...(facts ? {
        result: { summary: clip(facts.summary, cap), observations, unknowns },
        summaryTruncated: facts.summary.length > cap,
        textTruncated: facts.observations.slice(0, 2).some(o => o.text.length > cap) ||
          facts.unknowns.slice(0, 2).some(s => s.length > Math.min(cap, 100)),
        transcriptTruncated: facts.observations.slice(0, 2).some(o => (o.transcript?.length ?? 0) > Math.min(cap, 100)),
        aggregateTranscriptOmitted: !!facts.transcript,
        omittedObservations: facts.observations.length - observations.length,
        omittedUnknowns: facts.unknowns.length - unknowns.length,
      } : {}),
      coverage: 'single-submitted-reference-wav-only', semanticSynchronization: 'unverified', grantsAcceptance: false,
      note: `模型音频帧序窗口：从 ${audio.seconds} 秒起，实采 ${audio.durationSeconds} 秒；原PTS间隙/重叠和音画同步未验证。` +
        '用已选referenceId及audioObservation:{jobId:id,observationIndex:index}回读原PTS。完整观察和省略项见原归档。',
    };
    const s = JSON.stringify(projected);
    if (s.length <= limit) return s;
  }
}
