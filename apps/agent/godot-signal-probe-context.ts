import { z } from 'zod';
import { godotSignalProbeSchema } from '../../packages/shared/godot-signal-probe.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const module = z.object({ path: z.string().max(400), sha256: sha }).strict();
const injectedReport = z.object({
  protocol: z.literal('godot-signal-probe-v1'), sourceSha256: sha, driverSha256: sha,
  producer: module, consumer: module, signal: z.string().max(80),
  signature: z.array(z.object({ name: z.string().max(300), type: z.number().int().min(0).max(64),
    className: z.string().max(300) }).strict()).max(8),
  injectedArgs: z.array(z.json()).max(8), capturedArgs: z.array(z.array(z.json()).max(8)).max(2),
  before: z.json().optional(), after: z.json().optional(),
  assertions: z.array(z.object({
    path: z.string().max(300), equals: z.json(), passed: z.boolean(),
    observedMissing: z.boolean(), observed: z.json().optional(),
  }).strict()).max(32),
  status: z.enum(['passed', 'mismatch', 'unavailable']), reason: z.string().max(200).optional(),
  inputOrigin: z.literal('host-injected-signal'),
  consumerObservationOrigin: z.literal('project-method-return'),
  scope: z.literal('single-injected-event-interface-diagnostic'), grantsAcceptance: z.literal(false),
}).strict();
const producedReport = injectedReport.omit({ injectedArgs: true }).extend({
  protocol: z.literal('godot-produced-signal-probe-v1'),
  inputOrigin: z.literal('host-called-producer-methods'),
  scope: z.literal('producer-method-event-interface-diagnostic'),
  emission: godotSignalProbeSchema.shape.emission.unwrap(),
  methodCalls: z.array(z.object({
    index: z.number().int().min(0).max(7), iteration: z.number().int().min(0).max(119),
    result: z.json(),
  }).strict()).max(240),
  capturedArgs: z.array(z.array(z.json()).max(8)).max(32),
  assertions: z.array(z.union([
    injectedReport.shape.assertions.element,
    z.object({
      path: z.string().max(300), equalsEvent: z.string().max(300), passed: z.boolean(),
      observedMissing: z.boolean(), observed: z.json().optional(),
      expectedMissing: z.boolean(), expected: z.json().optional(),
    }).strict(),
  ])).max(32),
}).strict();
const report = z.union([injectedReport, producedReport]);

/** Preserve the actual mismatched values and source identity in ordinary Main
 * and child requests. Whole rows/fields may be omitted, never clipped into JSON. */
export function godotSignalProbeContext(name: string, value: unknown, limit: number) {
  if (name !== 'run_godot' || !value || typeof value !== 'object' || Array.isArray(value)) return;
  const job = value as Record<string, any>, parsed = report.safeParse(job.signalProbeReport);
  if (!parsed.success || job.action !== 'probe_signal' || job.source !== 'godot-engine' ||
    job.id !== job.logRef || typeof job.id !== 'string' ||
    job.snapshot?.sha256 !== parsed.data.sourceSha256) return;
  const original = parsed.data;
  if (original.assertions.some(a => a.observedMissing === Object.hasOwn(a, 'observed')) ||
    original.assertions.some(a => 'equalsEvent' in a && a.expectedMissing === Object.hasOwn(a, 'expected')) ||
    original.status === 'passed' && (!original.assertions.length || original.assertions.some(a => !a.passed)) ||
    original.status === 'mismatch' && !original.assertions.some(a => !a.passed)) return;
  if (Buffer.byteLength(JSON.stringify(job)) <= limit) return JSON.stringify(job);
  const { signature, capturedArgs, before, after, assertions, ...rest } = original;
  const { injectedArgs, emission, methodCalls, ...identity } = rest as typeof rest & {
    injectedArgs?: unknown; emission?: unknown; methodCalls?: unknown;
  };
  const reduced: Record<string, any> = { ...identity, assertions: [],
    omittedAssertions: assertions.length,
    omittedFields: ['signature', 'injectedArgs', 'emission', 'methodCalls', 'capturedArgs', 'before', 'after'] };
  const result = { action: 'probe_signal', source: job.source, id: job.id, logRef: job.logRef,
    status: job.status, verification: job.verification, code: job.code, signalProbeReport: reduced,
    interpretation: '接口诊断；省略项按原归档回读。' };
  const output = () => JSON.stringify(result);
  if (Buffer.byteLength(output()) > limit) return;
  for (const row of [...assertions].sort((a, b) => Number(a.passed) - Number(b.passed) ||
    Buffer.byteLength(JSON.stringify(a)) - Buffer.byteLength(JSON.stringify(b)))) {
    reduced.assertions.push(row); reduced.omittedAssertions--;
    if (Buffer.byteLength(output()) > limit) {
      reduced.assertions.pop(); reduced.omittedAssertions++;
    }
  }
  for (const [key, item] of Object.entries({ signature, after, capturedArgs, methodCalls, emission, injectedArgs, before })) {
    if (item === undefined) { reduced.omittedFields = reduced.omittedFields.filter((k: string) => k !== key); continue; }
    reduced[key] = item;
    reduced.omittedFields = reduced.omittedFields.filter((k: string) => k !== key);
    if (Buffer.byteLength(output()) > limit) { delete reduced[key]; reduced.omittedFields.push(key); }
  }
  return output();
}
