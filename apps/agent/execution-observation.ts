import { createHash } from 'node:crypto';
import type { EngineJob, PlaytestJob } from '../../packages/shared/types.ts';
import type { GoalExecutionObservation } from '../../packages/shared/long-horizon.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const volatile =
  /^(?:id|requestIds?|jobId|runId|captureId|observationId|observedAt|startedAt|endedAt|capturedAt|timestamp|time|elapsed|elapsedMs|elapsedSeconds|duration|durationMs|frames?|frameCount|fps|ticks?|steps?|viewport|width|height|seconds|secondsElapsed|battleTime|playTime)$/i;
/** Incidental clocks, animation frames and receipt IDs cannot turn the same experiment into progress. */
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

/** Enemy health gives a concrete diagnosis for a blocked battle wave. The
 * rest of the game-declared state is untrusted and can change every frame. */
function blockedWaveHealth(job: PlaytestJob) {
  const state = job.lastObservedState;
  if (state?.phase !== 'battle' || !Array.isArray(state.enemies) ||
    !job.assertions.some(a => a.field === 'wave' && a.passed === false)) return;
  const health = state.enemies.slice(0, 64).flatMap(enemy =>
    typeof enemy?.hp === 'number' && Number.isFinite(enemy.hp) ? [enemy.hp] : []);
  return health.length ? health.sort((a, b) => a - b) : undefined;
}

/** Record only a confirmed physical input. A configured rule may never execute. */
export function recordPlaytestInput(job: PlaytestJob, command: {
  operation: string; actionId: string; key?: string;
}) {
  const profile = job.inputProfile ??= { actions: [] };
  const action = digest([command.operation, command.actionId, command.key]);
  if (profile.actions.length < 64 && !profile.actions.includes(action)) profile.actions.push(action);
}

/** Call only after project, session and actual source version have been checked by the host. */
export function playtestExecution(job: PlaytestJob): GoalExecutionObservation {
  const engine = job.engineJobId ? 'godot' : 'browser';
  const entry = job.inputProfile?.entry?.split('/').filter(part => part && part !== '.').join('/');
  // Passing values, counters, stop settings and arbitrary page state stay on
  // the original receipt. Only an actual additional check extends coverage.
  if (job.status === 'passed') {
    const method = digest({ engine, entry, actions: job.inputProfile?.actions ?? [] });
    const coverage = [...new Set(job.assertions.map(({ field, op, value, timing, passed }) =>
      digest([method, field, op, value, timing ?? 'final', passed === true]),
    ))].sort();
    return {
      kind: 'playtest', ref: job.id, sourceVersion: job.sourceSha256, outcome: 'passed',
      signature: digest({ method, status: job.status, coverage }),
      ...(coverage.length ? { coverage } : {}),
    };
  }
  // Changed failed observations can diagnose an actual defect before a pass.
  const assertions = job.assertions.filter(a => a.passed === false).map(
    ({ field, op, value, timing, passed, observed, observedMissing }) => digest({
      field, op, value,
      ...(timing === 'ever' ? { timing } : {}),
      passed, observed: stable(observed), observedMissing,
    }),
  );
  const findings = (job.runtimeDiagnostics?.findings ?? []).map(
    ({ code, severity, provenance, node }) => digest([code, severity, provenance, node]),
  );
  return {
    kind: 'playtest',
    ref: job.id,
    sourceVersion: job.sourceSha256,
    outcome: job.status === 'interrupted' ? 'interrupted' : 'failed',
    signature: digest({
      engine, entry,
      status: job.status,
      error: reason(job.error),
      assertions: [...new Set(assertions)].sort(),
      stopSatisfied: job.stopEvidence?.satisfied,
      completionReason: job.completionReason,
      blockedWaveHealth: blockedWaveHealth(job),
      findings: [...new Set(findings)].sort(),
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
