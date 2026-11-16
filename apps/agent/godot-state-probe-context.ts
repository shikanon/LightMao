import { godotStateProbeReportSchema } from '../../packages/shared/godot-state-probe.ts';

/** Preserve complete assertion rows and actual source identities. A shortened
 * view never replaces the original archive or promotes its diagnostic scope. */
export function godotStateProbeContext(name: string, value: unknown, limit: number) {
  if (name !== 'run_godot' || !value || typeof value !== 'object' || Array.isArray(value)) return;
  const job = value as Record<string, any>, parsed = godotStateProbeReportSchema.safeParse(job.stateProbeReport);
  if (!parsed.success || job.action !== 'probe_state' || job.source !== 'godot-engine' ||
    typeof job.id !== 'string' || job.id !== job.logRef || job.snapshot?.sha256 !== parsed.data.sourceSha256) return;
  const report = parsed.data;
  if (report.assertions.some(a => a.observedMissing === Object.hasOwn(a, 'observed') ||
    'equalsResult' in a && a.expectedMissing === Object.hasOwn(a, 'expected')) ||
    report.status === 'passed' && (!report.assertions.length || report.assertions.some(a => !a.passed)) ||
    report.status === 'mismatch' && !report.assertions.some(a => !a.passed)) return;
  if (Buffer.byteLength(JSON.stringify(job)) <= limit) return JSON.stringify(job);
  const { assertions, steps, before, ...identity } = report;
  const reduced = { ...identity, assertions: [] as typeof assertions, omittedAssertions: assertions.length,
    steps: [] as typeof steps, omittedSteps: steps.length, omittedFields: ['before'] };
  const result = { source: job.source, id: job.id, logRef: job.logRef, action: job.action,
    status: job.status, code: job.code, verification: job.verification, stateProbeReport: reduced,
    interpretation: 'path读取每步after列表，equalsResult读取每步result列表；省略项按原归档回读。接口诊断。' };
  const output = () => JSON.stringify(result);
  if (Buffer.byteLength(output()) > limit) return;
  for (const a of [...assertions].sort((a, b) => Number(a.passed) - Number(b.passed) ||
    Buffer.byteLength(JSON.stringify(a)) - Buffer.byteLength(JSON.stringify(b)))) {
    reduced.assertions.push(a); reduced.omittedAssertions--;
    if (Buffer.byteLength(output()) > limit) { reduced.assertions.pop(); reduced.omittedAssertions++; }
  }
  for (const s of steps) {
    reduced.steps.push(s); reduced.omittedSteps--;
    if (Buffer.byteLength(output()) > limit) { reduced.steps.pop(); reduced.omittedSteps++; }
  }
  const withBefore = { ...result, stateProbeReport: { ...reduced, before, omittedFields: [] } };
  return Buffer.byteLength(JSON.stringify(withBefore)) <= limit ? JSON.stringify(withBefore) : output();
}
