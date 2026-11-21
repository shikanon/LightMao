import { z } from 'zod';

/** These are saved records, not a full provider HTTP envelope. Historical
 * archives retain that distinction even when every saved record authenticates. */
export const perceptionOriginalsProtocol = 'perception-saved-originals-v1' as const;
export const perceptionOriginalKinds = [
  'perception-job', 'perception-input', 'perception-request',
  'perception-response', 'perception-output', 'usage',
] as const;
export const perceptionOriginalsSchema = z.object({
  protocol: z.literal(perceptionOriginalsProtocol),
  jobId: z.uuid(),
  responseEnvelope: z.literal('not-archived'),
  records: z.array(z.object({
    kind: z.enum(perceptionOriginalKinds),
    id: z.string().min(1).max(180),
    text: z.string().max(8_000_000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    bytes: z.number().int().nonnegative().max(8_000_000),
  }).strict()).max(6),
}).strict();
export type PerceptionOriginals = z.infer<typeof perceptionOriginalsSchema>;

/** Opt-in reader for future native archives. The legacy six-record protocol
 * remains unchanged; absence of a native row never upgrades an old archive. */
export const perceptionNativeOriginalsProtocol = 'perception-native-originals-v1' as const;
export const perceptionNativeOriginalsMediaType = 'application/vnd.lightmao.perception-native-originals+json';
export const perceptionNativeOriginalsSchema = z.object({
  protocol: z.literal(perceptionNativeOriginalsProtocol),
  jobId: z.uuid(),
  responseEnvelope: z.enum(['native-record-present', 'not-archived']),
  records: z.array(z.object({
    kind: z.enum([...perceptionOriginalKinds, 'perception-native-response']),
    id: z.string().min(1).max(180),
    text: z.string().max(8_000_000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    bytes: z.number().int().nonnegative().max(8_000_000),
  }).strict()).max(7),
}).strict();
export type PerceptionNativeOriginals = z.infer<typeof perceptionNativeOriginalsSchema>;
export const perceptionAnyOriginalsSchema = z.union([
  perceptionOriginalsSchema, perceptionNativeOriginalsSchema,
]);
