import type { AgentGoal, AgentPlan } from '../../packages/shared/types.ts';
import type { GoalCheckpoint, GoalReadCoverage } from '../../packages/shared/long-horizon.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import { goalDigest } from './long-horizon.ts';
import { planCompletionBinding, planDependencyProblems, planStepDefinitionHash, planStepInput } from './structured-plan.ts';

/** Same character budget as ordinary dependency reads. Offsets are UTF-16,
 * never inferred from EngineSnapshot's UTF-8 byte counts. */
const pageChars = 4000;
function coverageValid(c: GoalReadCoverage) {
  if (!Number.isSafeInteger(c.totalChars) || c.totalChars < 0 || c.totalChars > 16 * 1024 * 1024 ||
    !Array.isArray(c.ranges) || !Array.isArray(c.archiveRefs)) return false;
  let previousEnd = -1;
  for (const range of c.ranges) {
    if (!Array.isArray(range) || range.length !== 2) return false;
    const [start, end] = range;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || start >= end || end > c.totalChars || start <= previousEnd) return false;
    previousEnd = end;
  }
  return c.archiveRefs.every(ref => typeof ref === 'string');
}

/** Candidate only: no filesystem reads, claims, retries or completion grants.
 * The authenticated checkpoint ledger contains actual host read observations.
 * Plan text, renamed IDs and repeated identical receipts cannot mint a read. */
export function structuredReadFocus(o: {
  projectId: string; sessionId: string; runId: string;
  source: EngineSnapshot; goal?: AgentGoal; plan?: AgentPlan; checkpoint?: GoalCheckpoint;
}) {
  const absent = (reason: string) => ({ reasons: [reason], focus: undefined });
  const raw = o.plan?.steps.find(s => s.status === 'in_progress');
  if (raw?.action !== 'read') return absent('structured-read-step-missing');
  const g = o.goal, p = o.plan, c = o.checkpoint;
  if (!g || g.status !== 'active' || g.currentRunId !== o.runId || !g.contractHash ||
    g.projectId !== o.projectId || g.sessionId !== o.sessionId ||
    g.runtime?.sourceVersion !== o.source.sha256 || !g.runtime.environmentVersion ||
    p?.goalId !== g.id || p.contractHash !== g.contractHash ||
    p.projectId !== o.projectId || p.sessionId !== o.sessionId)
    return absent('current-plan-binding-missing');
  const parsed = planStepInput.safeParse(raw);
  if (!parsed.success) return absent('structured-read-step-invalid');
  const step = parsed.data, target = step.target!;
  const dependencies = planDependencyProblems(raw, p.steps, planCompletionBinding(g));
  if (dependencies.length) return { reasons: ['structured-read-dependency-incomplete',
    ...dependencies.map(d => `dependency:${d.dependencyId}:${d.reason}`)], focus: undefined };
  if (target.sourceVersion && target.sourceVersion !== o.source.sha256)
    return absent('structured-read-source-pin-mismatch');
  const file = o.source.files.find(f => f.path === target.path);
  if (!file) return absent('structured-read-target-file-missing');
  if (step.expectedEvidence!.some(e => e.kind === 'file' && e.ref === file.path &&
    e.sha256 && e.sha256 !== file.sha256)) return absent('structured-read-file-pin-mismatch');
  if (!c || c.id !== g.runtime.checkpointId || c.runtime.checkpointId !== c.id ||
    c.sequence !== g.checkpointCount || c.goalId !== g.id || c.contractHash !== g.contractHash ||
    c.projectId !== o.projectId || c.sessionId !== o.sessionId || c.runId !== o.runId ||
    c.runtime.sourceVersion !== o.source.sha256 || c.runtime.environmentVersion !== g.runtime.environmentVersion)
    return absent('structured-read-checkpoint-binding-mismatch');
  const { sha256, ...body } = c;
  if (goalDigest(body) !== sha256) return absent('structured-read-checkpoint-hash-mismatch');
  if (goalDigest(c.runtime) !== goalDigest(g.runtime))
    return absent('structured-read-checkpoint-runtime-mismatch');
  if (c.runtime.readCoverage && !Array.isArray(c.runtime.readCoverage))
    return absent('structured-read-coverage-invalid');
  const entries = c.runtime.readCoverage?.filter(r => r.path === file.path && r.fileSha256 === file.sha256) || [];
  if (entries.length > 1 || entries.some(r => !coverageValid(r)))
    return absent('structured-read-coverage-invalid');
  const coverage = entries[0];
  let offset = 0, limit = pageChars;
  if (coverage) {
    for (const [start, end] of coverage.ranges) {
      if (start > offset) { limit = Math.min(pageChars, start - offset); break; }
      offset = end;
    }
    if (offset >= coverage.totalChars) return absent('structured-read-covered-awaits-calibration');
    limit = Math.min(limit, coverage.totalChars - offset);
  }
  const read = { path: file.path, offset, limit };
  const structuredRead = {
    goalId: g.id, contractHash: g.contractHash, environmentVersion: g.runtime.environmentVersion,
    stepId: step.id, definitionHash: planStepDefinitionHash(step),
    checkpointId: c.id, checkpointSha256: c.sha256,
    fileSha256: file.sha256, coverageSha256: goalDigest(coverage
      ? { totalChars: coverage.totalChars, ranges: coverage.ranges } : null),
  };
  const key = goalDigest([g.id, g.contractHash, o.source.sha256, g.runtime.environmentVersion,
    'structured-read-v1', file.path, file.sha256, offset, limit]);
  const focus: GoalExecutionFocus = {
    key, sourceVersion: o.source.sha256, planRevision: p.revision, structuredRead, read,
    tools: ['read_file'], editable: [], contextPages: [],
    text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion: o.source.sha256,
      planRevision: p.revision, action: 'read', target, expectedEvidence: step.expectedEvidence,
      structuredRead, next: { tool: 'read_file', parameters: {} }, range: read,
      instruction: '调用read_file时传空对象，路径和读取范围已由宿主绑定。只读取当前文件第一个缺失区间；按原页和nextOffset继续读取，已覆盖后再申请阶段校准。读取不等于修复或阶段完成，不能改变目标、缩小文件证据或提交全局完成。',
      executesTool: false, grantsAcceptance: false, progressGranted: false,
    }).replaceAll('<', '\\u003c'),
  };
  return { reasons: [] as string[], focus };
}

/** Compare the selected immutable binding after the observer and a fresh
 * source fingerprint. A later identical checkpoint is still a changed binding. */
export function structuredReadCurrent(focus: GoalExecutionFocus, o: Parameters<typeof structuredReadFocus>[0]) {
  const current = structuredReadFocus(o);
  const reasons = [...current.reasons];
  if (current.focus) {
    if (current.focus.key !== focus.key) reasons.push('structured-read-range-or-source-changed');
    if (current.focus.planRevision !== focus.planRevision) reasons.push('structured-read-plan-revision-changed');
    if (goalDigest(current.focus.structuredRead) !== goalDigest(focus.structuredRead))
      reasons.push('structured-read-binding-changed');
  }
  return { allowed: !reasons.length && !!current.focus, reasons };
}
