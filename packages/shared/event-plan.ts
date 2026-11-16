import { z } from 'zod';
import { createHash } from 'node:crypto';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const selectedJob = z.object({
  jobId: z.uuid(), actualObservationIndex: z.number().int().min(0).max(31),
  referenceObservationIndex: z.number().int().min(0).max(31),
}).strict().refine(p => p.actualObservationIndex !== p.referenceObservationIndex,
  '四侧观察需要不同的明确索引');
export const pairedEventSelectionSchema = z.object({
  referenceId: z.uuid(), video: selectedJob, audio: selectedJob,
  audioClipId: z.string().regex(/^audio-[0-2]$/u).optional(),
}).strict().refine(p => p.video.jobId !== p.audio.jobId, '视频和音频必须是独立原任务');
export type PairedEventSelection = z.infer<typeof pairedEventSelectionSchema>;

export const eventPlanPacketSchema = z.object({
  playtestId: z.uuid(), videoClipId: z.string().regex(/^(?:video-[0-2]|native-video)$/u),
  inventorySha256: sha, eventEvidence: pairedEventSelectionSchema,
}).strict();
export type EventPlanPacket = z.infer<typeof eventPlanPacketSchema>;

/** Delivery evidence only. No semantic result or synchronization threshold is
 * accepted in this receipt; those require independent observations. */
export const eventObservationReceiptSchema = z.object({
  scope: z.literal('local-event-original-pages'), packet: eventPlanPacketSchema,
  referenceId: z.uuid(), referenceVersion: sha, sourceVersion: sha,
  archiveRef: sha, resultSha256: sha, deliveredChars: z.number().int().positive(),
  receiptSha256: sha,
  eventIdentity: z.literal('unknown'), onsetAccuracy: z.literal('unknown'),
  clockAlignment: z.literal('unverified'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false), progressGranted: z.literal(false), wholeGameVerified: z.literal(false),
}).strict().refine(p => {
  const { receiptSha256, ...body } = p;
  return p.referenceId === p.packet.eventEvidence.referenceId &&
    receiptSha256 === createHash('sha256').update(JSON.stringify(body)).digest('hex');
});
export type EventObservationReceipt = z.infer<typeof eventObservationReceiptSchema>;
