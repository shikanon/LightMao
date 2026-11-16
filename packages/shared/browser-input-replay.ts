import { z } from 'zod';

const id = z.string().regex(/^[\w:-]{1,120}$/u);
const target = z.object({ node: z.string().regex(/^node-\d+$/u), label: z.string().max(300) }).strict();
const coord = z.number().int().min(0).max(32768);
/** Exact values used by the fixed Electron dispatcher. These are expectations,
 * never permission to bypass live observed controls. */
export const browserInputCommandSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('CLICK'), actionId: id, target, x: coord, y: coord }).strict(),
  z.object({ operation: z.literal('TYPE_TEXT'), actionId: id, target, text: z.string().max(1000) }).strict(),
  z.object({ operation: z.literal('SELECT'), actionId: id, target, value: z.string().max(1000) }).strict(),
  z.object({ operation: z.literal('PRESS_KEY'), actionId: id,
    key: z.string().regex(/^(?:Up|Down|Left|Right|Space|Return|Escape|Shift|[A-Z0-9])$/u),
    holdMs: z.number().int().min(20).max(500) }).strict(),
  z.object({ operation: z.enum(['SCROLL_UP', 'SCROLL_DOWN']), actionId: id,
    x: z.literal(500), y: z.literal(350), deltaY: z.union([z.literal(500), z.literal(-500)]),
    deltaX: z.literal(0) }).strict().refine(c => c.deltaY === (c.operation === 'SCROLL_DOWN' ? -500 : 500)),
  z.object({ operation: z.literal('WAIT'), actionId: z.literal('wait'), waitMs: z.literal(1000) }).strict(),
]);
export type BrowserInputCommand = z.infer<typeof browserInputCommandSchema>;
const monotonic = z.string().regex(/^\d{1,30}$/u);
export const browserInputReceiptSchema = z.object({
  protocol: z.literal('browser-input-receipt-v1'),
  provenance: z.literal('host-browser-rpc'),
  commandIndex: z.number().int().positive(),
  rpcCommandId: z.number().int().positive(),
  sourceWebContentsId: z.number().int().positive(),
  observationId: z.uuid(), afterObservationId: z.uuid(),
  command: browserInputCommandSchema,
  startedAt: z.iso.datetime(), endedAt: z.iso.datetime(),
  startedMonotonicNs: monotonic, endedMonotonicNs: monotonic,
}).strict().refine(r => r.observationId !== r.afterObservationId &&
  BigInt(r.endedMonotonicNs) >= BigInt(r.startedMonotonicNs) &&
  Date.parse(r.endedAt) >= Date.parse(r.startedAt));
export type BrowserInputReceipt = z.infer<typeof browserInputReceiptSchema>;
export const browserInputCount = (commands: readonly BrowserInputCommand[]) =>
  commands.filter(c => !['WAIT', 'SCROLL_UP', 'SCROLL_DOWN'].includes(c.operation)).length;
