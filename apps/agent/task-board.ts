import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { selectableAgentModelIds } from '../../packages/shared/agent-model-routing.ts';
import type { Store } from '../../packages/shared/store.ts';
import { now, type AgentGoal, type Project, type Run, type Session } from '../../packages/shared/types.ts';
import type {
  BoardLane,
  BoardResult,
  BoardTask,
  BoardTaskInput,
  TaskBoardData,
} from '../../packages/shared/task-board.ts';
import { BoardWorktrees, type BoardWorktree } from './board-worktree.ts';
import type { ProjectService } from './projects.ts';
import { boardResultRuns, type ResultRun } from './run-results.ts';
import { isProjectAvailable } from '../../packages/shared/project-state.ts';

type Lane = BoardLane & { ownerId: string };
type Binding = { id: string; ref: BoardWorktree };
type Host = {
  runWithModel: <T>(owner:string, fixed:string|undefined, work:()=>Promise<T>)=>Promise<T>;
  store: Store;
  projects: ProjectService;
  session: (id: string, owner: string) => Session;
  resultFiles: (owner: string, runs: ResultRun[], verified: string[]) => string[];
  createSession: (
    owner: string,
    projectId: string,
    title: string,
    tree?: Session['worktree'],
  ) => Session;
  authorize: (owner: string, token: string) => Promise<unknown>;
  goal: (owner: string, sessionId: string) => AgentGoal | undefined;
  busy: (lane: Lane) => string | undefined;
  dispatch: (owner: string, task: BoardTask) => Promise<void>;
  stop: (owner: string, runId: string) => Promise<unknown>;
  personal?: {
    starting: (sessionId: string) => boolean;
    released: (lane: Lane) => boolean;
    check: (owner: string, task: BoardTask) => void;
    started: (owner: string, task: BoardTask, run: Run) => void;
  };
};
const input = z
  .object({
    prompt: z.string().trim().min(1).max(16000),
    workMode: z.enum(['act', 'plan', 'goal']).default('act'),
    modelId: z.enum(selectableAgentModelIds).optional(),
    skillIds: z.array(z.string().min(1).max(256)).max(8).default([]),
    assetIds: z.array(z.string().min(1).max(256)).max(8).default([]),
    referenceIds: z.array(z.uuid()).max(8).default([]),
  })
  .strict();
const name = z.string().trim().min(1).max(100);
const batch = z.array(input).max(50);
const enqueue = z
  .object({
    projectId: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    name,
    worktree: z.boolean().default(false),
    paused: z.boolean().default(false),
    tasks: batch.default([]),
  })
  .strict();
function fail(statusCode: number, message: string): never {
  throw Object.assign(Error(message), { statusCode });
}
const head = (lane: Lane) => lane.tasks.find((t) => t.status !== 'completed');
const day = (date: Date) =>
  [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');

function stats(tasks: BoardTask[]): TaskBoardData['stats'] {
  const daily = Array.from({ length: 7 }, (_, i) => {
    const date = new Date();
    date.setDate(date.getDate() + i - 6);
    return { date: day(date), count: 0 };
  });
  const counts = { pending: 0, running: 0, completed: 0, blocked: 0 };
  let duration = 0;
  for (const task of tasks) {
    counts[task.status]++;
    if (task.status !== 'completed' || !task.endedAt || !task.startedAt) continue;
    duration += Math.max(0, Date.parse(task.endedAt) - Date.parse(task.startedAt));
    const bucket = daily.find((d) => d.date === day(new Date(task.endedAt!)));
    if (bucket) bucket.count++;
  }
  return {
    ...counts,
    daily,
    todayCompleted: daily[6].count,
    averageDurationMs: counts.completed ? Math.round(duration / counts.completed) : 0,
  };
}

/** One durable ordered queue per session. Only its first unfinished item can be
 * claimed. Failed/uncertain runs require a user decision before the tail advances. */
export class TaskBoard {
  private trees: BoardWorktrees;
  private active = new Map<string, { owner: string; id: string }>();
  private starting = new Map<string, Promise<void>>();
  private model = new AsyncLocalStorage<string | undefined>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(private host: Host) {
    this.trees = new BoardWorktrees(host.projects);
    for (const lane of host.store.list<Lane>('board-lane')) this.track(lane);
  }
  get taskModelId() {
    return this.model.getStore();
  }
  pending(owner: string, sessionId: string) {
    return this.active.get(sessionId)?.owner === owner;
  }
  private unavailable(lane: Lane) {
    const project = this.host.store.get<Project>('project', lane.projectId, lane.ownerId);
    if (!project || !isProjectAvailable(project)) return '项目已归档或断开，请先恢复项目';
    // Do not decode the session transcript to populate a board overview.
    const session = this.host.store.db.prepare(
      "SELECT json_extract(data,'$.projectId') AS projectId, json_extract(data,'$.archivedAt') AS archivedAt FROM records WHERE kind='session' AND id=? AND owner=?",
    ).get(lane.sessionId, lane.ownerId);
    if (session?.projectId !== lane.projectId) return '原会话不可用，请核对泳道绑定';
    return session.archivedAt ? '会话已归档，请先恢复会话' : undefined;
  }
  private requireAvailable(lane: Lane) {
    const reason = this.unavailable(lane);
    if (reason) fail(409, reason);
  }
  bindingChanged(owner: string, projectId: string, sessionId?: string) {
    for (const lane of this.lanes(owner, projectId))
      if (!sessionId || sessionId === lane.sessionId) this.track(lane);
  }
  private track(lane: Lane) {
    const first = head(lane);
    if (first && (first.status === 'running' ||
        (!lane.paused && first.status === 'pending' && !this.unavailable(lane))))
      this.active.set(lane.sessionId, { owner: lane.ownerId, id: lane.id });
    else this.active.delete(lane.sessionId);
  }
  private save(lane: Lane) {
    this.host.store.put('board-lane', lane.ownerId, lane);
    this.track(lane);
  }
  private lane(owner: string, id: string) {
    return this.host.store.get<Lane>('board-lane', id, owner) || fail(404, '泳道不存在');
  }
  private lanes(owner: string, projectId: string) {
    return this.host.store.list<Lane>('board-lane', owner).filter((l) => l.projectId === projectId);
  }
  private find(owner: string, id: string) {
    for (const lane of this.host.store.list<Lane>('board-lane', owner)) {
      const task = lane.tasks.find((t) => t.id === id);
      if (task) return { lane, task };
    }
    return fail(404, '任务不存在');
  }
  private manual(lane: Lane) {
    if (lane.personalWorkId) fail(409, '由个人助手安排。可在个人助手里调整，也可以到任务会话直接发消息。');
  }
  /** Existing assignments continue through their own binding. A new one
   * can use an idle chat, including a previous handoff with no manual tasks. */
  canDelegateSession(owner: string, projectId: string, sessionId: string) {
    if (!this.host.personal || this.host.personal.starting(sessionId)) return false;
    const project = this.host.store.get<Project>('project', projectId, owner);
    if (!project || !isProjectAvailable(project) || (project.access ?? 'write') !== 'write') return false;
    // Check the stored identity without loading transcripts.
    const eligible = this.host.store.db.prepare(`
      SELECT 1 FROM records WHERE owner=? AND kind='session' AND id=?
        AND json_extract(data,'$.projectId')=?
        AND json_extract(data,'$.archivedAt') IS NULL
        AND json_extract(data,'$.activeRunId') IS NULL
        AND json_extract(data,'$.status') != 'running'
        AND json_extract(data,'$.browserParentId') IS NULL
        AND json_extract(data,'$.worktree') IS NULL
        AND NOT EXISTS (SELECT 1 FROM records WHERE owner=? AND kind='board-checkout' AND id=?)
    `).get(owner, sessionId, projectId, owner, sessionId);
    if (!eligible) return false;
    const goal = this.host.goal(owner, sessionId);
    if (goal && goal.status !== 'completed') return false;
    const lanes = this.host.store.db.prepare(`
      SELECT id FROM records WHERE owner=? AND kind='board-lane' AND json_extract(data,'$.sessionId')=?
    `).all(owner, sessionId);
    if (!lanes.length) return true;
    if (lanes.length !== 1) return false;
    const lane = this.lane(owner, String(lanes[0].id));
    return lane.ownerId === owner && lane.projectId === projectId && !lane.personalWorkId &&
      !lane.worktree && !lane.paused && !this.starting.has(lane.id) &&
      lane.tasks.length > 0 && !head(lane) && this.host.personal.released(lane);
  }
  /** Authorization and file preparation happen before this synchronous commit.
   * Publish the lane, session and coordinator binding as a single DB change. */
  enqueuePersonal(
    owner: string,
    args: {
      projectId: string;
      sessionId?: string;
      name: string;
      prompt: string;
      assetIds: string[];
      workMode?: 'act' | 'goal';
      work: NonNullable<BoardTask['personalWork']>;
    },
    bind: (task: BoardTask) => void,
  ) {
    if (!this.host.personal) return fail(409, '个人助手暂不可用');
    const { projectId, sessionId } = args;
    if (args.work.readOnly && args.workMode === 'goal') fail(409, '只读调研不能启动执行目标。');
    const item = input.parse({ prompt: args.prompt, assetIds: args.assetIds, workMode: args.workMode });
    const db = this.host.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const session = sessionId
        ? this.host.session(sessionId, owner)
        : this.host.createSession(owner, projectId, name.parse(args.name));
      if (session.projectId !== projectId || session.archivedAt || session.activeRunId)
        return fail(409, '原会话正在执行或已归档，请先核对会话。');
      const previous = this.lanes(owner, projectId).find((l) => l.sessionId === session.id);
      // Revalidate after async model selection, authorization and file preparation,
      // inside the same transaction that publishes the new lane.
      if (previous?.personalWorkId) {
        if (previous.personalWorkId !== args.work.id || head(previous) ||
            this.starting.has(previous.id) || this.host.personal.starting(session.id))
          return fail(409, '原会话还有其他任务或已接管。');
      } else if (sessionId && !this.canDelegateSession(owner, projectId, sessionId)) {
        return fail(409, '原会话还有其他任务或不可用，本次未派发。');
      }
      const lane: Lane = previous ?? {
        id: randomUUID(),
        ownerId: owner,
        projectId,
        sessionId: session.id,
        name: args.name,
        paused: false,
        tasks: [],
      };
      lane.personalWorkId = args.work.id;
      lane.paused = false;
      this.requireAvailable(lane);
      this.append(lane, [item]);
      const task = lane.tasks.at(-1)!;
      task.personalWork = args.work;
      this.host.store.put('board-lane', owner, lane);
      bind(task);
      db.exec('COMMIT');
      this.track(lane);
      return task;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  personalTask(
    owner: string,
    workId: string,
    binding: { laneId: string; taskId: string; sessionId: string },
  ) {
    const lane = this.host.store.get<Lane>('board-lane', binding.laneId, owner);
    if (!lane || lane.sessionId !== binding.sessionId || lane.personalWorkId !== workId) return;
    this.reconcile(lane);
    const task = lane.tasks.find((t) => t.id === binding.taskId && t.personalWork?.id === workId);
    if (task) return { task, lane };
  }
  retirePersonal(
    owner: string,
    workId: string,
    binding: { laneId: string; taskId: string; sessionId: string },
    release = false,
  ) {
    const lane = this.host.store.get<Lane>('board-lane', binding.laneId, owner);
    if (!lane || lane.sessionId !== binding.sessionId || lane.personalWorkId !== workId) return;
    this.reconcile(lane);
    const task = lane.tasks.find((t) => t.id === binding.taskId && t.personalWork?.id === workId);
    if (task?.status === 'running' && !release) fail(409, '请等待当前执行停止。');
    if (task?.status === 'pending' || task?.status === 'blocked')
      lane.tasks = lane.tasks.filter((t) => t.id !== task.id);
    if (release) {
      delete lane.personalWorkId;
      for (const t of lane.tasks) delete t.personalWork;
      if (!lane.tasks.length) {
        this.active.delete(lane.sessionId);
        this.host.store.remove('board-lane', lane.id, owner);
        return task;
      }
    }
    this.save(lane);
    return task;
  }
  personalResult(owner: string, taskId: string) {
    return this.result(owner, taskId);
  }
  // Session bindings survive removing a lane so subsequent chat never silently
  // switches from a linked checkout to the project's primary working directory.
  async withSession<T>(
    owner: string,
    sessionId: string,
    work: () => Promise<T>,
    task?: BoardTask,
  ): Promise<T> {
    const ref = this.host.store.get<Binding>('board-checkout', sessionId, owner)?.ref;
    const current = this.active.get(sessionId);
    const lane = !task && current?.owner === owner ? this.lane(owner, current.id) : undefined;
    if (lane) this.reconcile(lane);
    const first = lane && head(lane);
    const modelId = task?.modelId ?? (first?.status === 'running' ? first.modelId : undefined);
    const invoke = () => this.model.run(modelId, () => this.host.runWithModel(owner, modelId, work));
    if (!ref) return invoke();
    const project = await this.trees.resolve(owner, ref.projectId, ref.laneId, ref);
    return this.host.projects.withWorktree(owner, project, invoke);
  }
  // Called synchronously in the transaction which persists the run and message.
  started(owner: string, task: BoardTask, run: Run) {
    const lane = this.lane(owner, task.laneId);
    this.requireAvailable(lane);
    const first = head(lane);
    if (
      first?.id !== task.id ||
      first.status !== 'pending' ||
      lane.paused ||
      lane.projectId !== run.projectId ||
      lane.sessionId !== run.sessionId
    )
      fail(409, '任务顺序已变更');
    first.status = 'running';
    first.attempts++;
    first.runId = run.id;
    first.startedAt = run.startedAt;
    if (first.personalWork) {
      if (!this.host.personal) return fail(409, '个人助手未就绪。');
      this.host.personal.check(owner, first);
      this.host.personal.started(owner, first, run);
    }
    this.host.store.put('board-lane', owner, lane);
  }
  goalChanged(owner: string, sessionId: string) {
    const lane = this.host.store
      .list<Lane>('board-lane', owner)
      .find((l) => l.sessionId === sessionId);
    if (lane) this.reconcile(lane);
  }
  private outputs(owner: string, firstId: string, final: Run) {
    let runIds = [final.id];
    // A damaged receipt must not block the queue or hide the original answer.
    try {
      const runs = boardResultRuns(this.host.store, owner, firstId, final);
      runIds = runs.map(run => run.id);
      const goal = final.goalId ? this.host.store.get<AgentGoal>('agent-goal', final.goalId, owner) : undefined;
      const verified: string[] = [];
      if (goal?.status === 'completed' && goal.id === final.goalId &&
          goal.sessionId === final.sessionId && goal.projectId === final.projectId &&
          goal.lastRunId === final.id && goal.completion && goal.completion.contractHash === goal.contractHash) {
        for (const proof of goal.evidence) {
          if (proof.kind === 'file' && !proof.goalReport && proof.sha256 && proof.verifiedAt &&
              (!proof.runId || runIds.includes(proof.runId)) &&
              (!goal.completion.sourceVersion || proof.sourceVersion === goal.completion.sourceVersion))
            verified.push(proof.ref);
        }
      }
      return { runIds, files: this.host.resultFiles(owner, runs, verified) };
    } catch {
      return { runIds, files: [] };
    }
  }
  private reconcile(lane: Lane) {
    const first = head(lane);
    if (
      !first ||
      (first.status !== 'running' &&
        !(first.status === 'blocked' && first.workMode === 'goal' && first.runId))
    )
      return;
    const stored = this.host.store.get<Run>('run', first.runId!, lane.ownerId);
    const run = stored?.projectId === lane.projectId && stored.sessionId === lane.sessionId ? stored : undefined;
    if (run?.status === 'running') return;
    const goal = run?.goalId ? this.host.goal(lane.ownerId, lane.sessionId) : undefined;
    const sameGoal = goal && goal.id === run?.goalId && goal.projectId === lane.projectId && goal.sessionId === lane.sessionId;
    if (sameGoal && (goal.status === 'active' || goal.status === 'reviewing')) {
      if (first.status === 'blocked') {
        // A user can also resume a paused Goal directly in chat.
        first.status = 'running';
        delete first.error;
        delete first.endedAt;
        this.save(lane);
      }
      return;
    }
    if (first.status === 'blocked' && !(sameGoal && goal.status === 'completed')) return;
    const success = run?.goalId
      ? sameGoal && goal.status === 'completed'
      : run?.status === 'completed';
    first.status = success ? 'completed' : 'blocked';
    if (success && run) {
      delete first.error;
      const last = sameGoal && goal.lastRunId
        ? this.host.store.get<Run>('run', goal.lastRunId, lane.ownerId)
        : undefined;
      const final = last && last.goalId === run.goalId && last.sessionId === lane.sessionId &&
        last.projectId === lane.projectId && last.status === 'completed' ? last : run;
      // Avoid scanning tool history on each board refresh.
      const { files } = this.outputs(lane.ownerId, run.id, final);
      first.result = { runId: final.id, fileCount: files.length, firstFile: files[0] };
    }
    first.endedAt = (sameGoal && goal.updatedAt) || run?.endedAt || now();
    if (!success)
      first.error =
        run?.error ||
        (sameGoal && goal.reason) ||
        (run?.status === 'cancelled'
          ? '已停止，后续任务等待处理'
          : '任务未完成，请检查会话后重试或移除');
    this.save(lane);
  }
  private snapshot(owner: string, projectId: string): TaskBoardData {
    this.host.projects.get(projectId, owner);
    const lanes = this.lanes(owner, projectId).map((lane) => {
      this.reconcile(lane);
      const { ownerId, ...visible } = lane;
      const unavailable = this.unavailable(lane);
      if (unavailable) {
        visible.unavailable = true;
        visible.waitingReason = unavailable;
      } else if (!lane.paused && head(lane)?.status === 'pending')
        visible.waitingReason = this.starting.has(lane.id) ? '正在启动' : this.host.busy(lane);
      return visible;
    });
    return { projectId, lanes, stats: stats(lanes.flatMap((l) => l.tasks)) };
  }
  private result(owner: string, id: string): BoardResult {
    const { lane, task } = this.find(owner, id);
    const runId = task.result?.runId ?? task.runId;
    if (task.status !== 'completed' || !runId) fail(409, '任务尚未完成');
    const run = this.host.store.get<Run>('run', runId, owner);
    if (!run || run.projectId !== lane.projectId || run.sessionId !== lane.sessionId)
      fail(404, '找不到这次运行，请打开原会话');
    const session = this.host.session(lane.sessionId, owner);
    if (session.projectId !== lane.projectId) fail(409, '任务与会话不匹配');
    const answer = session.messages.findLast(m => m.role === 'assistant' && m.runId === runId);
    return {
      runId,
      messageId: answer?.id,
      text: answer?.text || run.text,
      mode: run.mode,
      ...this.outputs(owner, task.runId ?? runId, run),
    };
  }
  private async launch(lane: Lane, task: BoardTask) {
    try {
      if (task.personalWork) {
        if (!this.host.personal) return fail(409, '个人助手未就绪。');
        this.host.personal.check(lane.ownerId, task);
      }
      await this.host.dispatch(lane.ownerId, task);
    } catch (error) {
      if (this.closed || (error as { code?: string }).code === 'PROJECT_CAPACITY_WAIT') return;
      const latest = this.host.store.get<Lane>('board-lane', lane.id, lane.ownerId);
      if (!latest) return;
      const first = head(latest);
      if (first?.id !== task.id || first.status !== 'pending') return;
      // Archival can race the preflight. No run was committed. Only a pending
      // task may resume on restoration, never an uncertain or stopped run.
      if (this.unavailable(latest)) return this.track(latest);
      first.status = 'blocked';
      first.attempts++;
      first.endedAt = now();
      first.error = error instanceof Error ? error.message : '任务启动失败';
      this.save(latest);
    }
  }
  private pump(app: FastifyInstance) {
    for (const { owner, id } of this.active.values()) {
      if (this.closed || this.starting.has(id)) continue;
      try {
        const lane = this.lane(owner, id);
        this.reconcile(lane);
        const first = head(lane);
        if (lane.paused || first?.status !== 'pending' || this.host.busy(lane)) continue;
        // Never await a provider, project or checkout on another lane's path.
        this.starting.set(
          id,
          this.launch(lane, first)
            .catch((error) => app.log.error(error))
            .finally(() => this.starting.delete(id)),
        );
      } catch (error) {
        app.log.error(error);
      }
    }
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled(this.starting.values());
  }
  private append(lane: Lane, tasks: BoardTaskInput[]) {
    for (const task of tasks) {
      lane.tasks.push({
        workMode: 'act',
        skillIds: [],
        assetIds: [],
        referenceIds: [],
        ...task,
        id: randomUUID(),
        laneId: lane.id,
        projectId: lane.projectId,
        sessionId: lane.sessionId,
        status: 'pending',
        attempts: 0,
        createdAt: now(),
      });
    }
  }
  private async create(owner: string, token: string, data: z.output<typeof enqueue>) {
    if (data.sessionId && data.worktree) fail(400, '独立工作树需要新建会话');
    await this.host.projects.requireAccess(data.projectId, owner);
    if (data.tasks.length) await this.host.authorize(owner, token);
    const id = randomUUID();
    const tree = data.worktree ? await this.trees.create(owner, data.projectId, id) : undefined;
    const store = this.host.store;
    try {
      store.db.exec('BEGIN IMMEDIATE');
      const session = data.sessionId
        ? this.host.session(data.sessionId, owner)
        : this.host.createSession(
            owner,
            data.projectId,
            data.name,
            tree && { branch: tree.branch, path: tree.root },
          );
      if (session.projectId !== data.projectId) fail(400, '会话不属于当前项目');
      if (session.archivedAt) fail(409, '会话已归档，请先恢复会话');
      if (this.lanes(owner, data.projectId).some((l) => l.sessionId === session.id))
        fail(409, '此会话已有泳道，请直接追加任务');
      if (tree) store.put<Binding>('board-checkout', owner, { id: session.id, ref: tree });
      const ref = tree || store.get<Binding>('board-checkout', session.id, owner)?.ref;
      const lane: Lane = {
        id,
        ownerId: owner,
        projectId: data.projectId,
        name: data.name,
        paused: data.paused,
        sessionId: session.id,
        tasks: [],
        worktree: ref && { branch: ref.branch, path: ref.root },
      };
      this.requireAvailable(lane);
      this.append(lane, data.tasks);
      store.put('board-lane', owner, lane);
      store.db.exec('COMMIT');
      this.track(lane);
    } catch (error) {
      if (store.db.isTransaction) store.db.exec('ROLLBACK');
      if (tree) await this.trees.cleanupFailedCreation(tree);
      throw error;
    }
    return this.snapshot(owner, data.projectId);
  }
  routes(
    app: FastifyInstance,
    user: (req: FastifyRequest) => string,
    token: (req: FastifyRequest) => string,
  ) {
    type WithId = { Params: { id: string } };
    app.get<WithId>('/local/board/tasks/:id/result', req => this.result(user(req), req.params.id));
    app.get('/local/board', (req) =>
      this.snapshot(
        user(req),
        z.object({ projectId: z.string().min(1) }).parse(req.query).projectId,
      ),
    );
    const batchOptions = { bodyLimit: 4 * 1024 * 1024 };
    app.post('/local/board/lanes', batchOptions, (req) =>
      this.create(user(req), token(req), enqueue.parse(req.body)),
    );
    app.post<WithId>('/local/board/lanes/:id/tasks', batchOptions, async (req) => {
      const owner = user(req);
      const { tasks } = z
        .object({ tasks: batch.min(1) })
        .strict()
        .parse(req.body);
      const target = this.lane(owner, req.params.id);
      this.manual(target);
      this.requireAvailable(target);
      await this.host.authorize(owner, token(req));
      const lane = this.lane(owner, req.params.id);
      this.manual(lane);
      this.requireAvailable(lane);
      this.append(lane, tasks);
      this.save(lane);
      return this.snapshot(owner, lane.projectId);
    });
    app.patch<WithId>('/local/board/lanes/:id', async (req) => {
      const owner = user(req);
      const patch = z
        .object({ paused: z.boolean().optional(), name: name.optional() })
        .strict()
        .parse(req.body);
      if (patch.paused === false) {
        const target = this.lane(owner, req.params.id);
        this.requireAvailable(target);
        if (head(target)) await this.host.authorize(owner, token(req));
      }
      const lane = this.lane(owner, req.params.id);
      this.manual(lane);
      if (patch.paused === false) this.requireAvailable(lane);
      if (patch.paused && this.starting.has(lane.id)) fail(409, '任务正在启动，请稍后再暂停');
      this.save({ ...lane, ...patch });
      return this.snapshot(owner, lane.projectId);
    });
    app.delete<WithId>('/local/board/lanes/:id', (req) => {
      const owner = user(req);
      const lane = this.lane(owner, req.params.id);
      this.reconcile(lane);
      this.manual(lane);
      if (head(lane)) fail(409, '请先完成或移除未完成的任务');
      this.host.store.remove('board-lane', lane.id, owner);
      this.active.delete(lane.sessionId);
      return this.snapshot(owner, lane.projectId);
    });
    app.delete<WithId>('/local/board/tasks/:id', (req) => {
      const owner = user(req);
      const { lane, task } = this.find(owner, req.params.id);
      this.manual(lane);
      this.reconcile(lane);
      this.mutable(lane, task);
      lane.tasks.splice(lane.tasks.indexOf(task), 1);
      this.save(lane);
      return this.snapshot(owner, lane.projectId);
    });
    app.patch<WithId>('/local/board/tasks/:id', async (req) => {
      const owner = user(req);
      const patch = z
        .object({ action: z.enum(['up', 'down', 'retry', 'stop', 'edit']), task: input.optional() })
        .strict()
        .parse(req.body);
      if (patch.action === 'retry') {
        this.requireAvailable(this.find(owner, req.params.id).lane);
        await this.host.authorize(owner, token(req));
      }
      const { lane, task } = this.find(owner, req.params.id);
      this.manual(lane);
      this.reconcile(lane);
      if (patch.action === 'stop') {
        if (task.status !== 'running') fail(409, '任务未在执行');
        const run = this.host.store.get<Run>('run', task.runId!, owner);
        const goal = run?.goalId && this.host.goal(owner, lane.sessionId);
        await this.host.stop(
          owner,
          (goal && goal.id === run?.goalId && goal.currentRunId) || task.runId!,
        );
        return this.snapshot(owner, lane.projectId);
      }
      this.mutable(lane, task);
      if (patch.action === 'retry') {
        this.requireAvailable(lane);
        if (task.status !== 'blocked') fail(409, '只有中断的任务可以重试');
        Object.assign(task, {
          status: 'pending',
          error: undefined,
          runId: undefined,
          startedAt: undefined,
          endedAt: undefined,
        });
      } else if (patch.action === 'edit') {
        if (!patch.task) fail(400, '请提供任务内容');
        Object.assign(task, { modelId: undefined }, patch.task);
      } else {
        const i = lane.tasks.indexOf(task);
        const j = i + (patch.action === 'up' ? -1 : 1);
        const other = lane.tasks[j];
        if (task.status !== 'pending' || other?.status !== 'pending')
          fail(409, '只能调整待执行任务的顺序');
        this.mutable(lane, other);
        [lane.tasks[i], lane.tasks[j]] = [other, task];
      }
      this.save(lane);
      return this.snapshot(owner, lane.projectId);
    });
    this.timer = setInterval(() => this.pump(app), 400);
    this.timer.unref();
  }
  private mutable(lane: Lane, task: BoardTask) {
    if (
      task.status === 'running' ||
      task.status === 'completed' ||
      (head(lane) === task && this.starting.has(lane.id))
    )
      fail(409, '任务已启动，不能修改');
  }
}
