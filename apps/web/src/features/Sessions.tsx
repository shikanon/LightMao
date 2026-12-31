import { useState, useEffect, useRef, useCallback } from 'react';
import { History, Plus, MoreHorizontal, Pin, GitBranch, Archive, Search } from 'lucide-react';
import type { SessionPage, SessionSummary } from '../../../../packages/shared/types';
import { useWorkspace } from '../context';
import { api } from '../api';
import { SearchBox, Empty, Spinner, Status, formatTime } from '../components/UI';
import { archiveNotice, ManageSessionDialog } from './SessionActions';

function ArchivePolicy({ hours }: { hours: number }) {
  const w = useWorkspace();
  const [draft, setDraft] = useState(hours);
  const [saving, setSaving] = useState(false);
  const options = new Map([[0, '不自动清理'], [24, '24 小时'], [72, '3 天'], [168, '7 天'], [720, '30 天']]);
  if (!options.has(hours)) options.set(hours, hours + ' 小时');
  async function save() {
    setSaving(true);
    try {
      await w.perform(async () => {
        await api('/local/maintenance/archive/retention', {
          method: 'PUT',
          body: JSON.stringify({ archivedSessionHours: draft }),
        });
        await w.refresh();
      }, '归档保留时间已更新');
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="session-archive-policy">
      <label>
        归档保留时间
        <select value={draft} disabled={saving} onChange={(e) => setDraft(Number(e.target.value))}>
          {[...options].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      {hours !== draft && (
        <button className="button primary small-button" disabled={saving} onClick={() => void save()}>
          保存
        </button>
      )}
      <span>
        {hours !== draft
          ? draft ? '适用于本机当前账号的所有项目。保存后，到期会话和独占文件将自动删除，无法恢复。请先另存重要成果。' : '保存后，本机当前账号的所有项目将停止自动清理归档会话。'
          : hours ? '到期后自动清理会话和独占文件。置顶、运行中或仍被分支和任务依赖的会话暂时保留。' : '归档会话和会话文件长期保留，可随时恢复。'}
      </span>
    </div>
  );
}

const statusLabels: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已停止',
  interrupted: '曾中断',
  idle: '未运行',
};
export interface HistoryFilter {
  state: 'active' | 'archived' | 'all';
  query?: string;
  projectId?: string;
}

export function Sessions({
  initial,
  revision: externalRevision,
}: {
  initial: HistoryFilter;
  revision: number;
}) {
  const w = useWorkspace(),
    [state, setState] = useState(initial.state),
    [query, setQuery] = useState(initial.query ?? ''),
    [search, setSearch] = useState(initial.query ?? ''),
    [projectId, setProjectId] = useState(initial.projectId ?? '');
  const [items, setItems] = useState<SessionSummary[]>([]),
    [total, setTotal] = useState(0),
    [cursor, setCursor] = useState<string | null>(null),
    [loading, setLoading] = useState(true),
    [more, setMore] = useState(false),
    [error, setError] = useState(''),
    [revision, setRevision] = useState(0),
    [managed, setManaged] = useState<SessionSummary>();
  const generation = useRef(0),
    pending = useRef(false),
    close = useCallback(() => setManaged(undefined), []);
  const reload = useCallback(async () => {
    setRevision((value) => value + 1);
  }, []);
  useEffect(() => {
    const timeout = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timeout);
  }, [query]);
  const params = new URLSearchParams({
    state,
    query: search,
    limit: '25',
    ...(projectId ? { projectId } : {}),
  }).toString();
  useEffect(() => {
    const current = ++generation.current,
      controller = new AbortController();
    setLoading(true);
    setError('');
    setItems([]);
    setCursor(null);
    setMore(false);
    pending.current = false;
    void api<SessionPage>(`/local/sessions?${params}`, { signal: controller.signal })
      .then((value) => {
        if (current === generation.current && !controller.signal.aborted) {
          setItems(value.items);
          setTotal(value.total);
          setCursor(value.nextCursor);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted && current === generation.current) setError(e.message);
      })
      .finally(() => {
        if (current === generation.current && !controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [params, revision, externalRevision]);
  useEffect(() => {
    const hours = w.local.archivedSessionHours;
    if (!hours || managed || !items.some((item) => item.archivedAt && !item.pinned)) return;
    const timer = setInterval(async () => {
      if (!items.some((item) => item.archivedAt && !item.pinned &&
          Date.parse(item.archivedAt) + hours * 3_600_000 <= Date.now())) return;
      const query = new URLSearchParams(params);
      query.set('limit', '1');
      const current = generation.current;
      const counts = await api<SessionPage>('/local/sessions?' + query).catch(() => undefined);
      if (current === generation.current && counts && counts.total !== total) void reload();
    }, 60_000);
    return () => clearInterval(timer);
  }, [items, managed, params, total, reload, w.local.archivedSessionHours]);
  async function loadMore() {
    if (!cursor || pending.current) return;
    pending.current = true;
    setMore(true);
    const current = generation.current;
    try {
      const value = await api<SessionPage>(
        `/local/sessions?${params}&cursor=${encodeURIComponent(cursor)}`,
      );
      if (current === generation.current) {
        setItems((previous) => [
          ...new Map([...previous, ...value.items].map((item) => [item.id, item])).values(),
        ]);
        setCursor(value.nextCursor);
        setTotal(value.total);
      }
    } catch (e) {
      if (current === generation.current) setError((e as Error).message);
    } finally {
      if (current === generation.current) {
        pending.current = false;
        setMore(false);
      }
    }
  }
  return (
    <div className="page-scroll">
      <div className="page-content session-history-page">
        <header className="page-heading">
          <h1>历史会话</h1>
          {!loading && !error && <span className="history-count">{total} 个会话</span>}
          <button
            className="button primary history-new"
            disabled={w.creatingSession}
            onClick={() => void w.newSession()}
          >
            <Plus size={16} />
            新建会话
          </button>
        </header>
        <div className="collection-toolbar session-history-toolbar">
          <div className="tabs">
            {(
              [
                ['all', '全部会话'],
                ['active', '最近会话'],
                ['archived', '已归档'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                className={state === value ? 'selected' : ''}
                aria-pressed={state === value}
                onClick={() => setState(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="session-history-filters">
            <select
              aria-label="筛选会话项目"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">全部项目</option>
              {w.local.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.status === 'archived' ? ' · 已归档' : ''}
                </option>
              ))}
            </select>
            <SearchBox value={query} onChange={setQuery} placeholder="搜索会话名称或消息…" />
          </div>
        </div>
        {state === 'archived' && w.local.archivedSessionHours !== undefined && (
          <ArchivePolicy key={w.local.archivedSessionHours} hours={w.local.archivedSessionHours} />
        )}
        {error && (
          <div className="session-history-error" role="alert">
            <p>{error}</p>
            <button className="button secondary small-button" onClick={() => void reload()}>
              重新加载
            </button>
          </div>
        )}
        {loading ? (
          <div className="session-history-loading">
            <Spinner />
            加载中…
          </div>
        ) : !items.length && !error ? (
          <Empty
            icon={
              query ? (
                <Search size={26} />
              ) : state === 'archived' ? (
                <Archive size={26} />
              ) : (
                <History size={26} />
              )
            }
            title={query ? '未找到会话' : state === 'archived' ? '暂无归档' : '暂无会话'}
          />
        ) : (
          <div className="session-history-list">
            {items.map((item) => {
              const project = w.local.projects.find((p) => p.id === item.projectId);
              return (
                <article className="session-history-row" key={item.id} data-session-id={item.id}>
                  <button
                    className="session-history-open"
                    onClick={() => w.openSession(item.id)}
                    aria-label={`打开会话${item.title}`}
                  >
                    <span className="session-history-body">
                      <strong>
                        {item.pinned && <Pin size={13} />}
                        <span>{item.title}</span>
                      </strong>
                      <span className="session-history-meta">
                        <span>{project?.name || '项目记录'}</span>
                        {item.parentId && (
                          <span>
                            <GitBranch size={11} />
                            分支
                          </span>
                        )}
                        {item.archivedAt ? (
                          <span>{archiveNotice(item, w.local.archivedSessionHours)}</span>
                        ) : <time>{formatTime(item.updatedAt)}</time>}
                      </span>
                      {item.preview && (
                        <span className="session-history-preview">
                          {item.preview.replace(/^[#*>\s]+/, '')}
                        </span>
                      )}
                    </span>
                  </button>
                  <div className="session-history-controls">
                    <Status
                      tone={
                        item.status === 'running'
                          ? 'green'
                          : item.status === 'failed' || item.status === 'interrupted'
                            ? 'orange'
                            : 'neutral'
                      }
                    >
                      {item.archivedAt ? '已归档' : statusLabels[item.status] || item.status}
                    </Status>
                    <button
                      className="icon-button"
                      aria-label={`管理会话${item.title}`}
                      onClick={() => setManaged(item)}
                    >
                      <MoreHorizontal size={19} />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {cursor && (
          <div className="session-history-more">
            <button
              className="button secondary"
              disabled={more || loading}
              onClick={() => void loadMore()}
            >
              {more && <Spinner />}加载更多会话
            </button>
          </div>
        )}
        {managed && <ManageSessionDialog session={managed} onClose={close} onChanged={reload} />}
      </div>
    </div>
  );
}
