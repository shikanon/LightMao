import { createHash } from 'node:crypto';
import type { EngineJob, PlaytestJob } from '../../packages/shared/types.ts';
import type { GoalExecutionObservation } from '../../packages/shared/long-horizon.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const volatile =
  /^(?:id|requestIds?|jobId|runId|captureId|observationId|observedAt|startedAt|endedAt|capturedAt|timestamp|time|elapsed|elapsedMs|elapsedSeconds|duration|durationMs|frames?|frameCount|fps|ticks?|steps?|viewport|width|height|seconds|secondsElapsed|battleTime|playTime)$/i;
/** Incidental clocks, animation frames and receipt IDs cannot turn the same failed experiment into progress. */
function stable(value: unknown, depth = 0): unknown {
  if (depth > 8) return '<deep>';
  if (Array.isArray(value)) return value.slice(0, 64).map((v) => stable(v, depth + 1));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !volatile.test(k))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, 96)
        .map(([k, v]) => [k, stable(v, depth + 1)]),
    );
  return typeof value === 'string' ? value.slice(0, 500) : value;
}
const reason = (value?: string) =>
  value
    ?.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<id>')
    .replace(/\b[0-9a-f]{32,}\b/gi, '<hash>')
    .replace(/\s+/g, ' ')
    .slice(0, 500);

/** Call only after project, session and actual source version have been checked by the host. */
export function playtestExecution(job: PlaytestJob): GoalExecutionObservation {
  return {
    kind: 'playtest',
    ref: job.id,
    sourceVersion: job.sourceSha256,
    outcome:
      job.status === 'passed' ? 'passed' : job.status === 'interrupted' ? 'interrupted' : 'failed',
    signature: digest({
      status: job.status,
      error: reason(job.error),
      assertions: job.assertions.map(
        ({ field, op, value, timing, passed, observed, observedMissing }) => ({
          field,
          op,
          value,
          ...(timing === 'ever' ? { timing } : {}),
          passed,
          observed: stable(observed),
          observedMissing,
        }),
      ),
      ...(job.stopWhen
        ? {
            stopWhen: job.stopWhen,
            stopSatisfied: job.stopEvidence?.satisfied,
            completionReason: job.completionReason,
          }
        : {}),
      state: stable(job.lastObservedState),
      findings: stable(job.runtimeDiagnostics?.findings),
    }),
  };
}
export function engineExecution(job: EngineJob): GoalExecutionObservation | undefined {
  // A compiler result is useful diagnostics but provides no gameplay execution.
  if (job.action === 'check_script' || job.action === 'probe_signal' || job.action === 'probe_state') return;
  return {
    kind: 'engine-job',
    ref: job.id,
    sourceVersion: job.snapshot!.sha256,
    outcome:
      job.status === 'completed' && job.verification !== 'tests_failed'
        ? 'passed'
        : ['interrupted', 'cancelled'].includes(job.status)
          ? 'interrupted'
          : 'failed',
    signature: digest({
      action: job.action,
      script: job.script,
      status: job.status,
      verification: job.verification,
      error: reason(job.error),
      diagnostics: job.diagnostics.map(reason),
      phases: job.phases.map(({ name, code, signal, errorCount, warningCount }) => ({
        name,
        code,
        signal,
        errorCount,
        warningCount,
      })),
    }),
  };
}
