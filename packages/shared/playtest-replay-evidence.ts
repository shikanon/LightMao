import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
/** Verified input sequence only. Neither state assertions nor this receipt
 * establish equivalent pixels, body motion, sound or event synchronization. */
export const nativeReplayEvidenceSchema = z.object({
  scope: z.literal('same-native-input-commands'),
  baselinePlaytestId: z.uuid(),
  baselineSourceVersion: sha,
  recipeSha256: sha,
  commandsSha256: sha,
  confirmedCommands: z.number().int().positive().max(64),
  receiptSha256: sha,
  mediaFidelityVerified: z.literal(false),
}).strict();
export type NativeReplayEvidence = z.infer<typeof nativeReplayEvidenceSchema>;

/** Host command values and durations only; browser scheduling gaps remain
 * outside this evidence even when all stop and assertion originals agree. */
export const browserReplayEvidenceSchema = z.object({
  scope: z.literal('same-browser-input-commands'),
  timing: z.literal('host-command-durations-only'),
  baselinePlaytestId: z.uuid(),
  baselineSourceVersion: sha,
  recipeSha256: sha,
  commandsSha256: sha,
  confirmedCommands: z.number().int().positive(),
  receiptSha256: sha,
  mediaFidelityVerified: z.literal(false),
}).strict();
export type BrowserReplayEvidence = z.infer<typeof browserReplayEvidenceSchema>;
export type PlaytestReplayEvidence = NativeReplayEvidence | BrowserReplayEvidence;
