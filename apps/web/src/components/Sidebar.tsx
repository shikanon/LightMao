import { useState, useCallback, useRef, useEffect } from 'react';
import {
  House,
  Archive,
  Plus,
  Settings,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  PanelLeftClose,
  ShieldCheck,
  LogOut,
  History,
  Pin,
  Shapes,
  Search,
  X,
  MoreHorizontal,
  SquarePen,
} from 'lucide-react';
import { Logo, Spinner } from './UI';
import { useWorkspace, type Page } from '../context';
import { ProjectEditor } from '../features/Projects';
import { ProjectSettings } from '../features/ProjectSettings';
import { ManageSessionDialog } from '../features/SessionActions';
import { desktopShortcutLabels, useDesktopShortcuts } from '../features/useDesktopShortcuts';
import { isToolPage } from '../features/toolNavigation';
import type { SessionSummary } from '../../../../packages/shared/types';
import { ProjectContextMenu } from './ProjectContextMenu';
import './sidebar.css';

const nav: { id: Page; label: string; icon: typeof House }[] = [
  { id: 'workspace', label: '工作台', icon: House },
  { id: 'plugins', label: '工具', icon: Shapes },
  { id: 'assets', label: '资源', icon: Archive },
  { id: 'sessions', label: '历史会话', icon: History },
];
export function Sidebar({ close }: { close: () => void }) {
  const w = useWorkspace(),
    [modal, setModal] = useState(false),
    [collapsed, setCollapsed] = useState<string[]>([]),
    [collapsedMatches, setCollapsedMatches] = useState<string[]>([]),
    [accountOpen, setAccountOpen] = useState(false),
    [filter, setFilter] = useState(''),
    [configuredProjectId, setConfiguredProjectId] = useState<string>(),
    [projectMenu, setProjectMenu] = useState<{ id: string; x: number; y: number; trigger: HTMLButtonElement }>(),
    [managedSession, setManagedSession] = useState<SessionSummary>();
  const accountButton = useRef<HTMLButtonElement>(null),
    accountRoot = useRef<HTMLDivElement>(null),
    filterInput = useRef<HTMLInputElement>(null);
  const toolsActive = isToolPage(w.page);
  const needle = filter.trim().toLowerCase();
  const configuredProject = w.local.projects.find((project) => project.id === configuredProjectId);
  const menuProject = w.local.projects.find((project) => project.id === projectMenu?.id);
  const projects = w.local.projects
    .filter((project) => project.status !== 'archived')
    .flatMap((project) => {
      const projectMatches = project.name.toLowerCase().includes(needle);
      const sessions = w.local.sessions
        .filter(
          (session) =>
            session.projectId === project.id &&
            !session.archivedAt &&
            (projectMatches || session.title.toLowerCase().includes(needle)),
        )
        .toSorted(
          (a, b) =>
            Number(!!b.pinned) - Number(!!a.pinned) ||
            b.updatedAt.localeCompare(a.updatedAt) ||
            b.id.localeCompare(a.id),
        )
        .slice(0, 20);
      return projectMatches || sessions.length ? [{ project, sessions }] : [];
    });

  useEffect(() => {
    if (!accountOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!accountRoot.current?.contains(event.target as Node)) setAccountOpen(false);
    };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [accountOpen]);

  const closeModal = useCallback(() => setModal(false), []);
  const closeSettings = useCallback(() => setConfiguredProjectId(undefined), []);
  const dismissProjectMenu = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) projectMenu?.trigger.focus({ preventScroll: true });
    setProjectMenu(undefined);
  }, [projectMenu]);
  const openProjectMenu = (id: string, trigger: HTMLButtonElement, point?: { x: number; y: number }) => {
    const rect = trigger.getBoundingClientRect();
    setAccountOpen(false);
    setProjectMenu({ id, trigger, x: point?.x ?? rect.left + 8, y: point?.y ?? rect.bottom + 4 });
  };
  const updateFilter = (value: string) => {
    setFilter(value);
    setCollapsedMatches([]);
  };
  const navigate = (page: Page) => {
    setAccountOpen(false);
    w.setPage(page);
    close();
  };
  const createSession = (projectId?: string) => {
    updateFilter('');
    if (projectId) setCollapsed((old) => old.filter((id) => id !== projectId));
    close();
    void w.newSession(projectId);
  };
  useDesktopShortcuts({
    onFocusComposer: () => {
      navigate('workspace');
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLTextAreaElement>('textarea[aria-label="发送消息"]')
          ?.focus({ preventScroll: true }),
      );
    },
    onNewSession: () => createSession(),
    disabled: w.creatingSession,
  });

  return (
    <aside
      className="sidebar"
      aria-label="工作区侧边栏"
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.nativeEvent.isComposing ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        if (accountOpen) {
          setAccountOpen(false);
          accountButton.current?.focus();
        } else {
          close();
        }
      }}
    >
      <div className="sidebar-brand">
        <Logo small />
        <button className="icon-button mobile-only" aria-label="收起导航" onClick={close}>
          <PanelLeftClose size={18} />
        </button>
      </div>
      <button
        className="new-chat"
        aria-label="新建会话"
        aria-busy={w.creatingSession}
        disabled={w.creatingSession}
        onClick={() => createSession()}
      >
        {w.creatingSession ? <Spinner /> : <SquarePen size={17} strokeWidth={1.8} />}
        <span>{w.creatingSession ? '正在新建…' : '新建会话'}</span>
        <kbd aria-hidden="true">{desktopShortcutLabels().newSession}</kbd>
      </button>
      <nav aria-label="主导航">
        {nav.map(({ id, label, icon: Icon }) => {
          const target = id === 'plugins' && toolsActive ? w.page : id;
          const active = w.page === target;
          return (
            <button
              key={id}
              className={`nav-item ${active ? 'active' : ''}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => navigate(target)}
            >
              <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
              {label}
            </button>
          );
        })}
      </nav>
      <div className="projects-caption">
        <button
          className="project-manage-link"
          aria-label="管理项目"
          aria-current={w.page === 'projects' ? 'page' : undefined}
          title="管理项目"
          onClick={() => navigate('projects')}
        >
          项目与会话
          <ChevronRight size={12} />
        </button>
        <button
          className="icon-button"
          aria-label="新建项目"
          title="新建项目"
          onClick={() => setModal(true)}
        >
          <Plus size={16} />
        </button>
      </div>
      <div className="sidebar-filter">
        <Search size={14} aria-hidden="true" />
        <input
          ref={filterInput}
          aria-label="筛选项目与会话"
          placeholder="筛选项目与会话"
          value={filter}
          onChange={(event) => updateFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && filter && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              updateFilter('');
            }
          }}
        />
        {filter && (
          <button
            type="button"
            className="icon-button"
            aria-label="清空侧边栏筛选"
            onClick={() => {
              updateFilter('');
              filterInput.current?.focus();
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>
      <div className="project-tree" role="region" aria-label="项目与会话">
        {!projects.length && (
          <p className="sidebar-empty" role="status">
            {needle ? '未找到匹配的项目或会话' : '暂无项目，可点击上方「＋」新建。'}
          </p>
        )}
        {projects.map(({ project: p, sessions }) => {
          const isClosed = (needle ? collapsedMatches : collapsed).includes(p.id);
          const toggle = needle ? setCollapsedMatches : setCollapsed;
          const canCreate = p.access !== 'revoked';
          const sessionListId = `sidebar-project-${p.id}`;
          return (
            <div key={p.id} className="project-group">
              <div
                className="project-name-row"
                data-menu-open={projectMenu?.id === p.id || undefined}
                onContextMenu={(event) => {
                  const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.project-name');
                  if (!trigger) return;
                  event.preventDefault();
                  openProjectMenu(p.id, trigger, event.clientX || event.clientY
                    ? { x: event.clientX, y: event.clientY } : undefined);
                }}
              >
                <button
                  className="project-name"
                  aria-expanded={!isClosed}
                  aria-controls={sessionListId}
                  title={p.name}
                  onKeyDown={(event) => {
                    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                    event.preventDefault();
                    openProjectMenu(p.id, event.currentTarget);
                  }}
                  onClick={() =>
                    toggle((old) =>
                      old.includes(p.id) ? old.filter((id) => id !== p.id) : [...old, p.id],
                    )
                  }
                >
                  {isClosed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  {isClosed ? <Folder size={16} /> : <FolderOpen size={16} />}
                  <span>{p.name}</span>
                  {p.access === 'read' && <em className="project-badge">只读</em>}
                  {!canCreate && <em className="project-badge warn">已断开</em>}
                </button>
                {canCreate && (
                  <button
                    type="button"
                    className="project-quick-add icon-button"
                    title={`在「${p.name}」新建会话`}
                    aria-label={`在${p.name}新建会话`}
                    disabled={w.creatingSession}
                    onClick={() => createSession(p.id)}
                  >
                    <Plus size={15} />
                  </button>
                )}
                <button
                  type="button"
                  className="project-row-configure"
                  title={`配置「${p.name}」`}
                  aria-label={`配置项目：${p.name}`}
                  aria-haspopup="dialog"
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    setConfiguredProjectId(p.id);
                  }}
                >
                  配置
                </button>
              </div>
              <div id={sessionListId} className="session-tree" hidden={isClosed}>
                {!isClosed &&
                  sessions.map((s) => {
                    const selected = w.activeSessionId === s.id && w.page === 'workspace';
                    return (
                      <div key={s.id} className={`session-row ${selected ? 'selected' : ''}`}>
                        <button
                          className="session-item"
                          aria-current={selected ? 'true' : undefined}
                          title={s.title}
                          onClick={() => {
                            w.openSession(s.id);
                            close();
                          }}
                        >
                          <span>{s.title}</span>
                          {s.pinned && (
                            <Pin className="session-pin" size={12} aria-label="已置顶" role="img" />
                          )}
                          {s.status === 'running' && (
                            <span className="session-running" aria-label="正在执行" role="img" />
                          )}
                        </button>
                        <button
                          type="button"
                          className="session-row-more icon-button"
                          aria-label={`快速管理会话 ${s.title}`}
                          title="重命名、置顶或归档"
                          onClick={() => setManagedSession(s)}
                        >
                          <MoreHorizontal size={16} />
                        </button>
                      </div>
                    );
                  })}
                {!isClosed && !sessions.length && canCreate && (
                  <button
                    className="add-session"
                    disabled={w.creatingSession}
                    onClick={() => createSession(p.id)}
                  >
                    <Plus size={13} />
                    新会话
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <footer className="sidebar-bottom">
        <div className="sidebar-utilities">
          <button
            className={`icon-button sidebar-settings ${w.page === 'settings' ? 'active' : ''}`}
            aria-label="设置"
            aria-current={w.page === 'settings' ? 'page' : undefined}
            title="设置"
            onClick={() => navigate('settings')}
          >
            <Settings size={17} strokeWidth={1.75} />
          </button>
        </div>
        <div className="account-wrap" ref={accountRoot}>
          <button
            ref={accountButton}
            className="account"
            aria-expanded={accountOpen}
            aria-controls="sidebar-account-menu"
            title={w.cloud.user.name}
            onClick={() => setAccountOpen(!accountOpen)}
          >
            <span className="avatar" aria-hidden="true">
              {w.cloud.user.name.slice(0, 1)}
            </span>
            <span className="sidebar-account-text">
              <strong>{w.cloud.user.name}</strong>
              <small>{w.cloud.demoAllowed ? '本地原型工作空间' : '个人工作空间'}</small>
            </span>
            <ChevronDown size={13} />
          </button>
          <div
            id="sidebar-account-menu"
            className="sidebar-popover account-menu"
            hidden={!accountOpen}
            role="group"
            aria-label="账户操作"
          >
            {w.cloud.user.role === 'admin' && (
              <button className="nav-item" onClick={() => navigate('admin')}>
                <ShieldCheck size={16} />
                管理后台
              </button>
            )}
            <button className="nav-item" onClick={w.logout}>
              <LogOut size={16} />
              退出登录
            </button>
          </div>
        </div>
      </footer>
      {projectMenu && menuProject && (
        <ProjectContextMenu
          name={menuProject.name}
          x={projectMenu.x}
          y={projectMenu.y}
          onDismiss={dismissProjectMenu}
          onConfigure={() => {
            dismissProjectMenu(true);
            setConfiguredProjectId(menuProject.id);
          }}
          onCreateSession={menuProject.access !== 'revoked' && !w.creatingSession ? () => {
            dismissProjectMenu(false);
            createSession(menuProject.id);
          } : undefined}
        />
      )}
      {modal && <ProjectEditor mode="create" onClose={closeModal} />}
      {configuredProject && <ProjectSettings project={configuredProject} onClose={closeSettings} />}
      {managedSession && (
        <ManageSessionDialog
          session={managedSession}
          onClose={() => setManagedSession(undefined)}
        />
      )}
    </aside>
  );
}
