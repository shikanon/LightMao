import { useState, useCallback, useRef, useEffect, type ReactElement } from 'react';
import {
  type LucideIcon,
  ArrowLeftRight,
  Archive,
  Kanban,
  LoaderCircle,
  Wrench,
  Clock3,
  Plus,
  Settings,
  ChevronRight,
  Folder,
  FolderOpen,
  PanelLeftClose,
  LogOut,
  Pin,
  SlidersHorizontal,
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
import { switchDesktopProfile } from '../desktop';
import { DesktopUpdate } from './DesktopUpdate';
import { sessionRunning } from '../features/session-notifications';
import './sidebar.css';

const nav: { id: Page; label: string; icon: LucideIcon }[] = [
  { id: 'task-board', label: '任务看板', icon: Kanban },
  { id: 'plugins', label: '工具', icon: Wrench },
  { id: 'assets', label: '资源', icon: Archive },
];

function CatFoodButton({ onOpen, hideMenu }: { onOpen: () => void; hideMenu: () => void }) {
  const { catFood } = useWorkspace();
  const remaining = catFood?.remaining;
  const amount =
    remaining === null
      ? '不限量'
      : ((remaining !== undefined && remaining > 0 && remaining < 0.001
          ? '<0.001'
          : remaining?.toLocaleString('zh-CN')) ?? '—');
  const label = remaining === undefined ? '猫粮余额暂不可用' : `剩余猫粮 ${amount}`;
  const percent = typeof remaining === 'number' && catFood?.total
    ? Math.min(100, remaining / catFood.total * 100) : undefined;
  const low = remaining === 0 || (percent !== undefined && percent <= 10);
  return (
    <>
      <button
        type="button"
        className={`cat-food-button${low ? ' low' : ''}`}
        aria-label={`${label}，查看套餐`}
        onPointerEnter={hideMenu}
        onFocus={hideMenu}
        onClick={onOpen}
      >
        <svg width="23" height="23" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor"
            strokeWidth="2" opacity={percent === undefined ? 0.55 : 0.2} />
          {percent !== undefined && percent > 0 && (
            <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor"
              strokeWidth="2" pathLength="100" strokeDasharray={`${percent} 100`}
              strokeLinecap="round" transform="rotate(-90 12 12)" />
          )}
          <rect x="8.5" y="8.5" width="7" height="7" rx="1.5"
            fill="currentColor" opacity="0.8" transform="rotate(45 12 12)" />
        </svg>
      </button>
      <span className="cat-food-hint" role="tooltip">{label}</span>
    </>
  );
}

export function Sidebar({ close, controls, settings, completedSessions }: {
  completedSessions: ReadonlySet<string>;
  close: () => void;
  controls?: ReactElement;
  settings?: ReactElement;
}) {
  const w = useWorkspace(),
    [modal, setModal] = useState(false),
    [collapsed, setCollapsed] = useState<string[]>([]),
    [accountMode, setAccountMode] = useState<'hover' | 'manual' | null>(null),
    [configuredProjectId, setConfiguredProjectId] = useState<string>(),
    [projectMenu, setProjectMenu] = useState<{ id: string; x: number; y: number; trigger: HTMLButtonElement }>(),
    [managedSession, setManagedSession] = useState<SessionSummary>();
  const accountOpen = accountMode !== null;
  const accountButton = useRef<HTMLButtonElement>(null),
    accountRoot = useRef<HTMLDivElement>(null);
  const nativeFileMenu = !!window.lightmaoDesktop?.onFileMenuAction;
  const canSwitch = !!window.lightmaoDesktop?.switchProfile;
  const developer = window.lightmaoDesktop?.profile === 'developer';
  const [switching, setSwitching] = useState(false);
  const [selectingEnvironment, setSelectingEnvironment] = useState(false);
  useEffect(() => {
    if (!accountOpen) setSelectingEnvironment(false);
  }, [accountOpen]);
  const production = window.lightmaoDesktop?.productionLabel ?? '生产环境';
  const identity = (
    <>
      <span className="avatar" aria-hidden="true">
        {w.cloud.user.name.slice(0, 1)}
      </span>
      <strong className="sidebar-account-text">{w.cloud.user.name}</strong>
      {developer && <span className="environment-dev" title="开发环境">DEV</span>}
    </>
  );
  const configuredProject = w.local.projects.find((project) => project.id === configuredProjectId);
  const menuProject = w.local.projects.find((project) => project.id === projectMenu?.id);
  const projects = w.local.projects
    .filter((project) => project.status !== 'archived')
    .map((project) => {
      const sessions = w.local.sessions
        .filter((session) => session.projectId === project.id && !session.archivedAt)
        .toSorted(
          (a, b) =>
            Number(!!b.pinned) - Number(!!a.pinned) ||
            b.updatedAt.localeCompare(a.updatedAt) ||
            b.id.localeCompare(a.id),
        )
        .slice(0, 20);
      return { project, sessions };
    });

  useEffect(() => {
    if (!accountOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!accountRoot.current?.contains(event.target as Node)) setAccountMode(null);
    };
    // Hovering leaves focus in the workspace, so Escape can originate outside the sidebar.
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) setAccountMode(null);
    };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', escape);
    };
  }, [accountOpen]);

  const closeModal = useCallback(() => setModal(false), []);
  const closeSession = useCallback(() => setManagedSession(undefined), []);
  const closeSettings = useCallback(() => setConfiguredProjectId(undefined), []);
  const dismissProjectMenu = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) projectMenu?.trigger.focus({ preventScroll: true });
    setProjectMenu(undefined);
  }, [projectMenu]);
  const openProjectMenu = (id: string, trigger: HTMLButtonElement, point?: { x: number; y: number }) => {
    const rect = trigger.getBoundingClientRect();
    setAccountMode(null);
    setProjectMenu({ id, trigger, x: point?.x ?? rect.left + 8, y: point?.y ?? rect.bottom + 4 });
  };
  const navigate = (page: Page) => {
    if (accountOpen) accountButton.current?.focus({ preventScroll: true });
    setAccountMode(null);
    w.setPage(page);
    close();
  };
  const createSession = (projectId?: string) => {
    const target = projectId ?? w.local.sessions.find((item) => item.id === w.activeSessionId)?.projectId;
    if (target) setCollapsed((old) => old.filter((id) => id !== target));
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

  if (settings) {
    return (
      <aside
        className="sidebar settings-sidebar"
        aria-label="设置侧边栏"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) close();
        }}
      >
        {settings}
        <button className="icon-button mobile-only" aria-label="收起导航" onClick={close}>
          <PanelLeftClose size={18} />
        </button>
      </aside>
    );
  }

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
          setAccountMode(null);
          accountButton.current?.focus();
        } else {
          close();
        }
      }}
    >
      <div className="sidebar-brand">
        <Logo small />
        {controls}
        <button className="icon-button mobile-only" aria-label="收起导航" onClick={close}>
          <PanelLeftClose size={18} />
        </button>
      </div>
      <button
        className="nav-item new-chat"
        aria-label="新会话"
        aria-busy={w.creatingSession}
        disabled={w.creatingSession}
        onClick={() => createSession()}
      >
        {w.creatingSession ? <Spinner /> : <SquarePen size={17} strokeWidth={1.8} />}
        <span>{w.creatingSession ? '正在新建…' : '新会话'}</span>
        <kbd aria-hidden="true">{desktopShortcutLabels().newSession}</kbd>
      </button>
      <nav aria-label="主导航">
        {nav.map(({ id, label, icon: Icon }) => {
          const active = id === 'plugins' ? isToolPage(w.page) : w.page === id;
          return (
            <button
              key={id}
              className={`nav-item ${active ? 'active' : ''}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => navigate(active ? w.page : id)}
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
          title="查看全部项目，包括已归档项目"
          onClick={() => navigate('projects')}
        >
          项目
          <ChevronRight size={12} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="定时任务"
          aria-current={w.page === 'schedules' ? 'page' : undefined}
          title="定时任务"
          onClick={() => navigate('schedules')}
        >
          <Clock3 size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        {w.page !== 'projects' && <button
          className="icon-button"
          aria-label="新建项目"
          title="新建项目"
          onClick={() => setModal(true)}
        >
          <Plus size={16} />
        </button>}
      </div>
      <div className="project-tree" role="region" aria-label="项目与会话">
        {!projects.length && <p className="sidebar-empty" role="status">暂无项目</p>}
        {projects.map(({ project: p, sessions }) => {
          const isClosed = collapsed.includes(p.id);
          const canCreate = p.access !== 'revoked';
          const sessionListId = `sidebar-project-${p.id}`;
          return (
            <div key={p.id} className="project-group" data-current={p.id === w.session?.projectId || undefined}>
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
                    setCollapsed((old) =>
                      old.includes(p.id) ? old.filter((id) => id !== p.id) : [...old, p.id],
                    )
                  }
                >
                  {isClosed ? <Folder size={16} /> : <FolderOpen size={16} />}
                  <span>{p.name}</span>
                  {p.access === 'read' && <em className="project-badge">只读</em>}
                  {!canCreate && <em className="project-badge warn">已断开</em>}
                </button>
                <button
                  type="button"
                  className="project-row-more icon-button"
                  data-empty={!sessions.length || undefined}
                  title="项目配置与新建会话"
                  aria-label={`项目操作：${p.name}`}
                  aria-haspopup="menu"
                  aria-expanded={projectMenu?.id === p.id}
                  onClick={(event) => openProjectMenu(p.id, event.currentTarget)}
                >
                  <MoreHorizontal size={16} />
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
                          {sessionRunning(s) ? (
                            <LoaderCircle className="session-running spin" size={13} strokeWidth={2.5}
                              aria-label="正在执行" role="img" />
                          ) : completedSessions.has(s.id) ? (
                            <span className="session-complete" aria-label="任务已完成" role="img" title="任务已完成" />
                          ) : null}
                        </button>
                        <button
                          type="button"
                          className="session-row-more icon-button"
                          aria-label={`快速管理会话 ${s.title}`}
                          aria-haspopup="dialog"
                          title="管理会话"
                          onClick={() => setManagedSession(s)}
                        >
                          <MoreHorizontal size={16} />
                        </button>
                      </div>
                    );
                  })}
              </div>
            </div>
          );
        })}
      </div>
      <footer className="sidebar-bottom">
        <DesktopUpdate />
        <div
          className="account-wrap"
          ref={accountRoot}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse' && accountMode === 'hover') setAccountMode(null);
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setAccountMode(null);
          }}
        >
          {nativeFileMenu && !canSwitch ? (
            <div className="account" title={w.cloud.user.name}>
              {identity}
            </div>
          ) : (
            <>
              <button
                type="button"
                ref={accountButton}
                className={`account${w.page === 'settings' ? ' active' : ''}`}
                aria-label={`${w.cloud.user.name}，账户菜单`}
                aria-expanded={accountOpen}
                aria-controls="sidebar-account-menu"
                onPointerEnter={(event) => {
                  if (event.pointerType === 'mouse' && !projectMenu && !accountOpen)
                    setAccountMode('hover');
                }}
                onClick={() => setAccountMode((mode) => (mode === 'manual' ? null : 'manual'))}
              >
                {identity}
              </button>
              <div
                id="sidebar-account-menu"
                className="sidebar-popover account-menu"
                hidden={!accountOpen}
                onFocus={() => setAccountMode('manual')}
                role="group"
                aria-label="账户操作"
              >
                <div className="account-role">{w.cloud.user.name} · {{
                  admin: '管理员', member: '成员', developer: '开发者',
                }[w.cloud.user.role]}</div>
                {canSwitch && (
                  <>
                    <button className="nav-item" type="button" aria-expanded={selectingEnvironment}
                      onClick={() => setSelectingEnvironment(!selectingEnvironment)}>
                      <ArrowLeftRight size={16} aria-hidden="true" />
                      {switching ? '正在切换…' : '当前环境'}
                      <small>{developer ? '开发环境' : production}</small>
                    </button>
                    {selectingEnvironment && [false, true].map((local) => (
                      <button key={String(local)} type="button" className="environment-choice"
                        aria-pressed={local === developer} disabled={switching}
                        onClick={async () => {
                          if (local === developer) return setSelectingEnvironment(false);
                          setSwitching(true);
                          try {
                            await switchDesktopProfile(local ? 'developer' : 'personal');
                          } catch (e) {
                            w.notify(e instanceof Error ? e.message : '切换环境失败');
                            setSwitching(false);
                          }
                        }}>
                        <span>{local ? '开发环境' : production}</span>
                        {local === developer && <span aria-hidden="true">✓</span>}
                        <small>{local ? '127.0.0.1:4318' : production === '生产环境'
                          ? 'lightmao.tensorbytes.com' : '已保存的服务地址'}</small>
                      </button>
                    ))}
                  </>
                )}
                <button
                  type="button"
                  className={`nav-item${w.page === 'settings' ? ' active' : ''}`}
                  aria-current={w.page === 'settings' ? 'page' : undefined}
                  onClick={() => navigate('settings')}
                >
                  <Settings size={16} aria-hidden="true" />
                  设置
                </button>
                <div className="account-menu-divider" role="separator" />
                <button type="button" className="nav-item" onClick={w.logout}>
                  <LogOut size={16} aria-hidden="true" />
                  退出登录
                </button>
              </div>
            </>
          )}
          <CatFoodButton
            hideMenu={() => setAccountMode(null)}
            onOpen={() => {
              w.openBilling();
              close();
            }}
          />
        </div>
      </footer>
      {projectMenu && menuProject && (
        <ProjectContextMenu
          name={menuProject.name}
          position={projectMenu}
          onDismiss={dismissProjectMenu}
          actions={[
            { label: '配置', icon: SlidersHorizontal, run: () => setConfiguredProjectId(menuProject.id) },
            ...(menuProject.access !== 'revoked' && !w.creatingSession
              ? [{ label: '新建会话', icon: Plus, run: () => createSession(menuProject.id) }]
              : []),
          ]}
        />
      )}
      {modal && <ProjectEditor mode="create" onClose={closeModal} />}
      {configuredProject && <ProjectSettings project={configuredProject} onClose={closeSettings} />}
      {managedSession && (
        <ManageSessionDialog
          session={managedSession}
          onClose={closeSession}
        />
      )}
    </aside>
  );
}
