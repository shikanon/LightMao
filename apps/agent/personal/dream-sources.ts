import type { AgentGoal, ChatMessage, Project, Run } from '../../../packages/shared/types.ts';
import { isProjectAvailable } from '../../../packages/shared/project-state.ts';
import { hash, type Account, type Work, type RecordMessage } from './account.ts';
import { personalContextText } from './display.ts';
import { userSources } from './plan.ts';

/** Wake on completed work revisions, never on a message edit, failed attempt or
 * the many execution rounds of a delegated Goal. Project turns require both
 * ends of an actual, direct user round. No transcript or Trace is fetched. */
export function personalDreamInputs(a: Account): { id: string; stamp: string }[] {
  const excluded = JSON.stringify(a.preferences().excludedProjects);
  return a.store.db
    .prepare(
      `
    WITH projects AS (
      SELECT id FROM records WHERE owner=? AND kind='project'
        AND coalesce(json_extract(data,'$.status'),'active')!='archived'
        AND coalesce(json_extract(data,'$.access'),'write')!='revoked'
        AND id NOT IN (SELECT value FROM json_each(?))
    )
    SELECT 'work:'||id||':'||json_extract(data,'$.revision') AS id,
      json_extract(data,'$.updatedAt') AS stamp
      FROM records WHERE owner=? AND kind='personal-work'
        AND json_extract(data,'$.state')='completed'
        AND json_extract(data,'$.projectId') IN projects
        AND json_extract(data,'$.loop.assessment') IS NOT NULL
    UNION ALL
    SELECT DISTINCT CASE WHEN g.id IS NULL THEN 'run:'||r.id
      ELSE 'goal:'||g.id||':'||json_extract(g.data,'$.contractHash') END AS id,
      coalesce(json_extract(g.data,'$.completion.at'),json_extract(r.data,'$.endedAt')) AS stamp
      FROM records s, json_each(s.data,'$.messages') u
      JOIN records r ON r.owner=s.owner AND r.kind='run' AND r.id=json_extract(u.value,'$.runId')
      LEFT JOIN records g ON g.owner=s.owner AND g.kind='agent-goal' AND g.id=json_extract(r.data,'$.goalId')
      WHERE s.owner=? AND s.kind='session' AND json_extract(s.data,'$.projectId') IN projects
        AND json_extract(s.data,'$.archivedAt') IS NULL AND json_extract(s.data,'$.parentId') IS NULL
        AND json_extract(s.data,'$.forkPoint') IS NULL
        AND json_extract(s.data,'$.activeRunId') IS NULL
        AND json_extract(u.value,'$.role')='user' AND json_extract(u.value,'$.origin') IS NULL
        AND NOT coalesce(json_extract(u.value,'$.sample'),0) AND json_extract(u.value,'$.steering') IS NULL
        AND json_extract(r.data,'$.sessionId')=s.id
        AND json_extract(r.data,'$.projectId')=json_extract(s.data,'$.projectId')
        AND json_extract(r.data,'$.status')='completed' AND json_extract(r.data,'$.endedAt') IS NOT NULL
        AND json_extract(r.data,'$.taskId') IS NULL
        AND ((json_extract(r.data,'$.goalId') IS NULL AND json_extract(r.data,'$.delivery') IS NULL
            AND json_extract(r.data,'$.stopReason') IS NULL)
          OR (json_extract(g.data,'$.status')='completed' AND json_extract(g.data,'$.sessionId')=s.id
            AND json_extract(g.data,'$.completion.contractHash')=json_extract(g.data,'$.contractHash')
            AND NOT EXISTS (SELECT 1 FROM records x WHERE x.kind='personal-goal-link' AND x.owner=s.owner AND x.id=g.id)))
    ORDER BY stamp,id
  `,
    )
    .all(a.owner, excluded, a.key, a.owner) as { id: string; stamp: string }[];
}

type Assessment = {
  id: string;
  workId: string;
  revision: number;
  goalId: string;
  projectGoalId?: string;
  runId: string;
  taskId: string;
  decision: { verdict: string; reason: string; refs?: string[] };
  round: number;
  autoRepair: boolean;
};

const clip = (s: string, size: number) => personalContextText(s).slice(0, size);

// Keep each excerpt separate. Joining disjoint ranges could manufacture a
// sentence (including a negation) that the user never wrote. Offsets refer to
// the sanitized turn. Markers prioritize sampling only, never eligibility.
const amendment =
  /更正|改为|撤回|取消|作废|不再|仅限|除非|仅此|今后|从现在|偏好|默认|一直|以后|长期|\b(?:instead|except|prefer|always|stop using|no longer|from now|going forward|by default)\b/giu;
function userExcerpts(turns: string[]) {
  const user: string[] = [];
  const excerpts: { turn: number; from: number; to: number; length: number }[] = [];
  const recent = turns.slice(-3);
  for (const [turn, raw] of recent.entries()) {
    const text = personalContextText(raw);
    const append = (from: number, to: number) => {
      if (from && /[\uDC00-\uDFFF]/u.test(text[from])) from++;
      if (to && /[\uD800-\uDBFF]/u.test(text[to - 1])) to--;
      user.push(text.slice(from, to));
      excerpts.push({ turn, from, to, length: text.length });
    };
    if (text.length <= 480) {
      append(0, text.length);
      continue;
    }
    let focus: number | undefined;
    for (const { index } of text.matchAll(amendment)) {
      if (index >= 120 && index < text.length - 160) focus = index;
    }
    if (focus === undefined) {
      append(0, 200);
      append(text.length - 280, text.length);
    } else {
      const start = Math.max(120, Math.min(focus - 60, text.length - 360));
      append(0, 120);
      append(start, start + 200);
      append(text.length - 160, text.length);
    }
  }
  return {
    user,
    ...(excerpts.length > recent.length && { userExcerpts: excerpts }),
  };
}

export function personalDreamSource(a: Account, id: string) {
  const work = id.match(/^work:([^:]+):(\d+)$/);
  const directGoal = id.match(/^goal:([^:]+):(.+)$/);
  const w = work ? a.get<Work>('work', work[1]) : undefined;
  const final = w?.loop?.assessment && a.get<Assessment>('assessment', w.loop.assessment);
  if (
    work &&
    (!w ||
      w.state !== 'completed' ||
      w.revision !== Number(work[2]) ||
      !final ||
      final.workId !== w.id ||
      final.revision !== w.revision ||
      final.goalId !== w.loop?.id ||
      !w.binding ||
      w.binding.taskId !== final.taskId ||
      w.binding.projectId !== w.projectId ||
      w.binding.sessionId !== w.sessionId ||
      w.binding.goalId !== final.projectGoalId ||
      final.decision.verdict !== w.loop.verdict)
  )
    return;
  const goalId = w?.binding?.goalId ?? directGoal?.[1];
  const goal = goalId ? a.store.get<AgentGoal>('agent-goal', goalId, a.owner) : undefined;
  if (
    goalId &&
    (!goal ||
      !goal.contractHash ||
      goal.contractHash !== (w?.binding?.contractHash ?? directGoal?.[2]) ||
      goal.status !== 'completed' ||
      goal.completion?.contractHash !== goal.contractHash ||
      (directGoal && a.store.get('personal-goal-link', goalId, a.owner)))
  )
    return;
  const runId = final
    ? final.runId
    : directGoal
      ? goal?.lastRunId
      : id.startsWith('run:')
        ? id.slice(4)
        : undefined;
  if (!runId) return;
  const run = a.store.get<Run>('run', runId, a.owner);
  if (
    !run ||
    run.status !== 'completed' ||
    !run.endedAt ||
    run.stopReason ||
    run.delivery ||
    run.goalId !== goalId ||
    (goal &&
      (run.id !== goal.lastRunId ||
        run.projectId !== goal.projectId ||
        run.sessionId !== goal.sessionId)) ||
    a.preferences().excludedProjects.includes(run.projectId) ||
    (w
      ? run.projectId !== w.projectId ||
        run.sessionId !== w.sessionId ||
        (!run.goalId && run.id !== w.binding?.runId)
      : run.taskId)
  )
    return;
  const project = a.store.get<Project>('project', run.projectId, a.owner);
  if (
    !project ||
    !isProjectAvailable(project) ||
    (w && (w.root !== project.root || w.projectRevision !== project.revision))
  )
    return;
  const session = a.store.db
    .prepare(
      `
    SELECT json_extract(data,'$.messages') AS messages,json_extract(data,'$.forkPoint') AS forkPoint FROM records WHERE kind='session' AND owner=? AND id=?
    AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.archivedAt') IS NULL
    AND json_extract(data,'$.parentId') IS NULL
  `,
    )
    .get(a.owner, run.sessionId, run.projectId);
  if (!session?.messages || (!w && session.forkPoint)) return;
  const messages = (JSON.parse(String(session.messages)) as ChatMessage[]).filter(
    (m) => !m.sample && !m.origin,
  );
  const result = messages.findLast((m) => m.runId === run.id && m.role === 'assistant');
  if (!result?.text || run.text !== result.text) return;
  let user: string[], independent: string;
  let assessments: Assessment[] = [];
  if (w && final) {
    const brief = a.get<{ work: Work; digest: string }>('brief', hash([w.id, w.revision]));
    const plan = a.get<RecordMessage>('message', w.planId);
    if (
      !brief ||
      !plan ||
      plan.hidden ||
      plan.kind !== 'plan' ||
      brief.digest !== plan.planDigest ||
      !plan.workIds?.includes(w.id) ||
      w.instructions !== brief.work.instructions ||
      hash(w.sourceIds) !== hash(brief.work.sourceIds) ||
      hash(w.sourceTexts ?? []) !== hash(brief.work.sourceTexts ?? [])
    )
      return;
    try {
      user = userSources(a, w).map((m) => m.text);
    } catch {
      return;
    }
    independent = w.requestId;
    assessments = a.store.db
      .prepare(
        `SELECT data FROM records WHERE owner=? AND kind='personal-assessment'
      AND json_extract(data,'$.workId')=? AND json_extract(data,'$.revision')=?
      AND json_extract(data,'$.goalId')=? ORDER BY rowid`,
      )
      .all(a.key, w.id, w.revision, final.goalId)
      .map((row) => JSON.parse(String(row.data)) as Assessment)
      .filter(
        (m) =>
          m.id === final.id ||
          w.previous?.some(
            (b) =>
              b.projectId === w.projectId &&
              b.sessionId === w.sessionId &&
              b.taskId === m.taskId &&
              b.goalId === m.projectGoalId &&
              (b.goalId || b.runId === m.runId),
          ),
      )
      .slice(-3);
  } else {
    const original = messages.find((m) => {
      if (m.role !== 'user' || m.steering || !m.runId || !m.text) return false;
      if (!goal) return m.runId === run.id && m.text === run.prompt;
      // A Goal's last turn is typically a supervisor continuation. Only the
      // original direct user turn, bound to this same goal, can teach taste.
      if (m.text.trim() !== goal.objective.trim()) return false;
      const start = a.store.get<Run>('run', m.runId, a.owner);
      return (
        start &&
        !start.taskId &&
        start.goalId === goal.id &&
        start.sessionId === run.sessionId &&
        start.projectId === run.projectId &&
        start.prompt === m.text
      );
    });
    if (!original) return;
    user = [original.text];
    independent = run.sessionId;
  }
  const targets = [...new Set([run.id, ...assessments.map((m) => m.runId)])].map((runId) => ({
    projectId: run.projectId,
    sessionId: run.sessionId,
    runId,
  }));
  // Keep the original digest projection so changing the sampling algorithm
  // does not invalidate old lessons. The full unabridged turns, assessments
  // and result are already included independently below.
  const original = {
    id,
    origin: w ? 'personal' : goal ? 'directGoal' : 'direct',
    at: w?.updatedAt ?? goal?.completion?.at ?? run.endedAt,
    goal: goal && {
      rounds: goal.rounds,
      verified: goal.evidence.filter((r) => r.verifiedAt).length,
    },
    user: user.slice(-3).map((s) => clip(s, 480)),
    acceptance: w?.acceptance.slice(0, 3).map((s) => clip(s, 120)),
    checks: assessments.map((m) => ({
      round: m.round,
      verdict: m.decision.verdict,
      reason: clip(m.decision.reason, 320),
      autoRepair: m.autoRepair,
      referenceCount: m.decision.refs?.length ?? 0,
    })),
    report: clip(result.text, 380),
    toolErrors: run.toolErrorCount ?? 0,
  };
  const sample = { ...original, ...userExcerpts(user) };
  return {
    sample,
    independent,
    targets,
    project,
    digest: hash([
      id,
      independent,
      project.id,
      project.revision,
      project.root,
      goal?.completion,
      user,
      assessments,
      result,
      targets,
      original,
    ]),
  };
}
export type PersonalDreamSource = NonNullable<ReturnType<typeof personalDreamSource>>;
