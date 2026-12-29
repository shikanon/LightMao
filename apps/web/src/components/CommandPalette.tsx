import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Archive,
  Kanban,
  ArrowUpRight,
  MoreHorizontal,
  Search,
  House,
  History,
  Folder,
  UsersRound,
  Puzzle,
  Lightbulb,
  Cloud,
  Clock3,
  Settings,
  Plus,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Terminal,
  Pin,
} from 'lucide-react';
import { useWorkspace, type Page } from '../context';
import type { SessionPage, SessionSummary } from '../../../../packages/shared/types';
import type { PersonalMatch } from '../../../../packages/shared/personal-agent';
import { api } from '../api';
import { ManageSessionDialog } from '../features/SessionActions';
import type { HistoryFilter } from '../features/Sessions';
import { formatTime } from './UI';
import './command-palette.css';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords: string;
  icon: ReactNode;
  run: () => void;
  preview?: ReactNode;
  action?: { label: string; icon: ReactNode; run: () => void };
}

const scopes = ['全部', '会话', '个人助手', '项目', '命令', '已归档'] as const;
type Scope = (typeof scopes)[number];

function matchedPreview(text: string, needle: string) {
  if (!needle) return;
  const index = text.toLowerCase().indexOf(needle);
  if (index < 0) return;
  const start = Math.max(0, index - 6);
  return (
    <>
      {start > 0 && '…'}
      {text.slice(start, index)}
      <mark>{text.slice(index, index + needle.length)}</mark>
      {text.slice(index + needle.length)}
    </>
  );
}

function useSessionResults(params: string, revision: number) {
  const [result, setResult] = useState<{
    params: string;
    revision: number;
    page?: SessionPage;
    error?: string;
  }>();
  useEffect(() => {
    if (!params) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(
      async () => {
        try {
          const page = await api<SessionPage>('/local/sessions?' + params, { signal });
          if (!signal.aborted) setResult({ params, revision, page });
        } catch {
          if (!signal.aborted) setResult({ params, revision, error: '会话加载失败' });
        }
      },
      new URLSearchParams(params).get('query') ? 160 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [params, revision]);
  return result?.params === params && result.revision === revision ? result : undefined;
}

function usePersonalResults(owner: string, query: string | undefined, revision: number) {
  const [result, set] = useState<{
    key: string;
    matches?: PersonalMatch[];
    error?: string;
  }>();
  const key = JSON.stringify([owner, query, revision]);
  useEffect(() => {
    if (query === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(
      () => {
        void api<PersonalMatch[]>('/local/personal/search', {
          method: 'POST',
          body: JSON.stringify({ query }),
          signal,
        })
          .then((matches) => {
            if (!signal.aborted) set({ key, matches });
          })
          .catch(() => {
            if (!signal.aborted) set({ key, error: '个人助手对话加载失败' });
          });
      },
      query ? 160 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, query]);
  return query !== undefined && result?.key === key ? result : undefined;
}

export function CommandPalette({
  onHistory,
  onSessionsChanged,
  onClose,
  onToggleSidebar,
  onTogglePreview,
}: {
  onHistory: (filter: HistoryFilter) => void;
  onSessionsChanged: () => void;
  onClose: () => void;
  onToggleSidebar: () => void;
  onTogglePreview?: () => void;
}) {
  const w = useWorkspace();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const [scope, setScope] = useState<Scope>('全部');
  const [managed, setManaged] = useState<SessionSummary>();
  const [revision, setRevision] = useState(0);
  const closeManager = useCallback(() => setManaged(undefined), []);
  const term = query.trim();
  const needle = term.toLowerCase();
  const sessionState =
    scope === '已归档' ? 'archived' : scope === '会话' || !term ? 'active' : 'all';
  const mixed = scope === '全部';
  const showSessions = mixed || scope === '会话' || scope === '已归档';
  const params = showSessions
    ? new URLSearchParams({
        state: sessionState,
        query: term,
        limit: mixed ? '5' : '25',
      }).toString()
    : '';
  const results = useSessionResults(params, revision);
  const personal = usePersonalResults(
    w.cloud.user.id,
    scope === '个人助手' ? term : undefined,
    revision,
  );
  const loading = (showSessions && !results) || (scope === '个人助手' && !personal);
  const searchError = results?.error || personal?.error;

  useEffect(() => {
    const previous = document.activeElement;
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (!managed) inputRef.current?.focus();
  }, [managed]);

  const commands = useMemo<PaletteItem[]>(() => {
    const result: PaletteItem[] = [
      {
        id: 'action:new-session',
        group: '快捷操作',
        label: '新建会话',
        hint: '当前项目',
        keywords: 'new session chat 新建会话 对话',
        icon: <Plus size={15} />,
        run: () => void w.newSession(),
      },
      {
        id: 'action:toggle-sidebar',
        group: '快捷操作',
        label: '切换侧边栏',
        hint: navigator.platform.startsWith('Mac') ? '⌘B' : 'Ctrl+B',
        keywords: 'sidebar toggle 侧边栏 折叠 展开',
        icon: <PanelLeft size={15} />,
        run: onToggleSidebar,
      },
    ];
    if (onTogglePreview) {
      result.push({
        id: 'action:toggle-preview',
        group: '快捷操作',
        label: '切换预览',
        hint: '工作台分栏',
        keywords: 'preview panel split 预览 分栏 文件',
        icon: <PanelRight size={15} />,
        run: onTogglePreview,
      });
    }
    result.push({
      id: 'action:focus-composer',
      group: '快捷操作',
      label: '聚焦消息输入框',
      hint: '工作台',
      keywords: 'focus composer input 输入 消息',
      icon: <Terminal size={15} />,
      run: () => {
        if (w.page !== 'personal') w.setPage('workspace');
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLTextAreaElement>('textarea[aria-label="发送消息"]')
            ?.focus({ preventScroll: true }),
        );
      },
    });

    const pages: { id: Page; label: string; hint: string; icon: ReactNode; keywords: string }[] = [
      {
        id: 'workspace',
        label: '工作台',
        hint: '对话与预览',
        icon: <House size={15} />,
        keywords: 'workspace home 工作台',
      },
      {
        id: 'personal',
        label: '个人助手',
        hint: '与轻喵对话',
        icon: <MessageSquare size={15} />,
        keywords: 'personal agent 轻喵 个人助手',
      },
      {
        id: 'task-board',
        label: '批量任务',
        hint: '任务看板与泳道',
        icon: <Kanban size={15} />,
        keywords: 'tasks board kanban 任务看板 泳道 并行 分发',
      },
      {
        id: 'sessions',
        label: '历史会话',
        hint: '检索与分叉',
        icon: <History size={15} />,
        keywords: 'sessions history 历史会话',
      },
      {
        id: 'projects',
        label: '项目管理',
        hint: '目录与授权',
        icon: <Folder size={15} />,
        keywords: 'projects 目录 项目',
      },
      {
        id: 'plugins',
        label: '插件与 MCP',
        hint: '扩展能力',
        icon: <Puzzle size={15} />,
        keywords: 'plugins mcp 插件 工具',
      },
      {
        id: 'skills',
        label: '技能库',
        hint: '工作流指引',
        icon: <Lightbulb size={15} />,
        keywords: 'skills 技能 工具',
      },
      {
        id: 'expert-teams',
        label: '工作台',
        hint: '工作台与能力',
        icon: <UsersRound size={15} />,
        keywords: 'expert teams 工作台 专家团 团队 工具',
      },
      {
        id: 'assets',
        label: '资源',
        hint: '文档与素材',
        icon: <Cloud size={15} />,
        keywords: 'assets 资料空间 官方资源 用户资源',
      },
      {
        id: 'schedules',
        label: '定时任务',
        hint: '自动调度',
        icon: <Clock3 size={15} />,
        keywords: 'schedules 定时任务',
      },
      {
        id: 'settings',
        label: '设置',
        hint: '账号与环境',
        icon: <Settings size={15} />,
        keywords: 'settings 设置',
      },
    ];
    for (const p of pages) {
      result.push({
        id: `page:${p.id}`,
        group: '导航页面',
        label: p.label,
        hint: p.hint,
        keywords: p.keywords,
        icon: p.icon,
        run: () => (p.id === 'sessions' ? onHistory({ state: 'active' }) : w.setPage(p.id)),
      });
    }

    return result;
  }, [w, onHistory, onToggleSidebar, onTogglePreview]);

  const items: PaletteItem[] = [];
  for (const match of personal?.matches ?? []) {
    const preview = matchedPreview(match.preview, needle);
    items.push({
      id: 'personal:' + match.id,
      group: term ? '个人助手对话' : '最近对话',
      label: match.role === 'user' ? '我' : '轻喵',
      hint: formatTime(match.at),
      keywords: '',
      preview: preview ?? match.preview,
      icon: <MessageSquare size={15} />,
      run: () => w.openPersonalMessage?.({ id: match.id }),
    });
  }
  const projects = new Map(w.local.projects.map((p) => [p.id, p]));
  for (const session of results?.page?.items ?? []) {
    const project = projects.get(session.projectId);
    items.push({
      id: 'session:' + session.id,
      group: sessionState === 'archived' ? '已归档' : term ? '会话' : '最近会话',
      label: session.title,
      hint: [session.archivedAt && '已归档', project?.name, formatTime(session.updatedAt)]
        .filter(Boolean)
        .join(' · '),
      keywords: '',
      preview: matchedPreview(session.preview ?? '', needle),
      icon: session.archivedAt ? (
        <Archive size={15} />
      ) : session.pinned ? (
        <Pin size={15} />
      ) : (
        <MessageSquare size={15} />
      ),
      run: () => w.openSession(session.id),
      action: {
        label: '管理会话' + session.title,
        icon: <MoreHorizontal size={16} />,
        run: () => setManaged(session),
      },
    });
  }
  if (scope === '项目' || (mixed && term && !loading)) {
    for (const project of w.local.projects) {
      if (
        ![project.name, project.description, project.engine]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      )
        continue;
      const archived = project.status === 'archived';
      items.push({
        id: 'project:' + project.id,
        group: '项目',
        label: project.name,
        hint: archived ? '已归档' : '查看项目会话',
        keywords: '',
        icon: <Folder size={15} />,
        run: () => onHistory({ state: 'all', projectId: project.id }),
        action:
          archived || project.access === 'revoked'
            ? undefined
            : {
                label: '在「' + project.name + '」新建会话',
                icon: <Plus size={16} />,
                run: () => {
                  onClose();
                  void w.newSession(project.id);
                },
              },
      });
    }
  }
  if ((mixed && !loading) || scope === '命令') {
    items.push(
      ...commands.filter((item) => {
        if (!term) return !mixed || item.group === '快捷操作';
        return [item.label, item.keywords, item.hint].join(' ').toLowerCase().includes(needle);
      }),
    );
  }
  const safeIndex = Math.min(selected, Math.max(0, items.length - 1));
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex, scope, term, results, personal, managed]);

  if (managed)
    return (
      <ManageSessionDialog
        session={managed}
        onClose={closeManager}
        onChanged={async () => {
          setRevision((v) => v + 1);
          onSessionsChanged();
        }}
      />
    );

  const execute = (item: PaletteItem) => {
    onClose();
    item.run();
  };
  const viewAll = () => {
    onClose();
    onHistory({ state: mixed ? 'all' : sessionState, query: term });
  };
  const placeholders = {
    全部: '搜索会话、消息、项目或命令…',
    会话: '搜索会话名称或消息…',
    个人助手: '搜索对话、项目、文件名或日期（年-月-日）…',
    已归档: '搜索已归档会话或消息…',
    项目: '搜索项目名称或描述…',
    命令: '搜索操作或页面…',
  };
  return (
    <div
      className="command-palette-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="快速命令面板"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
            return;
          }
          if (e.key === 'Tab') {
            const controls = e.currentTarget.querySelectorAll<HTMLElement>(
              'input,button:not([tabindex="-1"])',
            );
            const first = controls[0],
              last = controls[controls.length - 1];
            if (e.shiftKey && e.target === first) {
              e.preventDefault();
              last?.focus();
            } else if (!e.shiftKey && e.target === last) {
              e.preventDefault();
              first?.focus();
            }
            return;
          }
          if (e.target !== inputRef.current) return;
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length) {
            e.preventDefault();
            setSelected(
              (safeIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length,
            );
          } else if (e.key === 'Enter' && items[safeIndex] && !loading) {
            e.preventDefault();
            execute(items[safeIndex]);
          }
        }}
      >
        <div className="command-palette-input">
          <Search size={17} />
          <input
            ref={inputRef}
            aria-label="搜索命令、会话或页面"
            placeholder={placeholders[scope]}
            role="combobox"
            maxLength={200}
            aria-expanded="true"
            aria-controls="command-results"
            aria-activedescendant={items.length ? 'command-option-' + safeIndex : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
          />
          <button type="button" aria-label="关闭搜索" onClick={onClose}>
            <kbd>ESC</kbd>
          </button>
        </div>
        <div className="command-scopes" role="group" aria-label="搜索范围">
          {scopes.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={scope === key}
              onClick={() => {
                setScope(key);
                setSelected(0);
                inputRef.current?.focus();
              }}
            >
              {key === '已归档' && <Archive size={13} aria-hidden="true" />}
              {key}
            </button>
          ))}
        </div>
        <div
          id="command-results"
          className="command-palette-list"
          ref={listRef}
          role="listbox"
          aria-label="命令结果"
          aria-busy={loading}
        >
          {loading && (
            <div className="command-palette-group-title" role="status">
              搜索会话中…
            </div>
          )}
          {searchError && (
            <div role="alert" className="command-palette-empty">
              {searchError}{' '}
              <button className="text-button" onClick={() => setRevision((v) => v + 1)}>
                重试
              </button>
            </div>
          )}
          {!items.length && !loading && !searchError && (
            <div className="command-palette-empty">
              {term ? '没有匹配的结果' : scope === '已归档' ? '暂无归档会话' : '暂无记录'}
            </div>
          )}
          {items.map((item, index) => (
            <div key={item.id} role="presentation">
              {items[index - 1]?.group !== item.group && (
                <div className="command-palette-group-title">{item.group}</div>
              )}
              <div
                className={'command-palette-row' + (index === safeIndex ? ' active' : '')}
                onMouseMove={() => setSelected(index)}
              >
                <button
                  id={'command-option-' + index}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === safeIndex}
                  data-active={index === safeIndex}
                  className="command-palette-item"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => execute(item)}
                >
                  <span className="command-palette-icon">{item.icon}</span>
                  <span className="command-palette-copy">
                    <span className="command-palette-label">{item.label}</span>
                    {item.preview && <span className="command-snippet">{item.preview}</span>}
                  </span>
                  {item.hint && <span className="command-palette-hint">{item.hint}</span>}
                </button>
                {item.action && (
                  <button
                    type="button"
                    className="command-row-action"
                    tabIndex={index === safeIndex ? 0 : -1}
                    data-tooltip={item.action.label}
                    aria-label={item.action.label}
                    onClick={item.action.run}
                  >
                    {item.action.icon}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        {showSessions && (
          <div className="command-palette-footer">
            <button type="button" onClick={viewAll}>
              查看全部会话 <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
