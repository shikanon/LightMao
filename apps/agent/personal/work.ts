import { now, type Run, type ToolDetail } from '../../../packages/shared/types.ts';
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
import { normalize } from './intent.ts';
import { isProjectAvailable } from '../../../packages/shared/project-state.ts';
import { desktopObservations } from '../desktop-runtime.ts';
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
  'read_skill_resource', 'search_capabilities',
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
  board: TaskBoard;
  projects: ProjectService;
  decisions: UserDecisions;
  files: PersonalFiles;
  authorize: (owner: string, token: string) => Promise<unknown>;
  stop: (owner: string, runId: string) => Promise<unknown>;
};
export const diagnostic = (error: unknown) =>
  safeDiagnosticText(error instanceof Error ? error.message : '操作未完成，请重试。', 550) ||
  '操作未完成，请重试。';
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
    ...(state === 'blocked' && w.binding?.runId && w.binding.sessionId === sessionId &&
      w.binding.projectId === projectId && { blockedRunId: w.binding.runId }),
    allowed: workActions(state).filter((action) => action !== 'takeover' || !!sessionId),
  };
}

export class PersonalWork {
  private preparing = new Map<string, Promise<void>>();
  private closing = false;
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
      brief.work.intent !== w.intent ||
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
  userSources(a: Account, task: BoardTask) {
    return userSources(a, this.check(a, task));
  }
  policy(a: Account, task: BoardTask) {
    return guidance(this.check(a, task));
  }
  started(a: Account, task: BoardTask, run: Run) {
    const w = this.check(a, task);
    a.update(w, { state: 'running', binding: { ...w.binding!, runId: run.id } });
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
    const binding = w.binding ?? (release ? w.previous?.at(-1) : undefined);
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
      previous: w.binding ? [...(w.previous ?? []), w.binding] : w.previous,
    });
  }
  private async interrupt(a: Account, w: Work, target: 'paused' | 'stopped' | 'taken') {
    const current = a.update(w, { state: 'stopping', stopAs: target, decision: undefined });
    if (w.binding?.runId && target !== 'taken') {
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
    const run = w.binding?.runId;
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
          const r = w.binding?.runId
            ? a.store.get<Run>('run', w.binding.runId, a.owner)
            : undefined;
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
        if (task.status === 'blocked') {
          this.blocked(a, w, diagnostic(Error(task.error || '会话已中断，请检查后再试。')));
        } else if (task.status === 'running' && task.runId) {
          const decision = this.host.decisions.current(a.owner, task.runId);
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
          const result = this.host.board.personalResult(a.owner, task.id);
          const run = a.store.get<Run>('run', result.runId, a.owner);
          if (
            !run ||
            run.status !== 'completed' ||
            !result.messageId ||
            run.sessionId !== task.sessionId ||
            run.projectId !== task.projectId ||
            !(
              run.id === w.binding.runId ||
              (!!w.binding.runId && result.runIds?.includes(w.binding.runId))
            )
          )
            throw Error('会话结束了，但交付回执不完整，请打开原会话核对。');
          const full = result.text.trim();
          if (!full) throw Error('没有可核对的结果，请检查原会话。');
          const { text, ...fields } = reportReceipt(full);
          const missingFile = !result.files.length && !!w.expectFiles;
          const upstream = waitsForResult(a.works(), w);
          const explicit = w.review;
          const inspected =
            w.intent !== 'research' || researchEvidence(a, run, full, result.runIds);
          const executed =
            !!run.toolCount ||
            (result.runIds &&
              result.runIds.length > 1 &&
              (result.files.length > 0 || (w.intent === 'research' && inspected)));
          const incomplete =
            !inspected || missingFile || !!run.delivery || !executed || !!run.stopReason;
          // Reporting an outcome (even a partial one) is distinct from
          // accepting it or confirming that all requirements were met.
          const state =
            upstream || explicit
              ? 'review'
              : w.intent === 'research' && !incomplete
                ? 'completed'
                : 'reported';
          const evidence = !executed
            ? '已收到回复，未记录到实际执行。'
            : !inspected
              ? '报告中的部分来源未能核实。'
              : missingFile
                ? '未找到要求交付的项目文件。'
                : incomplete
                  ? '部分步骤失败或尚未核实。'
                  : state === 'completed'
                    ? '已返回调研报告。'
                    : result.files.length
                      ? '已交回 ' + result.files.length + ' 个文件，实际效果尚未独立验证。'
                      : '已收到回复。';
          const detail =
            evidence + (upstream ? '下游工作会等你验收。' : explicit ? '请按约定确认结果。' : '');
          const delivery = {
            taskId: task.id,
            runId: result.runId,
            projectId: task.projectId,
            sessionId: task.sessionId,
            title: w.title,
          };
          a.transaction(() => {
            a.update(w, { state, detail, decision: undefined });
            a.say('「' + w.title + '」' + detail + '\n\n' + text, {
              ...fields,
              kind: 'result',
              workIds: [w.id],
              delivery,
              files: result.files,
              source: result.messageId,
            });
          });
        }
      } catch (e) {
        if (a.work(w.id).version === w.version) this.blocked(a, w, diagnostic(e));
      }
    }
  }
  async close() {
    this.closing = true;
    await Promise.allSettled(this.preparing.values());
  }
}
