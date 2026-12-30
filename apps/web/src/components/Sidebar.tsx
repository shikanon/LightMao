import { useState, useCallback, useRef, useEffect, type ReactElement } from 'react';
import {
  type LucideIcon,
  ArrowLeftRight,
  Archive,
  Kanban,
  Cat,
  LoaderCircle,
  Wrench,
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
import { expertTeamById } from '../../../../packages/shared/expert-teams';
import { workbenchLabels } from '../features/workbench-labels';
import { sessionRunning } from '../features/session-notifications';
import './sidebar.css';

const nav: { id: Page; label: string; icon: LucideIcon }[] = [
  { id: 'personal', label: '个人助手', icon: Cat },
  { id: 'task-board', label: '任务', icon: Kanban },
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
  const percent = remaining === 0 ? 0
    : typeof remaining === 'number' && catFood?.total && catFood.total > 0
      ? Math.max(0, Math.min(100, (remaining / catFood.total) * 100))
      : undefined;
  // At this radius, the rounded caps cover 1.8px of the gap. Leave another
  // ~2px visible when a nearly full balance would otherwise look full.
  const gap = percent === undefined || percent === 100 ? 0 : Math.max(6, 100 - percent);
  const low = remaining === 0 || (!catFood?.estimated && percent !== undefined && percent <= 10);
  return (
    <>
      <button
        type="button"
        className={`cat-food-button${low ? ' low' : ''}`}
        aria-label={`${label}，查看套餐`}
        data-tooltip={label}
        onPointerEnter={hideMenu}
        onFocus={hideMenu}
        onClick={onOpen}
      >
        <svg width="26" height="26" viewBox="0 0 26 26" fill="none" stroke="currentColor"
          strokeWidth="1.8" aria-hidden="true">
          <circle cx="13" cy="13" r="11" opacity={percent === undefined ? 0.45 : 0.2} />
          {percent !== undefined && percent > 0 && (
            <circle cx="13" cy="13" r="11" pathLength="100" transform="rotate(-90 13 13)"
              strokeDasharray="100 100" strokeDashoffset={gap} strokeLinecap="round" />
          )}
        </svg>
      </button>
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
  const currentProject = w.session?.projectId;
  useEffect(() => {
    if (currentProject) setCollapsed(ids => ids.includes(currentProject)
      ? ids.filter(id => id !== currentProject) : ids);
  }, [currentProject]);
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
      {developer && <span className="environment-dev" data-tooltip="开发环境">DEV</span>}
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
          const active = id === 'plugins' ? isToolPage(w.page)
            : w.page === id || (id === 'task-board' && w.page === 'schedules');
          return (
            <button
              key={id}
              className={`nav-item ${active ? 'active' : ''}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => navigate(active ? w.page : id)}
            >
              <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
              {label}
              {id === 'personal' && !!w.local.assistant?.pending && (
                <span className="personal-count" aria-label={w.local.assistant.pending+' 项待处理'}>
                  {w.local.assistant.pending}
                </span>
              )}
            </button>
          );
        })}
      </nav>
      <div className="projects-caption">
        <button
          className="project-manage-link"
          aria-label="管理项目"
          aria-current={w.page === 'projects' ? 'page' : undefined}
          data-tooltip="查看全部项目，包括已归档项目"
          onClick={() => navigate('projects')}
        >
          项目
          <ChevronRight size={12} />
        </button>
        {w.page !== 'projects' && <button
          className="icon-button"
          aria-label="新建项目"
          data-tooltip="新建项目"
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
                  data-tooltip={p.name}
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
                  data-tooltip="项目配置与新建会话"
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
                    const workbench = !s.messageCount && s.title === '新会话'
                      ? expertTeamById(s.expertTeamChoice) : undefined;
                    return (
                      <div key={s.id} className={`session-row ${selected ? 'selected' : ''}`}>
                        <button
                          className="session-item"
                          aria-current={selected ? 'true' : undefined}
                          aria-description={workbench?.name}
                          data-tooltip={workbench ? `${s.title} · ${workbench.name}` : s.title}
                          onClick={() => {
                            w.openSession(s.id);
                            close();
                          }}
                        >
                          <span>
                            {s.title}
                            {workbench && <small aria-hidden="true"> · {workbenchLabels[workbench.id].name}</small>}
                          </span>
                          {s.pinned && (
                            <Pin className="session-pin" size={12} aria-label="已置顶" role="img" />
                          )}
                          {sessionRunning(s) ? (
                            <LoaderCircle className="session-running spin" size={13} strokeWidth={2.5}
                              aria-label="正在执行" role="img" />
                          ) : completedSessions.has(s.id) ? (
                            <span className="session-complete" aria-label="任务已完成" role="img" data-tooltip="任务已完成" />
                          ) : null}
                        </button>
                        <button
                          type="button"
                          className="session-row-more icon-button"
                          aria-label={`快速管理会话 ${s.title}`}
                          aria-description={workbench?.name}
                          aria-haspopup="dialog"
                          data-tooltip="管理会话"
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
            <div className="account" data-tooltip={w.cloud.user.name}>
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
