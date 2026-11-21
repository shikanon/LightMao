import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, PlaytestJob, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import type { PlaytestService } from './playtests.ts';
import type { PlaytestExecutionContext } from './playtest-execution-boundary.ts';
import type { GamePlaytestHostContext } from './game-playtest-execution-context.ts';
import { readGameFunctionalSliceContract } from './game-functional-slice-contract.ts';
import { goalDigest } from './long-horizon.ts';
import { planCompletionBinding, planDependencyProblems, planStepDefinitionHash, planStepInput } from './structured-plan.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
type StoreReader = Pick<Store, 'get' | 'list'>;
// Only this module's authenticated host read can cross the generic recovery
// read projection. Serialized focus data and tool arguments cannot mint it.
const readAuthorities = new WeakMap<object, {
  ownerId: string; projectId: string; sessionId: string; runId: string; digest: string;
}>();
const authorityDigest = (focus: GoalExecutionFocus) => goalDigest({
  key: focus.key, sourceVersion: focus.sourceVersion, planRevision: focus.planRevision,
  functionalSliceRead: focus.functionalSliceRead,
});
export function functionalSliceReadAuthorityCurrent(focus: object | undefined, ownerId: string,
  goal: AgentGoal | undefined, plan: AgentPlan | undefined,
  operation?: { name: string; args?: unknown; argsSha256?: string }) {
  const authority = focus && readAuthorities.get(focus), f = focus as GoalExecutionFocus | undefined;
  const binding = f?.functionalSliceRead;
  if (!authority || !f || !binding || authority.ownerId !== ownerId ||
    authority.digest !== authorityDigest(f) || !goal || goal.status !== 'active' ||
    goal.projectId !== authority.projectId || goal.sessionId !== authority.sessionId ||
    goal.currentRunId !== authority.runId || goal.id !== binding.goalId ||
    goal.contractHash !== binding.contractHash || goal.runtime?.sourceVersion !== f.sourceVersion ||
    goal.runtime.environmentVersion !== binding.environmentVersion ||
    ['rebase', 'blocked', 'budget_limited'].includes(goal.runtime.action) ||
    plan?.goalId !== goal.id || plan.projectId !== goal.projectId || plan.sessionId !== goal.sessionId ||
    plan.contractHash !== goal.contractHash || plan.revision !== f.planRevision) return false;
  const step = plan.steps.find(s => s.status === 'in_progress');
  if (step?.id !== binding.stepId || step.action !== 'playtest' ||
    planStepDefinitionHash(step) !== binding.definitionHash ||
    planDependencyProblems(step, plan.steps, planCompletionBinding(goal)).length) return false;
  return !operation || operation.name === 'read_playtest_log' && operation.args !== undefined &&
    goalDigest(operation.args) === goalDigest(binding.args) &&
    (!operation.argsSha256 || operation.argsSha256 === goalDigest(binding.args));
}
export type FunctionalSliceReadArgs = {
  jobId: string; view: 'functional-slice';
  sliceSelection: { sliceId: string; checkId: string }; offset: number; snapshot?: string;
};

/** Host read history only. This does not attest SDK delivery, game rules,
 * event identity or acceptance. Failed/corrupt newest reads cannot borrow a
 * preceding success at the same offset. */
function originalCursor(store: StoreReader, owner: string, job: PlaytestJob,
  context: GamePlaytestHostContext, sliceId: string, checkId: string, runIds: ReadonlySet<string>,
  executing?: { runId: string; toolCallId: string }) {
  const pages = new Map<number, any>();
  for (const detail of store.list<ToolDetail>('tool-detail', owner)) {
    if (detail.name !== 'read_playtest_log' || detail.projectId !== job.projectId ||
      detail.sessionId !== job.sessionId || !runIds.has(detail.runId)) continue;
    // Pi archives the prospective call before beforeToolCall. Only that exact
    // current awaiting-result placeholder is excluded during its own recheck;
    // other running/unknown/failed originals retain their refusal semantics.
    if (executing && detail.runId === executing.runId && detail.toolCallId === executing.toolCallId &&
      detail.state === 'running') continue;
    const payload = store.get<{ id: string; text: string }>('tool-payload', detail.id, owner);
    if (!payload) continue;
    let raw: any;
    try { raw = JSON.parse(payload.text); } catch { continue; }
    const args = raw.arguments;
    if (args?.jobId !== job.id || args.view !== 'functional-slice' ||
      args.sliceSelection?.sliceId !== sliceId || args.sliceSelection?.checkId !== checkId) continue;
    const offset = args.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) return { reason: 'slice-read-original-offset-invalid' };
    pages.set(offset, undefined);
    const run = store.get<Run>('run', detail.runId, owner);
    if (run?.goalId !== context.lineage.current.goalId || run.projectId !== job.projectId ||
      run.sessionId !== job.sessionId || detail.ownerId !== owner || detail.isError ||
      detail.state !== 'completed' || raw.isError !== false ||
      payload.id !== detail.id || payload.text.length !== detail.payloadChars ||
      sha(payload.text) !== detail.sha256 ||
      detail.id !== sha(`${job.projectId}\0${detail.runId}\0${detail.toolCallId}`)) continue;
    try {
      const text = raw.result.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
      const page = JSON.parse(text);
      if (page.protocol !== 'game-functional-slice-check-page-v1' || page.playtestId !== job.id ||
        page.projectId !== job.projectId || page.sessionId !== job.sessionId || page.runId !== job.runId ||
        page.sourceSha256 !== job.sourceSha256 || page.selection?.sliceId !== sliceId ||
        page.selection?.checkId !== checkId || page.status !== 'unknown' ||
        page.wholeGameVerified !== false || page.grantsAcceptance !== false || page.grantsPermissions !== false ||
        !['available', 'partial'].includes(page.evidenceStatus) ||
        page.offset !== offset || typeof page.text !== 'string' || !page.text.length || page.text.length > 3000 ||
        !Number.isSafeInteger(page.totalChars) || page.totalChars < offset + page.text.length ||
        !/^[a-f0-9]{64}$/u.test(page.snapshot) ||
        (offset > 0 && args.snapshot !== page.snapshot) ||
        (offset === 0 && args.snapshot !== undefined && args.snapshot !== page.snapshot) ||
        page.complete !== (offset + page.text.length === page.totalChars) ||
        page.nextOffset !== (page.complete ? null : offset + page.text.length)) continue;
      pages.set(offset, { page, ref: detail.id });
    } catch { /* Original failed or malformed reads stay unknown. */ }
  }
  let offset = 0, snapshot: string | undefined, total: number | undefined, text = '';
  const refs: string[] = [];
  while (pages.has(offset)) {
    const read = pages.get(offset);
    if (!read) return { reason: 'slice-read-original-page-unverified' };
    const page = read.page;
    if ((snapshot && snapshot !== page.snapshot) || (total !== undefined && total !== page.totalChars))
      return { reason: 'slice-read-original-pages-conflict' };
    snapshot = page.snapshot; total = page.totalChars;
    refs.push(read.ref); text += page.text; offset += page.text.length;
    if (page.complete) {
      if (sha(text) !== snapshot) return { reason: 'slice-read-original-complete-hash-mismatch' };
      try {
        const check = JSON.parse(text);
        const binding = context.slices.find(s => s.record.id === check.originalContract?.ref &&
          s.record.sha256 === check.originalContract?.sha256);
        const slice = binding?.record.definitions.slices.find(s => s.declaration.id === sliceId);
        if (!slice || check.check?.id !== checkId || check.declarationSha256 !== slice.sha256 ||
          goalDigest(check.declaration) !== goalDigest(slice.declaration) ||
          goalDigest(check.check) !== goalDigest(slice.declaration.checks.find(c => c.id === checkId)) ||
          check.originalExecution?.start?.ref !== job.executionBoundary?.start?.ref ||
          check.originalExecution?.finish?.ref !== job.executionBoundary?.finish?.ref ||
          check.wholeGameVerified !== false || check.grantsAcceptance !== false)
          return { reason: 'slice-read-original-check-binding-mismatch' };
      } catch { return { reason: 'slice-read-original-check-json-invalid' }; }
      return { complete: true, refs };
    }
  }
  return { complete: false, offset, snapshot, refs };
}

/** Read-only scheduling from the latest actual playtest, never a synthesized
 * core-loop verdict. Every dispatch still runs the original check reader. */
export async function functionalSliceReadFocus(o: {
  store: StoreReader; ownerId: string; projectId: string; sessionId: string; runId: string;
  source: EngineSnapshot; goal?: AgentGoal; plan?: AgentPlan; runIds: ReadonlySet<string>;
  jobs: readonly PlaytestJob[]; readers: Pick<PlaytestService, 'executionRecords'>;
  context?: PlaytestExecutionContext;
  executingToolCallId?: string;
}) {
  const absent = (reason: string) => ({ reasons: [reason], focus: undefined });
  const g = o.goal, p = o.plan, raw = p?.steps.find(s => s.status === 'in_progress');
  if (raw?.action !== 'playtest') return absent('slice-read-playtest-step-missing');
  if (!g || g.status !== 'active' || g.currentRunId !== o.runId ||
    !g.contractHash || g.projectId !== o.projectId || g.sessionId !== o.sessionId ||
    g.runtime?.sourceVersion !== o.source.sha256 || !g.runtime.environmentVersion ||
    p?.goalId !== g.id || p.contractHash !== g.contractHash ||
    p.projectId !== o.projectId || p.sessionId !== o.sessionId)
    return absent('slice-read-current-plan-binding-missing');
  const parsed = planStepInput.safeParse(raw);
  if (!parsed.success) return absent('slice-read-plan-step-invalid');
  const step = parsed.data;
  const dependencies = planDependencyProblems(raw, p.steps, planCompletionBinding(g));
  if (dependencies.length) return { reasons: ['slice-read-dependency-incomplete',
    ...dependencies.map(d => `dependency:${d.dependencyId}:${d.reason}`)], focus: undefined };
  if (step.target?.sourceVersion && step.target.sourceVersion !== o.source.sha256)
    return absent('slice-read-plan-source-mismatch');
  // Caller supplies latest-first unfiltered host jobs. Do not filter failures
  // away before selection and accidentally revive an older passed version.
  const job = o.jobs[0], run = job?.runId && o.store.get<Run>('run', job.runId, o.ownerId);
  if (!job || !run || !o.runIds.has(run.id) || run.goalId !== g.id ||
    run.projectId !== o.projectId || run.sessionId !== o.sessionId ||
    job.projectId !== o.projectId || job.sessionId !== o.sessionId || job.sourceSha256 !== o.source.sha256 ||
    job.status !== 'passed' || !job.endedAt || !(job.inputActions > 0) ||
    step.target?.engine !== (job.engineJobId ? 'godot' : 'browser') ||
    !step.expectedEvidence?.some(e => e.kind === 'playtest' && (!e.ref || e.ref === job.id)))
    return absent('slice-read-latest-input-playtest-unavailable');
  if (!o.context) return absent('slice-read-host-context-unavailable');
  try {
    const original = await o.readers.executionRecords(o.ownerId, job.id);
    if (original.status !== 'stable' || !original.start || !original.finish ||
      goalDigest(original.start.capture.source) !== goalDigest(o.source))
      return absent('slice-read-original-boundary-unverified');
    const context = await (o.context.forOriginalExecution?.(job) ?? o.context).read(o.source) as GamePlaytestHostContext;
    if (context?.protocol !== 'game-playtest-host-context-v1' ||
      context.execution.ownerId !== o.ownerId || context.execution.projectId !== o.projectId ||
      context.execution.sessionId !== o.sessionId || context.execution.runId !== job.runId ||
      context.environmentSha256 !== g.runtime.environmentVersion ||
      context.lineage.current.sha256 !== g.contractHash ||
      goalDigest(context) !== goalDigest(original.start.capture.context))
      return absent('slice-read-current-execution-context-mismatch');
    const contextSha256 = goalDigest(context), completedCheckRefs: string[] = [];
    for (const binding of context.slices) {
      const saved = binding.record;
      const record = readGameFunctionalSliceContract(o.store, o.ownerId,
        { ref: saved.id, sha256: saved.sha256 }, context.contractText, saved);
      if (goalDigest(record) !== goalDigest(saved)) return absent('slice-read-original-contract-mismatch');
      for (const slice of record.definitions.slices) for (const check of slice.declaration.checks) {
        const cursor = originalCursor(o.store, o.ownerId, job, context, slice.declaration.id, check.id, o.runIds,
          o.executingToolCallId ? { runId: o.runId, toolCallId: o.executingToolCallId } : undefined);
        if (cursor.reason) return absent(cursor.reason);
        if (cursor.complete) { completedCheckRefs.push(...cursor.refs!); continue; }
        const args: FunctionalSliceReadArgs = { jobId: job.id, view: 'functional-slice',
          sliceSelection: { sliceId: slice.declaration.id, checkId: check.id }, offset: cursor.offset!,
          ...(cursor.snapshot ? { snapshot: cursor.snapshot } : {}) };
        const functionalSliceRead = {
          goalId: g.id, contractHash: g.contractHash, environmentVersion: g.runtime.environmentVersion,
          stepId: step.id, definitionHash: planStepDefinitionHash(step), contextSha256,
          jobSha256: goalDigest(job), args,
        };
        const key = goalDigest([g.id, g.contractHash, o.source.sha256, g.runtime.environmentVersion,
          'functional-slice-read-v1', job.id, contextSha256, args]);
        const focus: GoalExecutionFocus = {
          key, sourceVersion: o.source.sha256, planRevision: p.revision,
          planStepId: step.id, planStepDefinitionHash: planStepDefinitionHash(step), functionalSliceRead,
          tools: ['read_playtest_log'], editable: [], contextPages: [],
          text: JSON.stringify({
            protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion: o.source.sha256,
            planRevision: p.revision, action: 'playtest', functionalSliceRead,
            originalReadPageRefs: [...completedCheckRefs, ...cursor.refs!],
            next: { tool: 'read_playtest_log', parameters: args },
            instruction: '按next.parameters调用read_playtest_log，宿主绑定原试玩、切片检查及首个未读页。按原始输入、状态、像素和PCM核对声明；缺失、失败、unknown和未覆盖规则保留。读页只推进证据检查，不完成计划、不抵消验证欠账，不证明游戏规则、事件身份、画面语义、音画同步或整款游戏验收。读完后仍须独立核验声明与完整原目标。',
            executesTool: false, grantsAcceptance: false, progressGranted: false,
          }).replaceAll('<', '\\u003c'),
        };
        readAuthorities.set(focus, {
          ownerId: o.ownerId, projectId: o.projectId, sessionId: o.sessionId, runId: o.runId,
          digest: authorityDigest(focus),
        });
        return { reasons: [] as string[], focus };
      }
    }
    return absent(context.slices.length ? 'slice-read-original-pages-inspected-semantic-validation-required'
      : 'slice-read-original-declarations-unavailable');
  } catch { return absent('slice-read-original-or-current-context-unverified'); }
}
