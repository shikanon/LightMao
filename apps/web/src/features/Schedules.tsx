import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Clock3,
  ArrowLeft,
  History,
  Folders,
  Plus,
  Play,
  MoreHorizontal,
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  FileCode2,
  FolderSearch,
  FileText,
} from 'lucide-react';
import { useWorkspace } from '../context';
import { api, post, patch } from '../api';
import { Toggle, Modal, Status, formatTime, Empty } from '../components/UI';
import { nextOccurrence } from '../../../../packages/shared/scheduler';
import { isProjectAvailable } from '../../../../packages/shared/project-state';
import type { Schedule, Run, SessionView, TaskOccurrence } from '../../../../packages/shared/types';
import './schedule-editor.css';

function scheduleTime(iso: string, timeZone: string) {
  return new Date(iso).toLocaleString('zh-CN', {
    timeZone,
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

function ScheduleFields({
  editor,
  active,
  busy,
  authorize,
}: {
  editor: Partial<Schedule>;
  active: Partial<Schedule>;
  busy: boolean;
  authorize: (id: string, enabled: boolean, revision?: number) => void;
}) {
  const w = useWorkspace();
  const projects = w.local.projects.filter(isProjectAvailable);
  const [projectId, setProjectId] = useState(
    editor.projectId || w.session?.projectId || projects[0]?.id || '',
  );
  const unavailable = !projects.some((p) => p.id === projectId);
  const keepBinding = !!editor.id && projectId === editor.projectId;
  const [frequency, setFrequency] = useState(editor.frequency ?? 'daily');
  const [time, setTime] = useState(editor.time ?? '09:00');
  const [interval, setIntervalText] = useState(String(editor.intervalMinutes ?? 60));
  const [timezone, setTimezone] = useState(editor.timezone ?? 'Asia/Shanghai');
  const rules = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const keepRulesVisible = () => {
      const node = rules.current;
      if (node?.open && node.contains(document.activeElement)) {
        node.scrollIntoView({ block: 'nearest' });
      }
    };
    window.addEventListener('resize', keepRulesVisible);
    return () => window.removeEventListener('resize', keepRulesVisible);
  }, []);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const timer = window.setTimeout(refresh, 60000 - (Date.now() % 60000));
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [now]);
  const next = useMemo(() => {
    const intervalMinutes = Number(interval);
    if (frequency === 'daily' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return '请选择运行时间';
    if (
      frequency === 'interval' &&
      (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 43200)
    )
      return '请输入 1 至 43200 之间的整数分钟';
    if (editor.mode === 'demo') return '已停用';
    if (active.authorization === 'required') return '自动运行已暂停';
    if (active.enabled === false) return '已暂停，保存后仍不自动运行';
    const at = nextOccurrence({ frequency, time, intervalMinutes, timezone }, new Date(now));
    return (
      '下次运行' +
      (frequency === 'interval' ? '约在 ' : ' ') +
      scheduleTime(at, timezone) +
      ' · ' +
      timezone
    );
  }, [editor.mode, active.enabled, active.authorization, frequency, time, interval, timezone, now]);
  const zones = new Set(['Asia/Shanghai', 'UTC', 'America/New_York', editor.timezone || timezone]);
  return (
    <>
      <div className="schedule-fields">
        <label>
          任务名称
          <input
            data-initial-focus
            name="name"
            required
            maxLength={80}
            defaultValue={editor.name}
            placeholder="例如：每日项目检查"
          />
        </label>
        <label>
          交给 Agent 的任务
          <textarea
            name="prompt"
            required
            rows={2}
            maxLength={10000}
            defaultValue={editor.prompt}
            placeholder="描述每次运行时需要完成的工作…"
          />
        </label>
        <label>
          所属项目
          <select
            aria-label="所属项目"
            name={keepBinding ? undefined : 'projectId'}
            required
            value={unavailable && !keepBinding ? '' : projectId}
            onChange={(e) => setProjectId(e.target.value)}
          >
            {unavailable && !keepBinding && (
              <option value="" disabled>
                请选择可用项目
              </option>
            )}
            {editor.id && !projects.some((p) => p.id === editor.projectId) && (
              <option value={editor.projectId}>
                {w.local.projects.find((p) => p.id === editor.projectId)?.name ?? '原项目'}
                （不可用）
              </option>
            )}
            {projects.map((p) => (
              <option key={p.id} value={p.id} title={p.root}>
                {p.name}
                {projects.some((other) => other.id !== p.id && other.name === p.name)
                  ? ' · ' + p.root
                  : ''}
              </option>
            ))}
          </select>
          {unavailable && keepBinding && (
            <small>任务将保留原项目并保持暂停。恢复项目或手动选择其他项目后可重新启用。</small>
          )}
        </label>
        {editor.mode === 'demo' ? (
          <p className="form-hint">旧版静态任务已停用，仅保留记录。如需使用模型，请新建任务。</p>
        ) : (
          !w.cloud.arkConfigured &&
          !w.local.personalModel?.enabled && (
            <p className="form-hint">模型服务尚未配置，请联系管理员配置后再创建任务。</p>
          )
        )}
        <div className="form-grid">
          <label>
            运行频率
            <select
              aria-label="运行频率"
              name="frequency"
              value={frequency}
              onChange={(e) => setFrequency(e.target.value as Schedule['frequency'])}
            >
              <option value="daily">每天</option>
              <option value="interval">固定间隔</option>
            </select>
          </label>
          {frequency === 'daily' ? (
            <label>
              运行时间
              <input
                name="time"
                type="time"
                required
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
            </label>
          ) : (
            <label>
              间隔（分钟）
              <input
                name="intervalMinutes"
                type="number"
                required
                min={1}
                max={43200}
                value={interval}
                onChange={(e) => setIntervalText(e.target.value)}
              />
            </label>
          )}
        </div>
        <label>
          时区
          <select
            aria-label="时区"
            name="timezone"
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
          >
            {[...zones].map((zone) => (
              <option key={zone}>{zone}</option>
            ))}
          </select>
        </label>
        <details
          ref={rules}
          className="schedule-rules"
          onToggle={(e) => {
            if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: 'nearest' });
          }}
        >
          <summary>
            <ChevronRight size={14} />
            运行规则
          </summary>
          <ul>
            <li>每次新建一个会话，在运行记录中查看结果。</li>
            <li>休眠或退出期间错过的任务，在恢复后合并补跑一次。</li>
            <li>上次仍在排队或运行时，跳过本次执行。</li>
            <li>重启后恢复队列，已中断的任务不会自动重跑。</li>
            <li>任务使用本机授权。撤销设备或修改密码后需重新授权。</li>
          </ul>
        </details>
      </div>
      <div className="schedule-next" role="status">
        <CalendarClock size={16} />
        {next}
        {active.authorization === 'required' && editor.id && (
          <button
            type="button"
            className="button secondary small-button"
            disabled={busy}
            onClick={() => authorize(editor.id!, false, editor.revision)}
          >
            重新授权
          </button>
        )}
      </div>
      {active.lastStatus === 'running' && (
        <p className="form-hint" role="status">
          任务运行中，结束后可保存更改。
        </p>
      )}
      {active.lastStatus === 'queued' && (
        <p className="form-hint" role="status">
          保存将取消当前排队的任务。
        </p>
      )}
    </>
  );
}
const statusNames: Record<string, string> = {
  queued: '等待执行',
  skipped: '已跳过重叠',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已停止',
  interrupted: '已中断',
  authorization_required: '需要重新授权',
  project_unavailable: '项目需要恢复',
};
function inProgress(task: Schedule) {
  return task.lastStatus === 'running' || task.lastStatus === 'queued';
}
function scheduleStatus(task: Schedule) {
  if (task.mode === 'demo') return '已停用';
  if (task.authorization === 'required') return '自动运行等待授权';
  const next = task.enabled
    ? '下次运行 ' + scheduleTime(task.nextRunAt, task.timezone)
    : '已暂停自动运行';
  const last = task.lastStatus;
  if (!last || last === 'authorization_required') return next;
  if (inProgress(task))
    return statusNames[last] + ' · ' + next + (task.enabled ? '（如有重叠则跳过）' : '');
  return next + ' · 上次' + (statusNames[last] ?? last);
}
export function Schedules({ defaultProjectId }: { defaultProjectId?: string }) {
  const w = useWorkspace(),
    [editor, setEditor] = useState<Partial<Schedule> | undefined>(),
    [busy, setBusy] = useState(false),
    [showHistory, setShowHistory] = useState(false),
    [historyState, setHistoryState] = useState<{
      items: TaskOccurrence[];
      nextCursor: string | null;
    }>({ items: [], nextCursor: null }),
    [loadError, setLoadError] = useState(false),
    [legacy, setLegacy] = useState<Run[]>([]),
    [loadingMore, setLoadingMore] = useState(false);
  const history = historyState.items,
    nextCursor = historyState.nextCursor;
  const pendingHistory = useRef<string[]>([]);
  pendingHistory.current = history
    .filter((row) => row.status === 'queued' || row.status === 'running')
    .slice(0, 50)
    .map((row) => row.id);
  const [reauthorize, setReauthorize] = useState<Schedule>();
  const [tasks, setTasks] = useState(w.local.schedules);
  useEffect(() => setTasks(w.local.schedules), [w.local.schedules]);
  const closeAuthorization = useCallback(() => setReauthorize(undefined), []);
  const close = useCallback(() => setEditor(undefined), []);
  const edit = (s: Partial<Schedule>) => setEditor({ projectId: defaultProjectId, ...s });
  const active = tasks.find((s) => s.id === editor?.id) ?? editor;
  const cannotSave =
    busy ||
    editor?.mode === 'demo' ||
    active?.lastStatus === 'running' ||
    (active?.authorization === 'required' && active.enabled !== false) ||
    (!editor?.id && !w.cloud.arkConfigured && !w.local.personalModel?.enabled);
  const authorize = (id: string, enabled: boolean, revision = 0) => {
    setBusy(true);
    void w
      .perform(
        async () => {
          const updated = await post<Schedule>(`/local/schedules/${id}/authorize`, {
            enabled,
            expectedRevision: revision,
          });
          setEditor((draft) =>
            draft?.id === id ? { ...draft, revision: updated.revision } : draft,
          );
          await w.refresh();
          closeAuthorization();
        },
        enabled ? '任务已重新授权并启用' : '已重新授权，任务仍暂停',
      )
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    let active = true,
      generation = 0;
    const load = () => {
      const request = ++generation;
      void api<Schedule[]>('/local/schedules')
        .then((result) => {
          if (active && request === generation) setTasks(result);
        })
        .catch(() => {});
      void Promise.all([
        api<{ items: TaskOccurrence[]; nextCursor: string | null }>(
          '/local/task-occurrences?limit=25',
        ),
        api<Run[]>('/local/history'),
        Promise.all(
          pendingHistory.current.map((id) => api<TaskOccurrence>(`/local/task-occurrences/${id}`)),
        ),
      ])
        .then(([page, runs, pending]) => {
          if (!active || request !== generation) return;
          setLoadError(false);
          setLegacy(runs.filter((run) => run.taskId && !run.taskOccurrenceId));
          setHistoryState((previous) => {
            const known = new Set(previous.items.map((item) => item.id));
            const overlap = page.items.some((item) => known.has(item.id));
            const base = overlap ? previous.items : [];
            const items = [
              ...new Map(
                [...base, ...page.items, ...pending.filter((item) => known.has(item.id))].map(
                  (item) => [item.id, item],
                ),
              ).values(),
            ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
            return {
              items,
              nextCursor:
                overlap && previous.items.length >= page.items.length
                  ? previous.nextCursor
                  : page.nextCursor,
            };
          });
        })
        .catch(() => {
          if (active && request === generation) setLoadError(true);
        });
    };
    load();
    const t = setInterval(load, 3000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, [w.local.schedules]);
  const historyRows = [
    ...history.map((row) => ({ ...row, displayAt: row.scheduledAt })),
    ...legacy.map((run) => ({
      ...run,
      taskName: tasks.find((t) => t.id === run.taskId)?.name || '旧版任务',
      source: 'legacy',
      displayAt: run.startedAt,
    })),
  ].sort((a, b) => b.displayAt.localeCompare(a.displayAt));
  const projectNames = new Map(w.local.projects.map((p) => [p.id, p.name]));
  // Older schedules may still have a session from the previous project.
  const results = new Map(history.map((row) => [row.id, row]));
  const recentSessions = new Map(w.local.sessions.map((session) => [session.id, session]));
  function lastResult(task: Schedule) {
    const id = task.lastSessionId;
    if (!id || (task.lastStatus !== 'completed' && task.lastStatus !== 'running')) return null;
    const occurrence = task.lastOccurrenceId && results.get(task.lastOccurrenceId);
    const source = occurrence || recentSessions.get(id);
    if (source?.projectId !== task.projectId || (occurrence && occurrence.sessionId !== id))
      return null;
    const label = task.lastStatus === 'running' ? '查看进度' : '上次结果';
    return (
      <button
        className="text-button schedule-result"
        aria-label={label + '：' + task.name}
        onClick={() => w.openSession(id)}
      >
        {label}
        <ArrowUpRight size={14} />
      </button>
    );
  }
  const start = async (task: Schedule) =>
    w.perform(async () => {
      const r = await post<{ session?: SessionView; occurrence: TaskOccurrence }>(
        `/local/schedules/${task.id}/run`,
        { requestId: crypto.randomUUID(), expectedRevision: task.revision ?? 0 },
      );
      await w.refresh();
      if (r.session) w.openSession(r.session.id);
      else w.notify('任务已进入等待队列，可在运行记录查看');
    }, '任务已启动');
  return (
    <div className="page-scroll tb-page">
      <div className="tb-wrap schedules-page">
        <header className="tb-toolbar">
          <div className="schedule-scope">
            <Folders size={16} />
            {showHistory ? '全部项目 · 运行记录' : `全部项目 · ${tasks.length} 项`}
            <span data-tooltip="按任务时区执行，休眠后合并补跑一次">
              <Status tone={loadError ? 'orange' : 'green'}>
                {loadError ? '状态更新失败' : '调度就绪'}
              </Status>
            </span>
          </div>
          <div className="tb-controls">
            <button className="button secondary" onClick={() => setShowHistory(!showHistory)}>
              {showHistory ? <ArrowLeft size={15} /> : <History size={15} />}
              {showHistory ? '返回任务列表' : '运行记录'}
            </button>
            {!showHistory && defaultProjectId && (
              <button className="button primary" onClick={() => edit({})}>
                <Plus size={16} />
                新建定时任务
              </button>
            )}
          </div>
        </header>
        {!showHistory ? (
          <>
            {!defaultProjectId && (
              <p className="tb-reason">
                创建或恢复项目后，就可以新建定时任务。
                <button className="text-button" onClick={() => w.setPage('projects')}>
                  项目管理
                </button>
              </p>
            )}
            {tasks.length ? (
              <div className="schedule-list">
                {tasks.map((s) => (
                  <article key={s.id} className="schedule-row">
                    <div className="plugin-icon violet">
                      <Clock3 size={25} strokeWidth={1.5} />
                    </div>
                    <button className="schedule-content" onClick={() => edit(s)}>
                      <h2>{s.name}</h2>
                      <p>
                        {s.frequency === 'daily'
                          ? `每天 ${s.time}`
                          : `每 ${s.intervalMinutes} 分钟`}{' '}
                        · {s.timezone} · {projectNames.get(s.projectId) ?? '项目不可用'}
                      </p>
                      <small>{scheduleStatus(s)}</small>
                      {s.lastError && <small className="execution-warning">{s.lastError}</small>}
                    </button>
                    {lastResult(s)}
                    <span className="mode-label">
                      {s.mode === 'demo' ? '旧版静态任务' : '方舟'}
                    </span>
                    {s.mode !== 'ark' ? (
                      <span>已停用</span>
                    ) : s.authorization === 'required' ? (
                      <button
                        className="button secondary small-button"
                        onClick={() => setReauthorize(s)}
                      >
                        重新授权
                      </button>
                    ) : (
                      <Toggle
                        checked={s.enabled}
                        label={`启用任务${s.name}`}
                        onChange={() =>
                          void w.perform(
                            async () => {
                              await patch(`/local/schedules/${s.id}`, {
                                enabled: !s.enabled,
                                expectedRevision: s.revision ?? 0,
                              });
                              await w.refresh();
                            },
                            s.enabled ? '任务已暂停' : '任务已启用',
                          )
                        }
                      />
                    )}
                    <button
                      className="icon-button"
                      data-tooltip={inProgress(s) ? '请在运行记录查看进度' : '立即运行'}
                      aria-label={`立即运行${s.name}`}
                      disabled={s.mode !== 'ark' || s.authorization === 'required' || inProgress(s)}
                      onClick={() => void start(s)}
                    >
                      <Play size={17} />
                    </button>
                    <button
                      className="icon-button"
                      aria-label={`编辑任务${s.name}`}
                      onClick={() => edit(s)}
                    >
                      <MoreHorizontal size={18} />
                    </button>
                  </article>
                ))}
              </div>
            ) : (
              <Empty
                icon={<Clock3 size={24} />}
                title="暂无定时任务"
                description="每天或按固定间隔运行，每次结果保存在独立会话中。"
              />
            )}
            {defaultProjectId && <div className="templates-heading">任务模板</div>}
            {defaultProjectId && (
              <div className="schedule-templates">
                {[
                  {
                    icon: FileCode2,
                    title: '每日项目检查',
                    prompt: '检查当前项目目录和说明文档，列出今天可以处理的事项。',
                  },
                  {
                    icon: FolderSearch,
                    title: '文件清单整理',
                    prompt: '整理当前项目的文件清单，按用途分类并给出命名建议。',
                  },
                  {
                    icon: FileText,
                    title: '设计文档回顾',
                    prompt: '读取项目说明和设计文档，梳理已知目标与需要进一步确认的内容。',
                  },
                ].map(({ icon: Icon, title, prompt }) => (
                  <button
                    key={title}
                    data-tooltip={prompt}
                    onClick={() => edit({ name: title, prompt })}
                  >
                    <Icon size={17} strokeWidth={1.5} />
                    <strong>{title}</strong>
                    <ArrowUpRight size={16} />
                  </button>
                ))}
              </div>
            )}
          </>
        ) : historyRows.length ? (
          <div className="table-wrap">
            <table className="task-history-table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>状态</th>
                  <th>触发时间</th>
                  <th>来源</th>
                  <th>模式</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {historyRows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      {r.taskName}
                      <small className="schedule-history-project">
                        {projectNames.get(r.projectId) ?? '项目不可用'}
                      </small>
                    </td>
                    <td>
                      <Status
                        tone={
                          r.status === 'completed'
                            ? 'green'
                            : r.status === 'failed'
                              ? 'red'
                              : 'neutral'
                        }
                      >
                        {statusNames[r.status] || r.status}
                      </Status>
                      {r.error && <small className="task-history-error">{r.error}</small>}
                    </td>
                    <td>{formatTime(r.displayAt)}</td>
                    <td>
                      {r.source === 'scheduled'
                        ? '计划触发'
                        : r.source === 'manual'
                          ? '立即运行'
                          : '旧版记录'}
                    </td>
                    <td>{r.mode === 'demo' ? '旧版静态任务' : '方舟'}</td>
                    <td>
                      {r.sessionId ? (
                        <button className="text-button" onClick={() => w.openSession(r.sessionId!)}>
                          查看会话 <ArrowUpRight size={14} />
                        </button>
                      ) : (
                        <span className="task-no-session">未开始执行</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {nextCursor && (
              <button
                className="button secondary task-history-more"
                disabled={loadingMore}
                onClick={() => {
                  setLoadingMore(true);
                  void w
                    .perform(async () => {
                      const page = await api<{
                        items: TaskOccurrence[];
                        nextCursor: string | null;
                      }>(
                        `/local/task-occurrences?limit=25&before=${encodeURIComponent(nextCursor)}`,
                      );
                      setHistoryState((previous) => ({
                        items: [
                          ...new Map(
                            [...previous.items, ...page.items].map((item) => [item.id, item]),
                          ).values(),
                        ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
                        nextCursor: page.nextCursor,
                      }));
                    })
                    .finally(() => setLoadingMore(false));
                }}
              >
                {loadingMore ? '读取中…' : '加载更早记录'}
              </button>
            )}
          </div>
        ) : (
          <Empty icon={<Clock3 size={30} />} title="暂无运行记录" />
        )}
      </div>
      {reauthorize && (
        <Modal
          title="重新授权并启用任务？"
          description={`将为本机更新执行凭证并启用「${reauthorize.name}」，允许模型调用与资料读取。`}
          onClose={closeAuthorization}
        >
          <footer>
            <button className="button secondary" onClick={closeAuthorization}>
              取消
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => authorize(reauthorize.id, true, reauthorize.revision)}
            >
              授权并启用
            </button>
          </footer>
        </Modal>
      )}
      {editor && (
        <Modal title={editor.id ? '编辑定时任务' : '创建定时任务'} onClose={close}>
          <form
            className="schedule-editor"
            onSubmit={(e) => {
              e.preventDefault();
              if (cannotSave) return;
              setBusy(true);
              const values = Object.fromEntries(new FormData(e.currentTarget));
              const data = {
                ...values,
                mode: 'ark',
                intervalMinutes: Number(values.intervalMinutes || 60),
                time: values.time || '09:00',
                ...(editor.id ? { expectedRevision: editor.revision ?? 0 } : { enabled: true }),
              };
              void w
                .perform(async () => {
                  if (editor.id) await patch(`/local/schedules/${editor.id}`, data);
                  else await post('/local/schedules', data);
                  await w.refresh();
                  close();
                }, '定时任务已保存')
                .finally(() => setBusy(false));
            }}
          >
            <ScheduleFields
              editor={editor}
              active={active ?? editor}
              busy={busy}
              authorize={authorize}
            />
            <footer>
              {editor.id && (
                <button
                  className="button danger-quiet"
                  type="button"
                  disabled={busy || active?.lastStatus === 'running'}
                  onClick={() =>
                    void w.perform(async () => {
                      await api(`/local/schedules/${editor.id}`, { method: 'DELETE' });
                      await w.refresh();
                      close();
                    }, '定时任务已删除')
                  }
                >
                  删除任务
                </button>
              )}
              <button className="button secondary" type="button" onClick={close}>
                取消
              </button>
              <button className="button primary" disabled={cannotSave}>
                {busy ? '处理中…' : editor.id ? '保存修改' : '保存并启用'}
              </button>
            </footer>
          </form>
        </Modal>
      )}
    </div>
  );
}
