import { createHash } from 'node:crypto';
import {
  TOOL_CONTEXT_INDEX,
  TOOL_CONTEXT_JSON as col,
  type Store,
} from '../../packages/shared/store.ts';
import type { AgentPlan, PlanExecution, Run, ToolDetail } from '../../packages/shared/types.ts';
import { planStepDefinitionHash, validPlanCompletion } from './structured-plan.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const nonWork = new Set([
  'load_capabilities',
  'discover_capabilities', 'search_capabilities',
  'request_capability',
  'read_tool_result',
]);
const empty = (id: string) => ({
  id,
  succeeded: 0,
  failed: 0,
  interactions: 0,
  checks: 0,
  verified: false,
});

/** Read the original host response. A shortened summary or model argument cannot bind a run. */
function snapshot(store: Store, owner: string, plan: AgentPlan, id: string, runId: string) {
  const detail = store.get<ToolDetail>('tool-detail', id, owner);
  if (
    !detail ||
    detail.name !== 'update_plan' ||
    detail.state !== 'completed' ||
    detail.isError ||
    detail.ownerId !== owner ||
    detail.projectId !== plan.projectId ||
    detail.sessionId !== plan.sessionId ||
    detail.runId !== runId ||
    detail.id !== id ||
    id !== sha([plan.projectId, runId, detail.toolCallId].join('\0'))
  )
    return;
  const payload = store.get<{ text: string }>('tool-payload', id, owner);
  if (!payload || typeof payload.text !== 'string' || sha(payload.text) !== detail.sha256) return;
  try {
    const data = JSON.parse(payload.text);
    if (data.isError || data.result?.details?.failed) return;
    const saved = JSON.parse(data.result.content[0].text) as AgentPlan;
    if (
      saved.sessionId === plan.sessionId &&
      saved.projectId === plan.projectId &&
      saved.id === plan.id &&
      !saved.goalId &&
      Array.isArray(saved.steps) &&
      saved.steps.every((s) => typeof s?.id === 'string') &&
      Number.isSafeInteger(saved.revision) &&
      saved.revision <= plan.revision
    )
      return saved;
  } catch {
    /* unreadable history cannot attest execution */
  }
}

function legacyRun(store: Store, owner: string, plan: AgentPlan) {
  // Pre-binding clients already archived the entire saved plan. Require exact
  // equality, never guess from the latest run or the session's current mode.
  const rows = store.db
    .prepare(
      `SELECT id, ${col.runId} AS runId FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
    WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1 AND ${col.projectId}=?
    AND ${col.sessionId}=? AND ${col.name}='update_plan' AND ${col.state}='completed'
    ORDER BY rowid DESC LIMIT 8`,
    )
    .all(owner, plan.projectId, plan.sessionId);
  for (const row of rows) {
    const saved = snapshot(store, owner, plan, String(row.id), String(row.runId));
    if (saved && JSON.stringify(saved) === JSON.stringify(plan)) return String(row.runId);
  }
}

/** Project run activity independently of acceptance. No model text, arguments,
 * screenshots, or paths from the project enter this view. */
export function planExecution(
  store: Store,
  owner: string,
  plan?: AgentPlan,
): PlanExecution | undefined {
  if (!plan || plan.goalId) return;
  const runId = plan.originRunId ?? legacyRun(store, owner, plan);
  if (!runId) return;
  const run = store.get<Run>('run', runId, owner);
  if (
    !run ||
    run.id !== runId ||
    run.sessionId !== plan.sessionId ||
    run.projectId !== plan.projectId ||
    run.goalId ||
    (run.workMode !== 'act' && run.workMode !== 'plan')
  )
    return;
  const steps = plan.steps.map((s) => ({
    ...empty(s.id),
    verified: s.status === 'completed' && !!s.completion && validPlanCompletion(s),
  }));
  const execution = {
    runId,
    mode: run.workMode,
    status: run.status,
    steps,
  } satisfies PlanExecution;
  if (run.workMode !== 'act') return execution;

  // rowid is allocated on tool start. A slow parallel read belongs to the
  // phase in which it was launched, even when the next phase has begun.
  let active = plan.approvedAt ? plan.steps.find((s) => s.status === 'in_progress') : undefined;
  const rows = store.db
    .prepare(
      `SELECT id,${col.name} AS name,${col.state} AS state,
    ${col.isError} AS failed, CASE WHEN ${col.name}='verify_project' AND json_valid(${col.summary})
    THEN json_extract(${col.summary},'$.status') END AS checked
    FROM records INDEXED BY ${TOOL_CONTEXT_INDEX} WHERE kind='tool-detail' AND owner=?
    AND json_valid(data)=1 AND ${col.projectId}=? AND ${col.sessionId}=? AND ${col.runId}=?
    ORDER BY rowid`,
    )
    .iterate(owner, plan.projectId, plan.sessionId, runId);
  for (const row of rows) {
    if (row.name === 'update_plan') {
      if (row.state === 'completed' && !row.failed)
        active = snapshot(store, owner, plan, String(row.id), runId)?.steps.find(
          (s) => s.status === 'in_progress',
        );
      continue;
    }
    if (!active || nonWork.has(String(row.name))) continue;
    const idx = plan.steps.findIndex((s) => s.id === active!.id);
    const current = plan.steps[idx];
    if (
      !current ||
      (current.status === 'pending' && !current.action) ||
      ((current.action || active.action || current.editTarget || active.editTarget) &&
        planStepDefinitionHash(current) !== planStepDefinitionHash(active))
    )
      continue;
    const phase = steps[idx];
    if (row.failed || row.state === 'failed' || row.state === 'unknown') phase.failed++;
    else if (row.state === 'completed') {
      phase.succeeded++;
      if (row.checked === 'passed') phase.checks++;
      if (row.name === 'browser_action') phase.interactions++;
    }
  }
  return execution;
}
