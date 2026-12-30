import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  CalendarCheck2,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Clock3,
  Folder,
  GitBranch,
  Kanban,
  Layers,
  ListOrdered,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Square,
  Timer,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import type { BoardLane, BoardTask, TaskBoardData } from '../../../../packages/shared/task-board';
import type { Project, SessionView } from '../../../../packages/shared/types';
import { api } from '../api';
import { Empty, Modal, Spinner } from '../components/UI';
import { ToolTabs } from '../components/ToolTabs';
import { useWorkspace } from '../context';
import { BoardComposer, modeLabels } from './BoardComposer';
import { BoardResultButton, BoardResultPanel } from './BoardResult';
import { Schedules } from './Schedules';
import './task-board.css';

type Dialog =
  | { kind: 'compose'; laneId?: string; taskId?: string; newLane?: boolean }
  | { kind: 'manage'; laneId: string }
  | { kind: 'detail' | 'result' | 'stop' | 'remove'; laneId: string; taskId: string };

const columns = [
  { status: 'pending', title: '待执行', Icon: CircleDashed },
  { status: 'running', title: '执行中', Icon: LoaderCircle },
  { status: 'completed', title: '已完成', Icon: CircleCheck },
] as const;

function duration(ms: number) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs >= 3600)
    return Math.floor(secs / 3600) + ' 小时 ' + Math.floor((secs % 3600) / 60) + ' 分';
  if (secs >= 60) return Math.floor(secs / 60) + ' 分 ' + (secs % 60) + ' 秒';
  return secs === 0 && ms > 0 ? '不到 1 秒' : secs + ' 秒';
}

function elapsed(task: BoardTask) {
  if (!task.startedAt) return '—';
  return duration(
    (task.endedAt ? Date.parse(task.endedAt) : Date.now()) - Date.parse(task.startedAt),
  );
}

function time(iso?: string, full = false) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', {
    year: full ? 'numeric' : undefined,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: full ? '2-digit' : undefined,
    hour12: false,
  });
}

function Summary({ stats }: { stats: TaskBoardData['stats'] }) {
  const [expanded, setExpanded] = useState(false);
  const days = stats.daily.slice(-7);
  const max = Math.max(1, ...days.map((day) => day.count));
  return (
    <>
      <div className="tb-summary" aria-label="项目统计">
        <div>
          <CalendarCheck2 size={15} />
          今日完成<strong>{stats.todayCompleted}</strong>
        </div>
        <div>
          <CircleCheck size={15} />
          累计完成<strong>{stats.completed}</strong>
        </div>
        <div>
          <Timer size={15} />
          平均用时<strong>{stats.completed ? duration(stats.averageDurationMs) : '—'}</strong>
        </div>
        {days.length > 0 && (
          <button
            className="tb-activity"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            近 7 天
            <span
              className="tb-bars"
              role="img"
              aria-label={days.map((d) => d.date + ' 完成 ' + d.count + ' 项').join('，')}
            >
              {days.map((d) => (
                <span key={d.date} data-tooltip={d.date + ' 完成 ' + d.count + ' 项'}>
                  <i
                    style={{
                      height: Math.max(2, (24 * d.count) / max),
                      opacity: d.count ? 1 : 0.25,
                    }}
                  />
                </span>
              ))}
            </span>
            <ChevronDown size={13} />
          </button>
        )}
      </div>
      {expanded && (
        <div className="tb-week" aria-label="每日完成数">
          {days.map((d) => (
            <div key={d.date}>
              <span>{d.date.slice(5).replace('-', '/')}</span>
              <strong>{d.count} 项</strong>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function IconAction({
  label,
  icon: Icon,
  disabled,
  onClick,
}: {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className="icon-button"
      data-tooltip={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={15} />
    </button>
  );
}

function LaneRow({
  lane,
  busy,
  show,
  update,
}: {
  lane: BoardLane;
  busy: boolean;
  show: (dialog: Dialog) => void;
  update: (path: string, body: unknown) => void;
}) {
  const w = useWorkspace();
  const [collapsed, setCollapsed] = useState(
    () => !!lane.personalWorkId && lane.tasks.every((task) => task.status === 'completed'),
  );
  const openAssignment = () => w.openPersonalMessage?.({ sessionId: lane.sessionId });
  const session = w.local.sessions.find((session) => session.id === lane.sessionId);
  const pending = lane.tasks.filter((t) => t.status === 'pending' || t.status === 'blocked');
  const running = lane.tasks.filter((t) => t.status === 'running');
  const completed = lane.tasks.filter((t) => t.status === 'completed').reverse();
  const groups = { pending, running, completed };
  const append = () => show({ kind: 'compose', laneId: lane.id });
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="tb-lane" aria-label={lane.name}>
      <header>
        <button
          className="tb-lane-heading"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
          <strong data-tooltip={lane.name}>{lane.name}</strong>
          <small>
            {completed.length} / {lane.tasks.length}
          </small>
        </button>
        {lane.worktree && (
          <span
            className="tb-branch"
            data-tooltip={lane.worktree.branch + '\n' + lane.worktree.path}
          >
            <GitBranch size={13} /> <span>{lane.worktree.branch}</span>
          </span>
        )}
        {lane.paused && <span className="tb-paused">已暂停</span>}
        <div className="tb-actions">
          <button
            className="tb-quiet"
            data-tooltip={session?.title ?? '打开泳道会话'}
            onClick={() => w.openSession(lane.sessionId)}
          >
            <MessageSquare size={14} /> 会话
          </button>
          {lane.personalWorkId ? (
            <button type="button" className="tb-quiet" onClick={openAssignment}>个人助手委托</button>
          ) : <>
          <IconAction
            icon={lane.paused ? Play : Pause}
            label={lane.paused ? '继续分发' : '暂停分发'}
            disabled={busy || (lane.paused && lane.unavailable)}
            onClick={() => update('/lanes/' + lane.id, { paused: !lane.paused })}
          />
          <IconAction
            icon={MoreHorizontal}
            label="管理泳道"
            onClick={() => show({ kind: 'manage', laneId: lane.id })}
          />
          <button className="tb-quiet tb-add" onClick={append} disabled={lane.unavailable}>
            <Plus size={15} />
            添加任务
          </button>
          </>}
        </div>
      </header>
      {lane.waitingReason && (
        <p className="tb-reason">
          <AlertCircle size={13} />
          {lane.waitingReason}
        </p>
      )}
      {!collapsed && (
        <div className="tb-grid">
          {columns.map(({ status, title }) => {
            const items = groups[status];
            const visible = !expanded && status !== 'running' ? items.slice(0, 3) : items;
            return (
              <div className={'tb-cell tb-' + status} key={status} aria-label={title}>
                <div className="tb-mobile-title">
                  {title} · {items.length}
                </div>
                {!items.length &&
                  (status === 'pending' && !lane.personalWorkId && !lane.unavailable ? (
                    <button className="tb-blank tb-quiet" onClick={append}>
                      <Plus size={14} />
                      添加任务
                    </button>
                  ) : (
                    <div className="tb-blank">
                      {status === 'running' ? '暂无执行中的任务' : status === 'pending' ? '暂无排队中的任务' : '暂无已完成的任务'}
                    </div>
                  ))}
                {visible.map((task, i) => {
                  const blocked = task.status === 'blocked';
                  const path = '/tasks/' + task.id;
                  const target = { laneId: lane.id, taskId: task.id };
                  const model = w.cloud.agentModelRouting?.availableModels.find(
                    (m) => m.modelId === task.modelId,
                  );
                  return (
                    <article key={task.id} className={'tb-card tb-' + task.status}>
                      <button
                        className="tb-body"
                        onClick={() => show({ kind: 'detail', ...target })}
                      >
                        <span className="tb-card-meta">
                          {blocked ? (
                            <b>
                              <AlertCircle size={13} />
                              需处理
                            </b>
                          ) : status === 'pending' ? (
                            <b>#{String(i + 1).padStart(2, '0')}</b>
                          ) : status === 'running' ? (
                            <b>
                              <LoaderCircle className="spin" size={13} />
                              执行中
                            </b>
                          ) : (
                            <b>
                              <CircleCheck size={13} />
                              已完成
                            </b>
                          )}
                          {status === 'completed' ? (
                            <MoreHorizontal size={16} aria-label="任务详情" />
                          ) : (
                            <>
                              <span>{modeLabels[task.workMode]}</span>
                              <span>{model?.label || task.modelId || '默认模型'}</span>
                            </>
                          )}
                        </span>
                        <span className="tb-prompt">{task.prompt}</span>
                        {blocked && task.error && <span className="tb-failure">{task.error}</span>}
                        {status !== 'completed' && (task.assetIds.length > 0 || task.skillIds.length > 0) && (
                          <span className="tb-tags">
                            {task.skillIds.map((id) => (
                              <span key={id}>{w.skills.find((s) => s.id === id)?.name ?? id}</span>
                            ))}
                            {task.assetIds.length > 0 && <span>{task.assetIds.length} 份资料</span>}
                          </span>
                        )}
                      </button>
                      <div className="tb-card-footer">
                        {status === 'completed' ? (
                          <BoardResultButton task={task} open={() => show({ kind: 'result', ...target })} />
                        ) : blocked && !lane.personalWorkId ? (
                          <button
                            className="tb-quiet"
                            disabled={busy || lane.unavailable}
                            onClick={() => update(path, { action: 'retry' })}
                          >
                            <RotateCcw size={13} />
                            重试
                          </button>
                        ) : status === 'pending' ? (
                          <span>{blocked ? '需要处理' : lane.paused ? '等待恢复' : '排队中'}</span>
                        ) : (
                          <span
                            data-tooltip={
                              '开始 ' +
                              time(task.startedAt, true) +
                              (task.endedAt ? '\n结束 ' + time(task.endedAt, true) : '')
                            }
                          >
                            <Clock3 size={12} />
                            {elapsed(task)}
                          </span>
                        )}
                        {lane.personalWorkId && status !== 'completed' ? (
                          <button type="button" className="tb-quiet" onClick={openAssignment}>管理委托</button>
                        ) : status === 'pending' ? (
                          <div className="tb-actions">
                            {!blocked && (
                              <>
                                <IconAction
                                  icon={ArrowUp}
                                  label="上移"
                                  disabled={busy || pending[i - 1]?.status !== 'pending'}
                                  onClick={() => update(path, { action: 'up' })}
                                />
                                <IconAction
                                  icon={ArrowDown}
                                  label="下移"
                                  disabled={busy || pending[i + 1]?.status !== 'pending'}
                                  onClick={() => update(path, { action: 'down' })}
                                />
                              </>
                            )}
                            <IconAction
                              icon={Pencil}
                              label="编辑任务"
                              onClick={() => show({ kind: 'compose', ...target })}
                            />
                            <IconAction
                              icon={Trash2}
                              label="移除任务"
                              onClick={() => show({ kind: 'remove', ...target })}
                            />
                          </div>
                        ) : status === 'running' ? (
                          <button
                            className="tb-quiet"
                            disabled={busy}
                            onClick={() => show({ kind: 'stop', ...target })}
                          >
                            <Square size={11} />
                            停止
                          </button>
                        ) : (
                          <span data-tooltip={time(task.endedAt, true)}>{time(task.endedAt)}</span>
                        )}
                      </div>
                    </article>
                  );
                })}
                {items.length > visible.length && (
                  <button className="tb-quiet tb-more" onClick={() => setExpanded(true)}>
                    <ChevronDown size={14} />
                    展开另外 {items.length - visible.length} 项
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {!collapsed && expanded && (
        <button className="tb-quiet tb-more" onClick={() => setExpanded(false)}>
          收起任务
        </button>
      )}
    </section>
  );
}

function TaskDetail({
  task,
  lane,
  close,
}: {
  task: BoardTask;
  lane: BoardLane;
  close: () => void;
}) {
  const w = useWorkspace();
  const [opening, setOpening] = useState(false);
  async function open() {
    setOpening(true);
    const session = task.runId
      ? await api<SessionView>('/local/sessions/' + lane.sessionId).catch(() => undefined)
      : undefined;
    const message = session?.messages.find((m) => m.runId === task.runId && m.role === 'user');
    w.openSession(lane.sessionId, message?.id);
  }
  return (
    <Modal title="任务详情" description={lane.name} onClose={close}>
      <p className="tb-full">{task.prompt}</p>
      {task.error && <p className="tb-failure">{task.error}</p>}
      <dl className="tb-details">
        <dt>状态</dt>
        <dd>{columns.find((c) => c.status === task.status)?.title ?? '需处理'}</dd>
        <dt>模式</dt>
        <dd>{modeLabels[task.workMode]}</dd>
        <dt>模型</dt>
        <dd>
          {w.cloud.agentModelRouting?.availableModels.find((m) => m.modelId === task.modelId)
            ?.label ||
            task.modelId ||
            '跟随账号设置'}
        </dd>
        <dt>技能</dt>
        <dd>
          {task.skillIds.map((id) => w.skills.find((s) => s.id === id)?.name || id).join('、') ||
            '—'}
        </dd>
        <dt>资料</dt>
        <dd>
          {task.assetIds
            .map((id) => w.cloud.assets.find((s) => s.id === id)?.name || id)
            .join('、') || '—'}
        </dd>
        <dt>创建时间</dt>
        <dd>{time(task.createdAt, true)}</dd>
        <dt>开始时间</dt>
        <dd>{time(task.startedAt, true)}</dd>
        <dt>结束时间</dt>
        <dd>{time(task.endedAt, true)}</dd>
        <dt>执行耗时</dt>
        <dd>{elapsed(task)}</dd>
        <dt>执行次数</dt>
        <dd>{task.attempts}</dd>
      </dl>
      <footer>
        <button className="button secondary" onClick={close}>
          关闭
        </button>
        <button className="button primary" disabled={opening} onClick={() => void open()}>
          打开会话
          <ArrowUpRight size={15} />
        </button>
      </footer>
    </Modal>
  );
}

function ProjectBoard({
  project,
  projects,
  switchProject,
}: {
  project: Project;
  projects: Project[];
  switchProject: (id: string) => void;
}) {
  const w = useWorkspace();
  const [board, setBoard] = useState<TaskBoardData>();
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<Dialog>();
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState(false);
  const inflight = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const reload = useCallback(async () => {
    if (writing.current || inflight.current) return;
    const request = new AbortController();
    inflight.current = request;
    try {
      const next = await api<TaskBoardData>(
        '/local/board?projectId=' + encodeURIComponent(project.id),
        { signal: request.signal },
      );
      if (!request.signal.aborted) {
        setBoard(next);
        setLoadError('');
      }
    } catch (e) {
      if (!request.signal.aborted) setLoadError(e instanceof Error ? e.message : '看板加载失败');
    } finally {
      if (inflight.current === request) inflight.current = null;
    }
  }, [project.id]);
  useEffect(() => {
    const update = () => {
      if (!document.hidden) void reload();
    };
    void reload();
    const timer = window.setInterval(update, 2500);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      inflight.current?.abort();
      inflight.current = null;
    };
  }, [reload]);

  const close = useCallback(() => {
    if (!writing.current) {
      setDialog(undefined);
      setError('');
    }
  }, []);
  function show(next: Dialog) {
    if (writing.current) return;
    setError('');
    if (next.kind === 'manage') {
      setName(board?.lanes.find((l) => l.id === next.laneId)?.name ?? '');
      setDeleting(false);
    }
    setDialog(next);
  }
  async function save(method: 'PATCH' | 'POST' | 'DELETE', path: string, data?: unknown) {
    if (writing.current) return;
    writing.current = true;
    inflight.current?.abort();
    inflight.current = null;
    setBusy(true);
    setError('');
    try {
      const next = await api<TaskBoardData>('/local/board' + path, {
        method,
        body: JSON.stringify(data),
      });
      setBoard(next);
      setLoadError('');
      setDialog(undefined);
      if (method === 'POST') void w.refresh().catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试');
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }
  const lane = board?.lanes.find((l) => l.id === dialog?.laneId);
  const task =
    dialog && 'taskId' in dialog ? lane?.tasks.find((t) => t.id === dialog.taskId) : undefined;
  const missing =
    dialog && ((dialog.laneId && !lane) || ('taskId' in dialog && dialog.taskId && !task));
  const hasUnfinished = lane?.tasks.some((t) => t.status !== 'completed');
  const newTask = () =>
    show({ kind: 'compose', laneId: board?.lanes.find((l) => !l.personalWorkId && !l.unavailable)?.id });
  const issue = error && (
    <p className="tb-failure" role="alert">
      {error}
    </p>
  );
  return (
    <div className="page-scroll tb-page">
      <div className="tb-wrap">
        <header className="tb-toolbar">
          <label className="tb-project">
            <Folder size={15} />
            <span>{project.name}</span>
            <ChevronDown size={14} />
            <select
              aria-label="切换项目"
              value={project.id}
              disabled={busy}
              onChange={(e) => switchProject(e.target.value)}
            >
              {projects.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <div className="tb-controls">
            <button
              className="button secondary"
              disabled={!board || busy}
              data-tooltip="不同泳道的任务可并行执行"
              onClick={() => show({ kind: 'compose', newLane: true })}
            >
              <Layers size={15} />
              新建泳道
            </button>
            {!!board?.lanes.length && (
              <button className="button primary" disabled={busy} onClick={newTask}>
                <Plus size={16} />
                新建任务
              </button>
            )}
          </div>
        </header>
        {loadError && (
          <div className="tb-reason" role="alert">
            {loadError}
            <button className="text-button" onClick={() => void reload()}>
              重新加载
            </button>
          </div>
        )}
        {!dialog && issue}
        {!board && !loadError && (
          <div className="tb-center">
            <Spinner />
          </div>
        )}
        {board &&
          (board.lanes.length ? (
            <>
              <Summary stats={board.stats} />
              <div className="tb-grid tb-head">
                {columns.map(({ status, title, Icon }) => (
                  <div key={status} className={'tb-' + status}>
                    <Icon size={16} />
                    {title}
                    <span>
                      {board.stats[status] + (status === 'pending' ? board.stats.blocked : 0)}
                    </span>
                    {status === 'pending' && board.stats.blocked > 0 && (
                      <small>{board.stats.blocked} 项需处理</small>
                    )}
                  </div>
                ))}
              </div>
              {board.lanes.map((l) => (
                <LaneRow
                  key={l.id}
                  lane={l}
                  busy={busy}
                  show={show}
                  update={(path, body) => void save('PATCH', path, body)}
                />
              ))}
            </>
          ) : (
            <div className="tb-start">
              <div className="tb-diagram" aria-hidden="true">
                <div>
                  <ListOrdered size={17} />
                  <i />
                  <i />
                </div>
                <div>
                  <MessageSquare size={17} />
                  <i />
                  <i />
                </div>
                <div>
                  <CircleCheck size={17} />
                  <i />
                  <i />
                </div>
              </div>
              <h2>安排一批任务</h2>
              <p className="tb-start-tip">同一泳道依次执行，不同泳道可并行。</p>
              <button className="button primary" disabled={busy} onClick={newTask}>
                <Plus size={16} />
                新建任务
              </button>
            </div>
          ))}
      </div>
      {missing ? (
        <Modal title="看板已更新" onClose={close}>
          <p className="tb-full">该泳道或任务已移除。</p>
        </Modal>
      ) : board && dialog?.kind === 'compose' ? (
        <BoardComposer
          project={project}
          board={board}
          newLane={dialog.newLane}
          lane={lane}
          task={task}
          busy={busy}
          error={error}
          close={close}
          save={save}
        />
      ) : lane && dialog?.kind === 'manage' ? (
        <Modal title="管理泳道" description={project.name} onClose={close}>
          <label>
            泳道名称
            <input
              value={name}
              maxLength={100}
              disabled={busy || deleting}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <dl className="tb-details">
            <dt>绑定会话</dt>
            <dd>
              {w.local.sessions.find((s) => s.id === lane.sessionId)?.title ?? lane.sessionId}
            </dd>
            <dt>工作目录</dt>
            <dd>{lane.worktree?.path ?? project.root}</dd>
            {lane.worktree && (
              <>
                <dt>分支</dt>
                <dd>{lane.worktree.branch}</dd>
              </>
            )}
          </dl>
          {hasUnfinished && <p className="tb-note">所有任务完成或移除后，才能删除泳道。</p>}
          {deleting && (
            <p className="tb-failure">
              确认删除此泳道及看板中的任务记录？已有会话和工作文件将保留。
            </p>
          )}
          {issue}
          <footer>
            {!deleting && (
              <button
                className="button danger-quiet"
                disabled={busy || hasUnfinished}
                onClick={() => setDeleting(true)}
              >
                删除泳道
              </button>
            )}
            <button className="button secondary" onClick={close} disabled={busy}>
              取消
            </button>
            {deleting ? (
              <button
                className="button danger"
                disabled={busy}
                onClick={() => void save('DELETE', '/lanes/' + lane.id)}
              >
                确认删除
              </button>
            ) : (
              <button
                className="button primary"
                disabled={busy || !name.trim() || name.trim() === lane.name}
                onClick={() => void save('PATCH', '/lanes/' + lane.id, { name: name.trim() })}
              >
                保存
              </button>
            )}
          </footer>
        </Modal>
      ) : lane && task && dialog?.kind === 'result' ? (
        <BoardResultPanel key={task.id} task={task} lane={lane} close={close} />
      ) : lane && task && dialog?.kind === 'detail' ? (
        <TaskDetail task={task} lane={lane} close={close} />
      ) : (
        task &&
        (dialog?.kind === 'stop' || dialog?.kind === 'remove') && (
          <Modal title={dialog.kind === 'stop' ? '停止任务' : '移除任务'} onClose={close}>
            <p className="tb-full">{task.prompt}</p>
            <p className="tb-note">
              {dialog.kind === 'stop'
                ? '停止后，后续任务会等待你重试或移除当前任务。'
                : '任务将从队列中删除。泳道未暂停时，下一项会自动开始。'}
            </p>
            {issue}
            <footer>
              <button className="button secondary" onClick={close} disabled={busy}>
                取消
              </button>
              <button
                className="button danger"
                disabled={busy}
                onClick={() =>
                  void (dialog.kind === 'stop'
                    ? save('PATCH', '/tasks/' + task.id, { action: 'stop' })
                    : save('DELETE', '/tasks/' + task.id))
                }
              >
                {dialog.kind === 'stop' ? '确认停止' : '确认移除'}
              </button>
            </footer>
          </Modal>
        )
      )}
    </div>
  );
}

const taskSections = [
  { id: 'task-board', label: '批量任务', icon: Kanban },
  { id: 'schedules', label: '定时任务', icon: Clock3 },
] as const;

export function TaskBoard() {
  const w = useWorkspace();
  const [id, setId] = useState(w.session?.projectId);
  const projects = w.local.projects.filter(
    (p) => p.status !== 'archived' && p.access !== 'revoked',
  );
  const project = projects.find((p) => p.id === id) ?? projects[0];
  return (
    <section className="tool-center task-center" aria-label="任务">
      <ToolTabs
        label="任务类型"
        items={taskSections}
        variant="segment"
        selected={w.page === 'schedules' ? 'schedules' : 'task-board'}
        onSelect={(page) => w.setPage(page)}
      >
        {w.page === 'schedules' ? (
          <Schedules defaultProjectId={project?.id} />
        ) : project ? (
          <ProjectBoard key={project.id} project={project} projects={projects} switchProject={setId} />
        ) : (
          <div className="page-scroll tb-center">
            <Empty
              icon={<Folder size={24} />}
              title="先选择一个项目"
              description="创建或导入项目后，就可以为它分发任务。"
              action={
                <button className="button primary" onClick={() => w.setPage('projects')}>
                  项目管理
                </button>
              }
            />
          </div>
        )}
      </ToolTabs>
    </section>
  );
}
