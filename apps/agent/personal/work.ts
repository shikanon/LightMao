import { now, type AgentGoal, type Run, type ToolDetail } from '../../../packages/shared/types.ts';
import {
  assignedWork,
  bindPersonalGoal,
  boundGoal,
  goalProgress,
  releasePersonalGoal,
} from './goals.ts';
import {
  workActions,
  workLabels,
  type PersonalOverview,
  type PersonalWorkView,
  type WorkAction,
} from '../../../packages/shared/personal-agent.ts';
import { TOOL_CONTEXT_JSON as field } from '../../../packages/shared/store.ts';
import type { BoardTask } from '../../../packages/shared/task-board.ts';
import { safeDiagnosticText } from '../../../packages/shared/provider-error.ts';
import type { ProjectService } from '../projects.ts';
import type { TaskBoard } from '../task-board.ts';
import type { UserDecisions } from '../user-decision.ts';
import {
  type Account,
  activeWork,
  hash,
  type RecordMessage,
  reject,
  type Work,
} from './account.ts';
import type { PersonalFiles } from './attachments.ts';
import { guidance, publish, userSources } from './plan.ts';
import { personalDreamHandoff } from './dream.ts';
import { normalize } from './intent.ts';
import { isProjectAvailable } from '../../../packages/shared/project-state.ts';
import { desktopObservations } from '../desktop-runtime.ts';
import {
  assess,
  InvalidAssessment,
  reviewMaterial,
  type Judgment,
  type ReviewInput,
} from './evaluation.ts';
import { personalContextText } from './display.ts';
import { reportReceipt } from './reports.ts';

// Filter discovery and validate at dispatch. New capabilities must explicitly opt in.
const readTools = new Set([
  ...desktopObservations,
  'list_files',
  'read_file',
  'search_project',
  'inspect_module_links',
  'read_game_version',
  'inspect_project',
  'asset_inventory',
  'read_engine_log',
  'search_web_guidance',
  'read_web_guidance',
  'read_playtest_log',
  'read_tool_result',
  'search_tool_result',
  'search_archive',
  'project_memory',
  'read_skill_resource',
  'search_capabilities',
  'read_session_history',
  'list_references',
  'analyze_attachment',
  'analyze_reference',
  'get_perception_result',
  'inspect_playtest_capture',
  'load_capabilities',
  'request_user_choice',
]);
export const researchTool = (name: string) => readTools.has(name);
// A tool finished event only proves that a call returned. Require the report
// to cite completed source observations from this exact run. Recovered failures
// remain in the archive but do not invalidate a later verified result.
const sourceTools = new Set([
  'read_file',
  'read_game_version',
  'read_engine_log',
  'read_playtest_log',
  'read_web_guidance',
  'read_session_history',
  'browser_observe',
  'computer_observe',
  'analyze_attachment',
  'analyze_reference',
  'get_perception_result',
  'inspect_playtest_capture',
]);
export function researchEvidence(
  a: Account,
  run: Run,
  report: string,
  runIds: string[] = [run.id],
) {
  // Each conclusion is one Markdown line. Keep the mapping in the original
  // report even when the personal chat only shows a condensed excerpt.
  const cited = new Set<string>();
  for (const line of report.split('\n')) {
    if (!line.trim()) continue;
    const refs = line.match(/\br_[a-f0-9]{12}\b/g);
    if (!refs || !/[\p{L}\p{N}]/u.test(line.replace(/\br_[a-f0-9]{12}\b/g, ''))) return false;
    for (const ref of refs) cited.add(ref);
  }
  if (!cited.size || !runIds.includes(run.id)) return false;
  const rows = a.store.db
    .prepare(
      `SELECT id,data FROM records WHERE owner=? AND kind='tool-detail' AND json_valid(data)=1
     AND ${field.projectId}=? AND ${field.runId} IN (SELECT value FROM json_each(?)) AND ${field.sessionId}=?
     AND 'r_' || substr(id,1,12) IN (SELECT value FROM json_each(?))`,
    )
    .all(a.owner, run.projectId, JSON.stringify(runIds), run.sessionId, JSON.stringify([...cited]));
  const proofs = new Map<string, boolean>();
  for (const row of rows) {
    const d = JSON.parse(String(row.data)) as ToolDetail;
    const ref = 'r_' + String(row.id).slice(0, 12);
    proofs.set(
      ref,
      !proofs.has(ref) &&
        row.id === d.id &&
        d.ownerId === a.owner &&
        sourceTools.has(d.name) &&
        d.isError === false &&
        d.state === 'completed' &&
        !d.deliveryError &&
        !d.feedback &&
        !d.outputGuard,
    );
  }
  return [...cited].every((ref) => proofs.get(ref) === true);
}

export type WorkHost = {
  pauseGoal: (owner: string, goal: AgentGoal) => Promise<void>;
  resumeGoal: (owner: string, goal: AgentGoal) => AgentGoal;
  amendGoal: (
    owner: string,
    goal: AgentGoal,
    text: string,
    messageId: string,
    commit: (updated: AgentGoal) => void,
  ) => AgentGoal;
  credential: (owner: string) => string;
  reviewAccess: (
    owner: string,
    token: string,
    projectId: string,
    signal: AbortSignal,
  ) => Promise<{ read: boolean; fullDisk: boolean }>;
  evaluate: (
    owner: string,
    token: string,
    input: ReviewInput,
    signal: AbortSignal,
  ) => Promise<Judgment>;
  board: TaskBoard;
  projects: ProjectService;
  decisions: UserDecisions;
  files: PersonalFiles;
  authorize: (owner: string, token: string) => Promise<unknown>;
  stop: (owner: string, runId: string) => Promise<unknown>;
};
export const diagnostic = (error: unknown) => {
  const text = error instanceof Error ? error.message : '';
  if (text.includes('completion_candidate requires candidateId'))
    return '项目评审没有返回对应的交付编号，无法确认验收结果。已保留原文件和会话。';
  return safeDiagnosticText(text, 550) || '操作未完成，请重试。';
};
function waitsForResult(all: Work[], work: Work) {
  return all.some(
    (next) =>
      activeWork(next) &&
      next.dependsOn?.some((dep) => dep.id === work.id && dep.revision === work.revision),
  );
}

export function view(w: Work): PersonalWorkView {
  const {
    id,
    projectId,
    projectName,
    revision,
    version,
    state,
    title,
    decision,
    sessionId,
    detail,
  } = w;
  return {
    id,
    workMode: w.workMode ?? 'act',
    goalId: w.binding?.goalId,
    personalGoalId: w.loop?.id,
    repairRound: w.loop?.rounds.length,
    progressSeq: w.progress?.seq,
    progress: state === 'running' ? w.progress?.phase : undefined,
    planId: w.planId,
    projectId,
    projectName,
    revision,
    version,
    state,
    title,
    decision,
    sessionId,
    detail,
    ...(state === 'blocked' &&
      w.binding?.runId &&
      w.binding.sessionId === sessionId &&
      w.binding.projectId === projectId && { blockedRunId: w.progress?.runId ?? w.binding.runId }),
    allowed: workActions(state)
      .map((action): WorkAction => (action === 'retry' && w.binding?.goalId ? 'resume' : action))
      .filter((action) => action !== 'takeover' || !!sessionId),
  };
}

export class PersonalWork {
  private preparing = new Map<string, Promise<void>>();
  private closing = false;
  private evaluations = new Map<
    string,
    { account: string; controller: AbortController; promise: Promise<void> }
  >();
  leave(a: Account) {
    for (const job of this.evaluations.values()) if (job.account === a.key) job.controller.abort();
  }
  constructor(
    readonly host: WorkHost,
    private active: (a: Account) => Account | undefined,
  ) {}
  // Check durable receipts, not just the in-memory queue. Recovered work may
  // have lost its source or been superseded while the application was closed.
  private verifySources(a: Account, w: Work) {
    const plan = a.get<RecordMessage>('message', w.planId);
    const brief = a.get<{ work: Work; digest: string }>('brief', hash([w.id, w.revision]));
    if (w.discussion) {
      const m = a.get<RecordMessage>('message', w.discussion.id);
      if (
        !m ||
        m.hidden ||
        m.localOnly ||
        m.sourceVersion !== undefined ||
        m.seq !== w.discussion.seq ||
        hash(m.text) !== w.discussion.digest
      )
        reject(409, '你引用的讨论稿已变化或不可用，已停止派发。');
    }
    if (
      !this.active(a) ||
      !plan ||
      plan.hidden ||
      plan.kind !== 'plan' ||
      !plan.workIds?.includes(w.id) ||
      !brief ||
      brief.digest !== plan.planDigest ||
      brief.work.planId !== w.planId ||
      brief.work.instructions !== w.instructions ||
      hash(brief.work.sourceIds) !== hash(w.sourceIds) ||
      hash(brief.work.sourceTexts ?? []) !== hash(w.sourceTexts ?? []) ||
      hash(brief.work.experiences ?? []) !== hash(w.experiences ?? []) ||
      brief.work.intent !== w.intent ||
      brief.work.workMode !== w.workMode ||
      brief.work.externalCount !== w.externalCount ||
      brief.work.textOnly !== w.textOnly ||
      brief.work.expectFiles !== w.expectFiles ||
      brief.work.review !== w.review ||
      hash(brief.work.externalActions ?? []) !== hash(w.externalActions ?? []) ||
      hash([brief.work.constraints, brief.work.acceptance, brief.work.objective]) !==
        hash([w.constraints, w.acceptance, w.objective]) ||
      !w.sourceIds.length ||
      !w.sourceIds.every((id) => {
        const msg = a.get<RecordMessage>('message', id);
        return !!msg && msg.role === 'user' && !msg.hidden;
      })
    )
      return reject(409, '原要求或计划无法核对，已暂停派发。');
  }

  // Older versions also used review for text-only or unverified deliveries.
  // Clear only the artificial gate. Never record acceptance or release a dependency.
  restoreDeliveries(a: Account) {
    if (!a.overviewRows().some((w) => w.state === 'review')) return;
    a.transaction(() => {
      const all = a.works();
      for (const w of all) {
        if (w.state !== 'review' || w.review || !w.binding || waitsForResult(all, w)) continue;
        a.put<Work>('work', { ...w, state: 'reported', version: w.version + 1 });
      }
    });
  }

  overview(a: Account): PersonalOverview {
    const all = a.overviewRows();
    return {
      pending: a.preferences().notify
        ? all.filter((w) =>
            ['planned', 'confirm', 'decision', 'blocked', 'review'].includes(w.state),
          ).length
        : 0,
      active: all.filter(activeWork).length,
      lastSeq: a.seq,
      sessions: [...new Set(all.flatMap((w) => (w.sessionId ? [w.sessionId] : [])))],
    };
  }
  session(a: Account, sessionId: string) {
    return a.bound(sessionId);
  }

  // Also called inside SessionService.start, after all asynchronous preparation.
  check(a: Account, task: BoardTask) {
    const ref = task.personalWork ?? reject(409, '缺少委托关联。');
    const w = a.work(ref.id),
      b = w.binding;
    this.verifySources(a, w);
    if (
      this.closing ||
      w.state !== 'queued' ||
      w.revision !== ref.revision ||
      !w.seen ||
      (w.notice === 'confirm' && !w.approved) ||
      w.instructions !== task.prompt ||
      (w.workMode ?? 'act') !== task.workMode ||
      !b ||
      b.taskId !== task.id ||
      b.laneId !== task.laneId ||
      b.projectId !== task.projectId ||
      b.sessionId !== task.sessionId ||
      (w.intent === 'research') !== ref.readOnly
    )
      reject(409, '这项委托已经暂停、变更或被接管。');
    const project = this.host.projects.get(b.projectId, a.owner);
    if (
      project.revision !== w.projectRevision ||
      project.root !== w.root ||
      project.status !== 'active' ||
      project.access === 'revoked' ||
      (!ref.readOnly && project.access !== 'write')
    )
      reject(409, '项目或授权发生变化，需要重新确认。');
    if (!this.dependencies(a, w)) reject(409, '上游交付尚未确认。');
    return w;
  }
  userSources(a: Account, w: Work) {
    return userSources(a, w);
  }
  policy(w: Work, a?: Account, paused?: (id: string, revision: number) => boolean) {
    return guidance(w) + (a ? personalDreamHandoff(a, w, paused) : '');
  }
  follow(a: Account, sessionId: string, goalId: string) {
    const w = assignedWork(a, goalId);
    if (!w) return;
    this.verifySources(a, w);
    const g = boundGoal(a, w);
    const b = w.binding!;
    const project = this.host.projects.get(b.projectId, a.owner);
    if (
      this.closing ||
      !g ||
      sessionId !== g.sessionId ||
      w.workMode !== 'goal' ||
      !w.seen ||
      (w.notice === 'confirm' && !w.approved) ||
      !['running', 'blocked', 'paused'].includes(w.state) ||
      project.revision !== w.projectRevision ||
      project.root !== w.root ||
      project.status !== 'active' ||
      project.access !== 'write' ||
      !this.dependencies(a, w)
    )
      reject(409, '项目、授权或委托已变化，目标暂不继续。');
    userSources(a, w);
    return w;
  }
  canSchedule(a: Account, goal: AgentGoal) {
    try {
      this.follow(a, goal.sessionId, goal.id);
      return true;
    } catch {
      return false;
    }
  }
  started(a: Account, task: BoardTask, run: Run) {
    const w = this.check(a, task);
    const binding = { ...w.binding!, runId: run.id };
    if (w.workMode === 'goal') {
      const goal = run.goalId && a.store.get<AgentGoal>('agent-goal', run.goalId, a.owner);
      if (
        !goal ||
        !goal.contractHash ||
        goal.projectId !== w.projectId ||
        goal.sessionId !== w.sessionId ||
        !goal.supervision?.enabled ||
        goal.objective !== w.instructions.trim()
      )
        reject(409, '无法确认委托的独立评审目标。');
      binding.goalId = goal.id;
      binding.contractHash = goal.contractHash;
      bindPersonalGoal(a, w, goal.id);
    }
    a.update(w, { state: 'running', binding });
  }

  private dependencies(a: Account, w: Work) {
    for (const dep of w.dependsOn ?? []) {
      const prior = a.work(dep.id);
      if (prior.revision !== dep.revision || ['taken', 'stopped'].includes(prior.state))
        reject(409, '前置工作发生变化，暂未继续。');
      if (prior.state !== 'completed') return false;
    }
    return true;
  }

  private blocked(a: Account, w: Work, why: string) {
    if (w.state === 'blocked' && w.detail === why) return;
    a.transaction(() => {
      a.update(w, { state: 'blocked', decision: undefined, detail: why });
      a.say('「' + w.title + '」需要处理。' + why, { kind: 'question', workIds: [w.id] });
    });
  }
  private async dispatch(a: Account, initial: Work, token: string) {
    const taskKey = initial.id;
    const activation = this.active(a);
    if (this.preparing.has(taskKey) || this.closing || !activation) return;
    const check = () => {
      const w = a.work(taskKey);
      if (
        this.active(a) !== activation ||
        this.closing ||
        w.revision !== initial.revision ||
        w.state !== 'preparing' ||
        !w.seen ||
        (w.notice === 'confirm' && !w.approved)
      )
        reject(409, '安排已发生变化。');
      this.verifySources(a, w);
      if (!this.dependencies(a, w)) reject(409, '前置验收已经失效。');
      return w;
    };
    const operation = (async () => {
      try {
        check();
        await this.host.authorize(a.owner, token);
        let w = check();
        const projects = this.host.projects;
        let id = w.projectId;
        if (!id) {
          const reserved = w.reservedId ?? reject(409, '缺少新项目预留信息。');
          const matching = () =>
            projects
              .list(a.owner)
              .filter(
                (p) => isProjectAvailable(p) && normalize(p.name) === normalize(w.projectName),
              );
          const found = matching();
          if (found.some((p) => p.id !== reserved))
            reject(409, '现在已经有同名项目，请确认要使用的目录。');
          if (!found.length) {
            await projects.create(
              a.owner,
              { name: w.projectName, description: '', engine: '通用' },
              {
                id: reserved,
                workId: initial.id,
                check: () => {
                  check();
                  if (matching().some((p) => p.id !== reserved))
                    reject(409, '新出现同名项目，请确认目录。');
                },
              },
            );
          }
          id = reserved;
          check();
          const project = projects.get(id, a.owner);
          w = a.update(w, { projectId: id, projectRevision: project.revision, root: project.root });
        }
        const project = await projects.requireAccess(id, a.owner, w.intent === 'execute', w.root);
        check();
        if (project.revision !== w.projectRevision || project.name !== w.projectName)
          reject(409, '计划展示后项目发生变化，暂未派发，请重新确认。');
        if (w.pendingGoal?.goalId) {
          const pending = w.pendingGoal;
          let g = boundGoal(a, { ...w, binding: pending })!;
          const old = this.host.board.personalTask(a.owner, w.id, pending);
          if (
            !old ||
            old.task.status !== 'blocked' ||
            old.task.personalWork?.revision !== pending.revision ||
            g.currentRunId ||
            ['completed', 'active', 'reviewing'].includes(g.status)
          )
            reject(409, '补充前的目标或会话已变化。');
          // Commit each genuine, previously undelivered user message with
          // the exact new contract hash. A retry resumes at the first gap.
          const sources = userSources(a, w).filter((m) => !pending.appliedSources.includes(m.id));
          if (!sources.length) reject(409, '没有新的补充要求，原目标保持暂停。');
          for (const source of sources) {
            g = this.host.amendGoal(a.owner, g, source.text, source.id, (updated) => {
              const current = check();
              const { revision, appliedSources, ...binding } = current.pendingGoal!;
              binding.contractHash = updated.contractHash;
              if (source !== sources.at(-1)) {
                a.update(current, {
                  pendingGoal: {
                    ...binding,
                    revision,
                    appliedSources: [...appliedSources, source.id],
                  },
                });
                return;
              }
              old.task.prompt = w.instructions;
              old.task.personalWork!.revision = w.revision;
              a.store.put('board-lane', a.owner, old.lane);
              bindPersonalGoal(a, w, updated.id);
              a.update(current, {
                pendingGoal: undefined,
                binding,
                state: 'paused',
                detail: undefined,
              });
            });
          }
          try {
            this.host.resumeGoal(a.owner, g);
            a.update(a.work(w.id), { state: 'running' });
          } catch (e) {
            this.blocked(a, a.work(w.id), diagnostic(e));
          }
          return;
        }
        const discussion = w.discussion
          ? a.get<RecordMessage>('message', w.discussion.id)?.text
          : undefined;
        const files = await this.host.files.bind(a, project.id, w.assets, check, discussion);
        try {
          check();
          this.host.board.enqueuePersonal(
            a.owner,
            {
              projectId: project.id,
              name: w.title,
              prompt: w.instructions,
              workMode: w.workMode,
              assetIds: files.ids,
              sessionId: w.sessionId,
              work: { id: w.id, revision: w.revision, readOnly: w.intent === 'research' },
            },
            (task) => {
              const current = check();
              a.update(current, {
                state: 'queued',
                sessionId: task.sessionId,
                detail: undefined,
                binding: {
                  taskId: task.id,
                  laneId: task.laneId,
                  projectId: project.id,
                  sessionId: task.sessionId,
                },
              });
            },
          );
        } catch (e) {
          await files.discard();
          throw e;
        }
      } catch (error) {
        const latest = a.get<Work>('work', taskKey);
        if (
          this.active(a) === activation &&
          !this.closing &&
          latest?.state === 'preparing' &&
          latest.revision === initial.revision
        )
          this.blocked(
            a,
            latest,
            (latest.projectId && latest.reservedId ? '项目已创建，尚未启动。' : '') +
              diagnostic(error),
          );
      }
    })();
    this.preparing.set(taskKey, operation);
    try {
      await operation;
    } finally {
      this.preparing.delete(taskKey);
    }
  }
  // Keep creation of one target sequential. A slow lane in another project is
  // not awaited. Only work with an actual presentation receipt can become ready.
  async ready(a: Account, token: string) {
    const activation = this.active(a);
    if (!activation || this.closing) return;
    const groups = new Map<string, Work[]>();
    for (const w of a.works().sort((x, y) => x.createdAt.localeCompare(y.createdAt))) {
      if (w.state !== 'preparing') continue;
      const key = normalize(w.projectName);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(w);
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        for (const original of group) {
          if (this.active(a) !== activation || this.closing) return;
          const w = a.get<Work>('work', original.id);
          if (!w || w.version !== original.version || w.state !== 'preparing') continue;
          try {
            if (this.dependencies(a, w)) await this.dispatch(a, w, token);
          } catch (error) {
            if (this.active(a) === activation && a.get<Work>('work', w.id)?.version === w.version)
              this.blocked(a, w, diagnostic(error));
          }
        }
      }),
    );
  }
  async presented(a: Account, token: string, id: string, digest: string) {
    const message = a.get<RecordMessage>('message', id);
    if (!message || message.kind !== 'plan' || message.planDigest !== digest || message.hidden)
      return reject(409, '这份计划已失效，请查看最新消息。');
    const changed = a.transaction(() => {
      let first = false;
      for (const workId of message.workIds ?? []) {
        const w = a.work(workId);
        if (w.planId !== message.id || w.state !== 'planned' || w.seen) continue;
        a.update(w, { seen: true, state: w.notice === 'confirm' ? 'confirm' : 'preparing' });
        first = true;
      }
      return first;
    });
    if (changed) await this.ready(a, token);
  }
  private settleStop(a: Account, w: Work) {
    const target = w.stopAs ?? 'stopped';
    const release = target === 'taken' || target === 'stopped';
    if (!release && (w.binding?.goalId || w.loop?.checkOnly || w.pendingGoal))
      return a.update(w, {
        state: target,
        stopAs: undefined,
        decision: undefined,
        detail: undefined,
      });
    const binding = w.binding ?? w.pendingGoal ?? (release ? w.previous?.at(-1) : undefined);
    if (w.binding?.goalId) releasePersonalGoal(a, w);
    if (w.pendingGoal)
      releasePersonalGoal(a, { ...w, revision: w.pendingGoal.revision, binding: w.pendingGoal });
    const task = binding && this.host.board.retirePersonal(a.owner, w.id, binding, release);
    if (task && !task.runId) {
      const scope = { ownerId: a.owner, projectId: task.projectId };
      for (const id of task.assetIds) void this.host.files.local.discard(scope, id).catch(() => {});
    }
    return a.update(w, {
      state: target,
      decision: undefined,
      stopAs: undefined,
      detail: undefined,
      binding: undefined,
      pendingGoal: undefined,
      previous: w.binding ? [...(w.previous ?? []), w.binding] : w.previous,
    });
  }
  private async interrupt(a: Account, w: Work, target: 'paused' | 'stopped' | 'taken') {
    const goal = target === 'taken' ? undefined : boundGoal(a, w);
    this.evaluations.get(w.id)?.controller.abort();
    const current = a.update(w, { state: 'stopping', stopAs: target, decision: undefined });
    if (goal && goal.status !== 'completed') {
      try {
        await this.host.pauseGoal(a.owner, goal);
      } catch (error) {
        if (a.work(w.id).state === 'stopping') this.blocked(a, current, diagnostic(error));
        throw error;
      }
    } else if (w.binding?.runId && target !== 'taken') {
      const run = a.store.get<Run>('run', w.binding.runId, a.owner);
      if (
        run?.status === 'running' &&
        run.sessionId === w.sessionId &&
        run.projectId === w.projectId
      ) {
        try {
          await this.host.stop(a.owner, run.id);
        } catch (e) {
          if (a.work(w.id).state === 'stopping')
            this.blocked(a, current, '停止结果未知，请到原会话核对。' + diagnostic(e));
          throw e;
        }
      }
    }
    const latest = a.work(w.id);
    if (latest.state === 'stopping') return this.settleStop(a, latest);
    return latest;
  }
  async revise(a: Account, works: Work[], signal: AbortSignal) {
    for (const w of works) {
      const old = a.get<Work>('work', w.id);
      if (!old) continue;
      if (old.version !== w.version - 1) reject(409, '原工作已发生变化，未投递旧的补充。');
      signal.throwIfAborted();
      const paused = await this.interrupt(a, old, 'paused');
      if (paused.state !== 'paused') reject(409, '请先核对原委托的最新状态。');
      w.previous = paused.previous;
      if (paused.pendingGoal) {
        if (
          w.workMode !== 'goal' ||
          hash(w.assets) !== hash(old.assets) ||
          hash(w.discussion ?? null) !== hash(old.discussion ?? null)
        )
          reject(409, '请单独安排新附件或调研，原目标与补充要求已保留。');
        w.pendingGoal = paused.pendingGoal;
      }
      const goal = boundGoal(a, paused);
      if (paused.binding && (goal || paused.loop?.checkOnly)) {
        if (goal && goal.status !== 'completed') {
          if (
            w.workMode !== 'goal' ||
            hash(w.assets) !== hash(old.assets) ||
            hash(w.discussion ?? null) !== hash(old.discussion ?? null)
          )
            reject(409, '原目标已暂停。修改附件或改为只读调研时，请单独安排以保留原交付。');
          w.pendingGoal = {
            ...paused.binding,
            revision: paused.revision,
            appliedSources: paused.sourceIds,
          };
        } else {
          w.previous = [...(paused.previous ?? []), paused.binding];
          releasePersonalGoal(a, paused);
        }
      }
      w.version = paused.version + 1;
    }
  }
  async control(
    a: Account,
    token: string,
    id: string,
    version: number,
    action: WorkAction,
    silent = false,
  ) {
    const w = a.work(id);
    if (version !== w.version || !view(w).allowed.includes(action))
      return reject(409, '这项安排已经变化，请查看当前状态。');
    if (action === 'confirm') {
      if (!w.seen || w.notice !== 'confirm') return reject(409, '请先查看本次计划。');
      a.update(w, { approved: true, state: 'preparing' });
      await this.ready(a, token);
      return;
    }
    if (action === 'accept') {
      a.transaction(() => {
        a.update(w, { state: 'completed', detail: '你已确认验收。' });
        if (!silent)
          a.say('已记下「' + w.title + '」通过验收。', { kind: 'note', workIds: [w.id] });
      });
      await this.ready(a, token);
      return;
    }
    if (action === 'retry' || action === 'resume') {
      if (w.binding && (w.binding.goalId || w.loop?.checkOnly)) {
        const activation = this.active(a);
        await this.host.authorize(a.owner, token);
        const project = await this.host.projects.requireAccess(
          w.binding.projectId,
          a.owner,
          w.intent === 'execute',
          w.root,
        );
        if (
          !activation ||
          this.active(a) !== activation ||
          a.work(w.id).version !== version ||
          project.revision !== w.projectRevision ||
          !this.dependencies(a, w)
        )
          reject(409, '原委托或项目已变化。');
        this.verifySources(a, w);
        const goal = boundGoal(a, w);
        if (goal && goal.status !== 'completed') {
          this.follow(a, goal.sessionId, goal.id);
          if (!['active', 'reviewing'].includes(goal.status)) this.host.resumeGoal(a.owner, goal);
        }
        a.update(w, { state: w.loop?.checkOnly ? 'assessing' : 'running', detail: undefined });
        this.observe(a);
        return;
      }
      const current = await this.interrupt(a, w, 'paused');
      if (current.state !== 'paused') reject(409, '原委托尚未停下。');
      // Re-check the actual project before a retry. A rename or re-authorized
      // original can be confirmed. A different directory requires a new selection.
      const next = {
        ...current,
        version: current.version + 1,
        revision: current.revision + 1,
        updatedAt: now(),
        attempt: (w.attempt ?? 0) + 1,
      };
      let confirm = w.notice === 'confirm' || (action === 'retry' && !!w.binding?.runId);
      if (w.projectId) {
        try {
          const project = await this.host.projects.requireAccess(
            w.projectId,
            a.owner,
            w.intent === 'execute',
            w.root,
          );
          if (!this.active(a)) return;
          if (project.name !== w.projectName || project.revision !== w.projectRevision) {
            next.projectName = project.name;
            next.projectRevision = project.revision;
            confirm = true;
          }
        } catch (error) {
          if (a.work(w.id).version === current.version) this.blocked(a, current, diagnostic(error));
          return;
        }
      }
      publish(a, [next], confirm);
      return;
    }
    const updated = await this.interrupt(
      a,
      w,
      action === 'takeover' ? 'taken' : action === 'pause' ? 'paused' : 'stopped',
    );
    if (!silent)
      a.say(
        '「' +
          w.title +
          '」' +
          workLabels[updated.state] +
          (updated.state === 'taken'
            ? '，你可以在原会话继续。'
            : w.binding?.runId
              ? '。已经完成的操作会保留。'
              : '。'),
        { kind: 'note', workIds: [w.id] },
      );
  }
  answer(
    a: Account,
    id: string,
    version: number,
    body: { id: string; index: number } | { id: string; customText: string },
  ) {
    const w = a.work(id);
    const run = boundGoal(a, w)?.currentRunId ?? w.binding?.runId;
    if (
      !run ||
      w.version !== version ||
      w.state !== 'decision' ||
      !w.decision ||
      w.decision.id !== body.id
    )
      return reject(409, '这项选择已处理或过期。');
    this.host.decisions.answer(a.owner, run, body);
    a.transaction(() => {
      a.update(w, { state: 'running', decision: undefined });
      a.say('已把你的选择交给「' + w.title + '」，会话会接着做。', {
        kind: 'note',
        workIds: [w.id],
        localOnly: true,
      });
    });
  }
  // Direct control in the actual project takes precedence over automation.
  async takeSession(a: Account, sessionId: string) {
    const w = this.session(a, sessionId);
    if (!w) return;
    if (w.state === 'stopping') return reject(409, '正在停止上一项工作，请稍后再接管。');
    await this.interrupt(a, w, 'taken');
    if (!activeWork(w)) return;
    a.say('你已在项目中接管「' + w.title + '」，我不会继续派发。', {
      kind: 'note',
      workIds: [w.id],
    });
  }
  observe(a: Account) {
    for (const w of a.watched()) {
      try {
        if (w.state === 'stopping') {
          const g = boundGoal(a, w);
          if (w.stopAs !== 'taken' && g && ['active', 'reviewing'].includes(g.status)) continue;
          const id = g?.currentRunId ?? w.binding?.runId;
          const r = id ? a.store.get<Run>('run', id, a.owner) : undefined;
          if (!r || r.status !== 'running') this.settleStop(a, w);
          continue;
        }
        if (!w.binding) throw Error('委托缺少执行关联，请到原会话核对。');
        const project = this.host.projects.get(w.binding.projectId, a.owner);
        if (project.status !== 'active' || project.access === 'revoked' || project.root !== w.root)
          throw Error('原项目已归档、目录变更或授权撤销。请先在项目管理核对。');
        const current = this.host.board.personalTask(a.owner, w.id, w.binding);
        if (
          !current ||
          current.task.personalWork?.revision !== w.revision ||
          current.task.projectId !== w.projectId
        )
          throw Error('对应任务已经更改，暂未继续。');
        const task = current.task;
        const goal = boundGoal(a, w);
        if (goal) {
          if (
            ['paused', 'blocked'].includes(w.state) &&
            !['active', 'reviewing'].includes(goal.status)
          )
            continue;
          if (goal.status === 'paused') {
            a.update(w, { state: 'paused', detail: undefined });
            continue;
          }
          if (task.status === 'running' && w.state === 'running') goalProgress(a, w, goal);
          if (task.status === 'running' && ['paused', 'blocked'].includes(w.state)) {
            a.update(w, { state: 'running', detail: undefined });
            continue;
          }
        }
        if (task.status === 'blocked') {
          this.blocked(
            a,
            w,
            diagnostic(
              Error(
                (goal?.supervision?.status === 'needs_user' &&
                  goal.supervision.lastReview?.summary) ||
                  goal?.reason ||
                  task.error ||
                  '会话已中断，请检查后再试。',
              ),
            ),
          );
        } else if (task.status === 'running' && task.runId) {
          const decision = this.host.decisions.current(a.owner, goal?.currentRunId ?? task.runId);
          if (decision && decision.id !== w.decision?.id)
            a.transaction(() => {
              a.update(w, { state: 'decision', decision });
              a.say('「' + w.title + '」需要你选一下。' + decision.question, {
                kind: 'question',
                workIds: [w.id],
                source: decision.id,
              });
            });
          else if (!decision && w.state === 'decision')
            a.update(w, { state: 'running', decision: undefined });
        } else if (task.status === 'completed') {
          this.startAssessment(a, w, task);
        }
      } catch (e) {
        if (a.work(w.id).version === w.version) this.blocked(a, w, diagnostic(e));
      }
    }
  }

  private startAssessment(a: Account, original: Work, task: BoardTask) {
    if (this.closing || this.evaluations.has(original.id)) return;
    const activation = this.active(a);
    if (!activation) return;
    const controller = new AbortController();
    const loop = original.loop ?? { id: hash([a.key, original.id, original.revision]), rounds: [] };
    const w =
      original.state === 'assessing'
        ? original
        : a.update(original, {
            state: 'assessing',
            decision: undefined,
            loop: { ...loop, checkOnly: true },
          });
    const live = () =>
      !this.closing &&
      !controller.signal.aborted &&
      this.active(a) === activation &&
      a.get<Work>('work', w.id)?.version === w.version;
    const job = this.assessResult(a, w, task, controller.signal, live)
      .catch((e) => {
        if (live()) this.blocked(a, w, diagnostic(e));
      })
      .finally(() => this.evaluations.delete(w.id));
    this.evaluations.set(w.id, { account: a.key, controller, promise: job });
  }

  private async assessResult(
    a: Account,
    w: Work,
    task: BoardTask,
    signal: AbortSignal,
    live: () => boolean,
  ) {
    const binding = w.binding!;
    const loop = w.loop!;
    const token = this.host.credential(a.owner);
    const snapshot = async () => {
      this.verifySources(a, w);
      userSources(a, w);
      const project = this.host.projects.get(binding.projectId, a.owner);
      const current = this.host.board.personalTask(a.owner, w.id, binding)?.task;
      if (
        !live() ||
        !this.dependencies(a, w) ||
        !current ||
        current.personalWork?.revision !== w.revision ||
        current.status !== 'completed' ||
        current.id !== task.id ||
        project.root !== w.root ||
        project.revision !== w.projectRevision ||
        project.access === 'revoked' ||
        project.status !== 'active'
      )
        reject(409, '原项目或委托已变化，未采纳旧版验收。');
      const result = this.host.board.personalResult(a.owner, task.id);
      const run = a.store.get<Run>('run', result.runId, a.owner);
      const goal = boundGoal(a, w);
      if (
        !run ||
        run.status !== 'completed' ||
        !result.messageId ||
        run.sessionId !== task.sessionId ||
        run.projectId !== task.projectId ||
        !(run.id === binding.runId || (binding.runId && result.runIds?.includes(binding.runId))) ||
        run.goalId !== binding.goalId ||
        (w.workMode === 'goal' && !goal) ||
        (goal &&
          (goal.status !== 'completed' ||
            goal.lastRunId !== result.runId ||
            !goal.completion ||
            goal.completion.contractHash !== goal.contractHash))
      )
        reject(409, '会话结束了，但交付回执不完整，请打开原会话核对。');
      const full = result.text.trim();
      if (!full) reject(409, '没有可核对的结果，请检查原会话。');
      const inspected = w.intent !== 'research' || researchEvidence(a, run, full, result.runIds);
      const access = result.files.length
        ? await this.host.reviewAccess(a.owner, token, run.projectId, signal)
        : { read: false, fullDisk: false };
      if (!live()) reject(409, '验收已过期。');
      const material = await reviewMaterial(a, w, result, run, goal, inspected, access, signal);
      return { result, material, full, inspected, run };
    };
    const { result, material, full, inspected, run } = await snapshot();
    if (!live()) return;
    const id = material.id;
    let decision: Judgment;
    try {
      const evaluate = () => this.host.evaluate(a.owner, token, material.input, signal);
      const evaluation = await evaluate().catch(async (error) => {
        // Only retry a cleanly finished, malformed response. A transport
        // failure, disputed reference or changed delivery gets no retry here.
        if (
          !(error instanceof InvalidAssessment) ||
          !live() ||
          (await snapshot()).material.id !== id ||
          !live()
        )
          throw error;
        return evaluate();
      });
      decision = assess(evaluation, material);
    } catch {
      if (!live()) return;
      reject(409, '独立验收暂时不可用。可以继续核对原交付，不会重复执行。');
    }
    if (!live()) return;
    if ((await snapshot()).material.id !== id)
      reject(409, '验收期间交付内容或凭据发生了变化，待重新核对。');
    if (!live()) return;
    this.verifySources(a, w);
    const project = this.host.projects.get(binding.projectId, a.owner);
    if (
      project.revision !== w.projectRevision ||
      project.root !== w.root ||
      project.status !== 'active' ||
      project.access === 'revoked' ||
      !this.dependencies(a, w)
    )
      reject(409, '验收期间任务范围已变化，未继续派发。');
    const reason = personalContextText(decision.reason);
    const fingerprint = hash([reason, hash(full), material.business.digest]);
    const { confirmed, failed, unknown, pending, omitted } = material.business;
    const external =
      !!w.externalActions?.length ||
      decision.expectedExternalCount !== undefined ||
      material.expected !== undefined ||
      !!(confirmed || failed || pending || unknown);
    // A review can discover a missing external obligation. This does not
    // authorize replaying an untracked write, even if the reviewer says repair.
    const knownFailures =
      !!w.externalActions?.length &&
      failed > 0 &&
      !omitted &&
      (decision.expectedExternalCount === undefined ||
        decision.expectedExternalCount === confirmed + failed) &&
      (material.expected === undefined || material.expected === confirmed + failed);
    const canRepair =
      decision.verdict === 'repair' &&
      loop.rounds.length < 2 &&
      !loop.rounds.includes(fingerprint) &&
      !run.delivery &&
      !run.stopReason &&
      !pending &&
      !unknown &&
      (!external || knownFailures);
    const passed = decision.verdict === 'complete';
    const explicit = !!w.review;
    const upstream = waitsForResult(a.works(), w);
    const summary =
      decision.verdict === 'needs_user'
        ? reason
        : passed
          ? (w.intent === 'research' ? '已返回调研报告。' : '已按原要求独立验收。') +
            (explicit ? '请按约定确认结果。' : '')
          : !inspected
            ? '报告中的部分来源未能核实。'
            : material.missing
              ? '未找到要求交付的项目文件。'
              : material.noAction
                ? '已收到回复，未记录到实际执行。'
                : '未通过独立验收。' + reason;
    const detail = summary + (!passed && upstream ? '下游工作会等你验收。' : '');
    a.transaction(() => {
      const next = { ...loop, assessment: id, verdict: decision.verdict };
      a.put('assessment', {
        id,
        workId: w.id,
        revision: w.revision,
        goalId: loop.id,
        projectGoalId: binding.goalId,
        runId: run.id,
        taskId: task.id,
        decision: { ...decision, reason },
        at: now(),
        round: loop.rounds.length,
        autoRepair: canRepair,
      });
      if (canRepair) {
        releasePersonalGoal(a, w);
        a.update(w, {
          state: 'preparing',
          binding: undefined,
          previous: [...(w.previous ?? []), binding],
          progress: undefined,
          detail: undefined,
          loop: { ...next, checkOnly: false, rounds: [...loop.rounds, fingerprint], gap: reason },
        });
        return;
      }
      const state =
        decision.verdict === 'needs_user'
          ? 'blocked'
          : explicit
            ? 'review'
            : passed
              ? 'completed'
              : upstream
                ? 'review'
                : 'reported';
      a.update(w, { state, detail, decision: undefined, loop: next });
      const { text, ...fields } = reportReceipt(full);
      a.say('「' + w.title + '」' + detail + '\n\n' + text, {
        ...fields,
        kind: state === 'blocked' ? 'question' : 'result',
        workIds: [w.id],
        delivery: {
          taskId: task.id,
          runId: result.runId,
          projectId: task.projectId,
          sessionId: task.sessionId,
          title: w.title,
        },
        files: result.files,
        source: result.messageId,
        ...(passed &&
          w.workMode === 'goal' &&
          !explicit &&
          full.length > 360 && {
            assessmentSummary: '「' + w.title + '」' + reason,
          }),
      });
    });
    if ((canRepair || passed) && a.hasPreparing()) await this.ready(a, token);
  }
  async close() {
    this.closing = true;
    for (const job of this.evaluations.values()) job.controller.abort();
    await Promise.allSettled([
      ...this.preparing.values(),
      ...[...this.evaluations.values()].map((j) => j.promise),
    ]);
  }
}
