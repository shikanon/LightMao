import { useState, useEffect, useCallback, useRef } from 'react';
import { useVoiceAgent } from './features/useVoiceAgent';
import { isProjectAvailable } from '../../../packages/shared/project-state';
import { usePhoneRemote } from './features/PhoneRemote';
import {
  PanelLeft,
  PanelLeftClose,
  ArrowRight,
  X,
  Settings2,
  Search,
  Eye,
  EyeOff,
  Mail,
  LockKeyhole,
  UserRound,
} from 'lucide-react';
import type {
  CloudBootstrap,
  LocalBootstrap,
  Session,
  SessionView,
} from '../../../packages/shared/types';
import type { ExpertTeamChoice } from '../../../packages/shared/expert-teams';
import { currentPluginCatalog } from '../../../packages/shared/builtin-plugins';
import {
  api,
  post,
  setToken,
  hasToken,
  refreshAccess,
  setAuthUser,
  currentAuthUser,
  displayError,
  ApiError,
} from './api';
import { Workspace, type CatFoodBalance, type Page, type SkillTrial } from './context';
import type { AccountUsage, BillingOverview } from '../../../packages/shared/account';
import { Logo, LogoMark, Toast, Spinner } from './components/UI';
import { Sidebar } from './components/Sidebar';
import { UpdateNotice } from './components/DesktopUpdate';
import { CommandPalette } from './components/CommandPalette';
import { WorkspaceToolbar } from './components/WindowsCaption';
import { useIdleDream } from './features/useIdleDream';
import { useSessionNotifications } from './features/useSessionNotifications';
import { Workbench } from './features/Workbench';
import { PersonalAgent } from './features/personal/PersonalAgent';
import type { PersonalLocation } from '../../../packages/shared/personal-agent';
import { seedConversationDraft } from './features/useDesktopComposer';
import { seedBrowserProfile } from './features/BrowserProfiles';
import { browserPreference, browserPreferenceKey } from './features/browser-routing';
import { ComputerPreview } from './features/ComputerPreview';
import { Assets } from './features/Assets';
import { ToolCenter } from './features/ToolCenter';
import { isToolPage } from './features/toolNavigation';
import { Settings, SettingsNavigation, type SettingsSection } from './features/Settings';
import { Projects } from './features/Projects';
import { TaskBoard } from './features/TaskBoard';
import { Sessions, type HistoryFilter } from './features/Sessions';
import {
  hasBackendSettings,
  switchDesktopProfile,
  hasDesktopActions,
  hasDesktopPet,
  hasDesktopSkin,
  desktopBackendStatus,
  signalDesktopPet,
  signalDesktopPetOnce,
  type BackendConnectionStatus,
} from './desktop';
import { BackendConnection } from './features/BackendConnection';
let initialLogin: Promise<void> | undefined;
async function initialize() {
  if (!initialLogin)
    initialLogin = (async () => {
      if (hasToken() && !currentAuthUser()) {
        try {
          const upgraded = await post<{ token: string; user: { id: string } }>('/api/auth/upgrade');
          setToken(upgraded.token, upgraded.user.id);
        } catch (error) {
          if (!(error instanceof ApiError) || ![401, 409].includes(error.status)) throw error;
        }
      }
      if (!hasToken()) await refreshAccess();
    })();
  return initialLogin;
}

export function App() {
  const [backend, setBackend] = useState<BackendConnectionStatus>(),
    [editing, setEditing] = useState(false),
    [error, setError] = useState('');
  const native = hasBackendSettings();
  useEffect(() => {
    if (!native) return;
    let active = true;
    void desktopBackendStatus()
      .then((value) => {
        if (active) setBackend(value);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    const configure = () => setEditing(true);
    window.addEventListener('lightmao:configure-backend', configure);
    return () => {
      active = false;
      window.removeEventListener('lightmao:configure-backend', configure);
    };
  }, [native]);
  if (native && (!backend || !backend.configured || editing)) {
    if (!backend && !error)
      return (
        <div className="loading-screen">
          <Logo />
          <Spinner />
        </div>
      );
    return (
      <BackendConnection
        setup
        onCancel={backend?.configured ? () => setEditing(false) : undefined}
      />
    );
  }
  return <WorkspaceApp />;
}
function useCatFood(owner: string | undefined, activeRuns: string, checkedFor?: string) {
  const estimate = useRef<{
    owner: string;
    end?: string;
    remaining: number;
    total: number;
  } | undefined>(undefined);
  const [balance, setBalance] = useState<CatFoodBalance & { owner: string }>();
  useEffect(() => {
    if (!owner) {
      estimate.current = undefined;
      setBalance(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    const refresh = async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const { remainingTokens, current, activeFoodTotal } = await api<BillingOverview>(
          '/api/account/billing', { signal },
        );
        if (signal.aborted) return;
        if (remainingTokens !== null && !Number.isFinite(remainingTokens)) {
          setBalance(undefined);
          return;
        }
        // Older servers only publish the starting amount for the plan itself.
        const extra = remainingTokens !== null && remainingTokens > 0 &&
          current?.remaining !== remainingTokens;
        const total = activeFoodTotal ?? (!extra ? current?.tokens : undefined) ?? undefined;
        const balance = { owner, remaining: remainingTokens, total, checkedFor };
        if (!extra || total !== undefined || remainingTokens === null) {
          estimate.current = undefined;
          setBalance(balance);
          return;
        }
        // For legacy mixed balances, reuse the estimate while spending down the
        // same pool. Don't query the full usage history on every polling tick.
        const previous = estimate.current;
        if (previous?.owner === owner && previous.end === current?.endsAt &&
            remainingTokens <= previous.remaining) {
          previous.remaining = remainingTokens;
          setBalance({ ...balance, total: previous.total, estimated: true });
          return;
        }
        setBalance(balance);
        const usage = await api<AccountUsage>('/api/account/usage', { signal }).catch(() => undefined);
        const spent = usage?.deductedFood;
        if (signal.aborted || spent === undefined || !Number.isFinite(spent) || spent < 0) return;
        const estimatedTotal = remainingTokens + spent;
        estimate.current = { owner, end: current?.endsAt, remaining: remainingTokens, total: estimatedTotal };
        setBalance({ ...balance, total: estimatedTotal, estimated: true });
      } catch {
        if (!signal.aborted) setBalance(undefined);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, activeRuns ? 15_000 : 60_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [owner, activeRuns, checkedFor]);
  return balance?.owner === owner ? balance : undefined;
}

function WorkspaceApp() {
  const [cloud, setCloud] = useState<CloudBootstrap>(),
    [local, setLocal] = useState<LocalBootstrap>(),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [toast, setToast] = useState('');
  const [page, setPage] = useState<Page>('workspace'),
    [activeSessionId, setActiveSessionId] = useState(''),
    [navOpen, setNavOpen] = useState(false),
    [workspaceCollapsed, setWorkspaceCollapsed] = useState(() => {
      if (hasDesktopActions()) return false;
      try {
        return localStorage.getItem('lightmao.sidebar.collapsed') === '1';
      } catch {
        return false;
      }
    }),
    [paletteOpen, setPaletteOpen] = useState(false);
  const [historyTarget, setHistoryTarget] = useState<{ filter: HistoryFilter; key: number }>({
    filter: { state: 'active' },
    key: 0,
  });
  const [historyRevision, setHistoryRevision] = useState(0);
  const settingsOpen =
    page === 'settings' && (hasDesktopActions() || hasDesktopPet() || hasDesktopSkin());
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const [settingsCollapsed, setSettingsCollapsed] = useState(false);
  // Keep explicitly opened previews while navigating, but start every PC window in chat view.
  const [openPreviews, setOpenPreviews] = useState(() => new Set<string>());
  const togglePreview = useCallback((key: string, open: boolean) => {
    setOpenPreviews((previous) => {
      const next = new Set(previous);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const sidebarCollapsed = settingsOpen ? settingsCollapsed : workspaceCollapsed;
  const setSidebarCollapsed = settingsOpen ? setSettingsCollapsed : setWorkspaceCollapsed;
  const returnPage = useRef<Page>('workspace');
  useEffect(() => {
    if (page === 'settings') return;
    returnPage.current = page;
    setSettingsSection('general');
    setSettingsCollapsed(false);
  }, [page]);
  const [creatingSession, setCreatingSession] = useState(false);
  const [focus, setFocus] = useState<{ sessionId: string; messageId?: string; owner: string; draft?: string; skillId?: string }>();
  const [personalFocus, setPersonalFocus] = useState<{ owner: string; location: PersonalLocation }>();
  useEffect(() => {
    if (page !== 'personal' || !cloud) setPersonalFocus(undefined);
  }, [page, cloud?.user.id]);
  const consumeDraft = useCallback(() => {
    setFocus(value => value?.draft || value?.skillId ? { ...value, draft: undefined, skillId: undefined } : value);
  }, []);
  useEffect(() => {
    if (page !== 'workspace') consumeDraft();
  }, [page, consumeDraft]);
  const mobileNavTrigger = useRef<HTMLButtonElement>(null);
  const closeNav = () => {
    if (!navOpen) return;
    setNavOpen(false);
    mobileNavTrigger.current?.focus({ preventScroll: true });
  };
  const selection = useRef({ id: '', owner: '' }),
    refreshVersion = useRef(0);
  const sessionCache = useRef<{ owner: string; value: SessionView } | undefined>(undefined);
  const [sessionData, setSessionData] = useState<{ owner: string; value: SessionView }>(),
    [sessionLoading, setSessionLoading] = useState(false),
    [sessionError, setSessionError] = useState('');
  const select = useCallback((id: string, owner: string) => {
    selection.current = { id, owner };
    setActiveSessionId(id);
  }, []);
  const acceptSession = useCallback((owner: string, value: SessionView) => {
    if (
      currentAuthUser() !== owner ||
      selection.current.owner !== owner ||
      selection.current.id !== value.id
    )
      return;
    const previous = sessionCache.current;
    if (
      previous?.owner === owner &&
      previous.value.id === value.id &&
      (previous.value.revision || 0) > (value.revision || 0)
    ) {
      setSessionLoading(false);
      setSessionError('');
      return;
    }
    const next = { owner, value };
    sessionCache.current = next;
    setSessionData(next);
    setSessionLoading(false);
    setSessionError('');
  }, []);
  const notify = useCallback((text: string) => setToast(text), []);
  const clearMissingSession = useCallback((owner: string, id: string, error: unknown) => {
    if (!(error instanceof ApiError) || error.code !== 'SESSION_NOT_FOUND' ||
        selection.current.owner !== owner || selection.current.id !== id) return false;
    sessionStorage.removeItem(`lightmao.active.${owner}`);
    sessionCache.current = undefined;
    setSessionData(undefined);
    setSessionError('');
    setSessionLoading(false);
    select('', owner);
    notify('该会话已清理或不再可用');
    return true;
  }, [notify, select]);
  useEffect(() => {
    const invalid = (event: Event) => {
      setToken('');
      setCloud(undefined);
      setLocal(undefined);
      setError((event as CustomEvent<string>).detail || '请重新登录');
    };
    window.addEventListener('lightmao:auth-expired', invalid);
    return () => window.removeEventListener('lightmao:auth-expired', invalid);
  }, []);
  useEffect(() => {
    if (hasDesktopActions()) return;
    try {
      localStorage.setItem('lightmao.sidebar.collapsed', workspaceCollapsed ? '1' : '0');
    } catch {
      /* ignore storage errors */
    }
  }, [workspaceCollapsed]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && key === 'k' && !event.altKey && !event.shiftKey) {
        if (
          document.querySelector(
            'dialog[open], [role="dialog"][aria-modal="true"]:not(.command-palette)',
          )
        )
          return;
        event.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (
        mod &&
        key === 'b' &&
        !event.altKey &&
        !event.shiftKey &&
        !document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        event.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setSidebarCollapsed]);
  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(''), 3200);
      return () => clearTimeout(t);
    }
  }, [toast]);
  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current,
      owner = currentAuthUser(),
      selected = selection.current.owner === owner ? selection.current.id : '';
    const view = selected
      ? api<SessionView>(`/local/sessions/${encodeURIComponent(selected)}`)
          .then((value) => ({ value, error: undefined }))
          .catch((error: Error) => ({ value: undefined, error }))
      : Promise.resolve({ value: undefined, error: undefined });
    const [c, l, detail] = await Promise.all([
      api<CloudBootstrap>('/api/bootstrap'),
      api<LocalBootstrap>(
        `/local/bootstrap${selected ? '?sessionId=' + encodeURIComponent(selected) : ''}`,
      ),
      view,
    ]);
    if (
      version !== refreshVersion.current ||
      !hasToken() ||
      (currentAuthUser() && currentAuthUser() !== c.user.id)
    )
      return;
    setAuthUser(c.user.id);
    setCloud(currentPluginCatalog(c));
    setLocal(l);
    const saved = sessionStorage.getItem(`lightmao.active.${c.user.id}`);
    if (selection.current.owner !== c.user.id || !selection.current.id) {
      const active = new Set(l.projects.filter(isProjectAvailable).map((p) => p.id));
      const recent = l.sessions.find((s) => !s.archivedAt && active.has(s.projectId));
      const previous = l.sessions.find((s) => s.id === saved);
      select(
        previous && !active.has(previous.projectId) ? recent?.id || '' : saved || recent?.id || '',
        c.user.id,
      );
    }
    if (detail.value) acceptSession(c.user.id, detail.value);
    else if (
      detail.error &&
      selection.current.id === selected &&
      selection.current.owner === c.user.id
    ) {
      if (clearMissingSession(c.user.id, selected, detail.error)) return;
      setSessionError(detail.error.message);
      setSessionLoading(false);
    }
  }, [select, acceptSession, clearMissingSession]);

  usePhoneRemote(cloud?.user.id, refresh);
  // Background decisions can arrive after the user has left the conversation.
  // Poll just the local counters, without invoking a model or changing focus.
  useEffect(() => {
    const owner = cloud?.user.id;
    if (!owner || page === 'personal') return;
    const controller = new AbortController();
    let busy = false;
    const update = async () => {
      if (busy || controller.signal.aborted || currentAuthUser() !== owner) return;
      busy = true;
      try {
        const overview = await api<NonNullable<LocalBootstrap['assistant']>>(
          '/local/personal/overview', { signal: controller.signal },
        );
        if (controller.signal.aborted || currentAuthUser() !== owner) return;
        setLocal(prev => !prev || JSON.stringify(prev.assistant) === JSON.stringify(overview)
          ? prev : { ...prev, assistant: overview });
      } catch { /* The next tick or bootstrap will reconcile the counters. */ }
      finally { busy = false; }
    };
    const timer = window.setInterval(update, local?.assistant?.active ? 4000 : 15000);
    window.addEventListener('focus', update);
    return () => {
      window.clearInterval(timer);
      controller.abort();
      window.removeEventListener('focus', update);
    };
  }, [cloud?.user.id, page, !!local?.assistant?.active]);
  useEffect(() => {
    if (!cloud?.user.id || !local?.assistant?.observe || !window.lightmaoDesktop) return;
    const controller = new AbortController();
    const tick = () => {
      void api('/local/personal/activity/observe', {
        method: 'POST', body: '{}', signal: controller.signal,
      }).catch(() => {});
    };
    tick();
    const timer = window.setInterval(tick, 10000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [cloud?.user.id, local?.assistant?.observe]);
  useIdleDream(
    cloud?.user.id,
    local?.sessions.find(s => s.id === activeSessionId && !s.archivedAt)?.projectId,
    local?.sessions.some(s => !!s.activeRunId),
  );
  const observedPetRuns = useRef<typeof local>(undefined);
  useEffect(() => {
    const previous = observedPetRuns.current;
    observedPetRuns.current = local;
    const sessions = local?.sessions ?? [];
    const oldSessions = new Map(previous?.sessions.map((session) => [session.id, session]));
    for (const session of sessions) {
      if (local?.assistant?.sessions.includes(session.id)) continue;
      const old = oldSessions.get(session.id);
      if (
        old?.activeRunId &&
        !session.activeRunId &&
        session.status === 'completed' &&
        session.workMode !== 'plan' &&
        session.workMode !== 'goal'
      )
        signalDesktopPetOnce('complete', old.activeRunId);
    }
    const working = sessions.some((session) => !!session.activeRunId);
    if (working !== !!previous?.sessions.some((session) => !!session.activeRunId))
      signalDesktopPet(working ? 'working' : 'idle');
  }, [local]);

  const watchingOtherRun = !!local?.sessions.some(
    (session) => session.boardPending || session.goalPending ||
      (session.activeRunId && (page !== 'workspace' || session.id !== activeSessionId)),
  );
  useEffect(() => {
    if (!watchingOtherRun) return;
    let stopped = false;
    const poll = async () => {
      await refresh().catch(() => {});
      if (!stopped) timer = window.setTimeout(poll, 3500);
    };
    let timer = window.setTimeout(poll, 3500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [watchingOtherRun, refresh]);

  useEffect(() => {
    if (!activeSessionId || !cloud || selection.current.owner !== cloud.user.id) {
      setSessionLoading(false);
      return;
    }
    const owner = cloud.user.id,
      id = activeSessionId,
      controller = new AbortController();
    setSessionLoading(true);
    setSessionError('');
    void api<SessionView>(`/local/sessions/${encodeURIComponent(id)}`, {
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) acceptSession(owner, value);
      })
      .catch((error) => {
        if (!controller.signal.aborted && currentAuthUser() === owner) {
          if (clearMissingSession(owner, id, error)) return;
          setSessionLoading(false);
          setSessionError(error.message);
        }
      });
    return () => controller.abort();
  }, [activeSessionId, cloud?.user.id, acceptSession, clearMissingSession]);
  // An archived conversation can expire while it is open for reading.
  const selectedArchive = sessionData?.value.id === activeSessionId && !sessionData.value.pinned
    ? sessionData.value.archivedAt : undefined;
  useEffect(() => {
    const hours = local?.archivedSessionHours;
    if (!hours || !selectedArchive || !cloud || page !== 'workspace') return;
    const due = Date.parse(selectedArchive) + hours * 3_600_000;
    const owner = cloud.user.id;
    const timer = setInterval(() => {
      if (Date.now() < due) return;
      void api<SessionView>(`/local/sessions/${encodeURIComponent(activeSessionId)}`)
        .then((value) => acceptSession(owner, value))
        .catch((error) => clearMissingSession(owner, activeSessionId, error));
    }, 60_000);
    return () => clearInterval(timer);
  }, [selectedArchive, activeSessionId, local?.archivedSessionHours, cloud?.user.id, page, acceptSession, clearMissingSession]);
  // The run stream closes between two queued turns. Watch just that local gap
  // until Workbench can attach to the next stream or the lane goes idle.
  const waitingForBoard =
    page === 'workspace' &&
    sessionData?.owner === cloud?.user.id &&
    sessionData?.value.id === activeSessionId &&
    sessionData.value.boardPending &&
    !sessionData.value.activeRunId;
  useEffect(() => {
    const owner = cloud?.user.id;
    if (!waitingForBoard || !owner) return;
    const controller = new AbortController();
    let timer: number;
    const check = async () => {
      try {
        const next = await api<SessionView>(
          `/local/sessions/${encodeURIComponent(activeSessionId)}`,
          {
            signal: controller.signal,
          },
        );
        if (!controller.signal.aborted) acceptSession(owner, next);
      } catch {
        // A short Agent reconnect must not interrupt a conversation.
      }
      if (!controller.signal.aborted) timer = window.setTimeout(check, 1800);
    };
    timer = window.setTimeout(check, 900);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [waitingForBoard, activeSessionId, cloud?.user.id, acceptSession]);
  useEffect(() => {
    if (cloud && activeSessionId)
      sessionStorage.setItem(`lightmao.active.${cloud.user.id}`, activeSessionId);
  }, [cloud?.user.id, activeSessionId]);
  useEffect(() => {
    void initialize()
      .then(() => (hasToken() ? refresh() : undefined))
      .catch((e) => {
        setError(e.message);
        setToken('');
      })
      .finally(() => setLoading(false));
  }, [refresh]);
  const openSession = useCallback(
    (id: string, messageId?: string, draft?: string, skillId?: string) => {
      setPaletteOpen(false);
      setFocus({ sessionId: id, messageId, draft, skillId, owner: currentAuthUser() });
      if (selection.current.id === id && selection.current.owner === currentAuthUser()) {
        setPage('workspace');
        void refresh().catch((error) => setSessionError(error.message));
        return;
      }
      select(id, currentAuthUser());
      setSessionLoading(true);
      setSessionError('');
      setPage('workspace');
    },
    [select, refresh],
  );
  useEffect(() => window.lightmaoDesktop?.browserPanel?.subscribe((event) => {
    if (event.type !== 'activate' || event.target.owner !== cloud?.user.id) return;
    openSession(event.target.session);
    void refresh().catch(() => {});
  }), [cloud?.user.id, openSession, refresh]);
  const perform = useCallback(
    async <T,>(work: () => Promise<T>, success?: string) => {
      try {
        const result = await work();
        if (success) notify(success);
        return result;
      } catch (e) {
        setError(e instanceof Error ? e.message : '操作失败，请重试');
        return undefined;
      }
    },
    [notify],
  );
  const newSession = useCallback(
    async (projectId?: string, expertTeamChoice?: ExpertTeamChoice, browserMode?: SessionView['browserMode'], draft?: string | SkillTrial) => {
      if (!local?.runtime.online || !cloud || creatingSession) return;
      const usable = local.projects.filter(
        (p) => p.status !== 'archived' && p.access !== 'revoked',
      );
      const current = local.sessions.find((s) => s.id === activeSessionId);
      const selected =
        usable.find((p) => p.id === (projectId || current?.projectId)) ||
        (!projectId ? usable[0] : undefined);
      if (!selected) {
        setPage('projects');
        notify('请先创建项目，或重新连接项目目录');
        return;
      }
      setCreatingSession(true);
      try {
        return await perform(async () => {
          const s = await post<Session>('/local/sessions', {
            projectId: selected.id,
            browserMode,
            ...(expertTeamChoice !== undefined ? { expertTeamChoice } : {}),
          });
          if (typeof draft === 'string' && draft && currentAuthUser() === cloud.user.id) {
            seedConversationDraft({
              ownerId: cloud.user.id,
              backendId: local.runtime.deviceId ? `device:${local.runtime.deviceId}` : window.location.origin,
              projectId: selected.id,
              sessionId: s.id,
            }, draft);
          }
          await refresh();
          if (currentAuthUser() !== cloud.user.id) return false;
          if (typeof draft === 'object') {
            if (draft.sharedProfileId && browserMode === 'shared')
              seedBrowserProfile(cloud.user.id, selected.id, s.id, draft.sharedProfileId);
            openSession(s.id, undefined, draft.task, draft.skillId);
          }
          else openSession(s.id);
          return true;
        });
      } finally {
        setCreatingSession(false);
      }
    },
    [local, cloud, activeSessionId, perform, refresh, openSession, creatingSession, notify],
  );
  const switchSessionProject = useCallback(async (source: SessionView, projectId: string, draft: string) => {
    if (!local?.runtime.online || !cloud || creatingSession || !source.canSwitchProject ||
      source.projectId === projectId || selection.current.id !== source.id) return;
    const owner = cloud.user.id;
    setCreatingSession(true);
    try {
      return await perform(async () => {
        const moved = await post<SessionView>('/local/sessions/' + source.id + '/project', {
          fromProjectId: source.projectId, projectId, revision: source.revision ?? 0,
        });
        if (currentAuthUser() !== owner) return false;
        seedConversationDraft({
          ownerId: owner,
          backendId: local.runtime.deviceId ? 'device:' + local.runtime.deviceId : window.location.origin,
          projectId: moved.projectId,
          sessionId: moved.id,
        }, draft);
        // Apply the acknowledged project immediately, even if cloud refresh is offline.
        acceptSession(owner, moved);
        setLocal(previous => previous && ({
          ...previous,
          sessions: previous.sessions.map(item => item.id === moved.id ? {
            ...item, projectId: moved.projectId, revision: moved.revision,
            updatedAt: moved.updatedAt, expertTeamChoice: moved.expertTeamChoice,
          } : item),
        }));
        if (moved.expertTeamChoice !== source.expertTeamChoice)
          notify('原工作台与目标项目不兼容，已使用项目默认工作台。');
        return selection.current.id === moved.id;
      });
    } finally {
      setCreatingSession(false);
      if (currentAuthUser() === owner) void refresh().catch(() => {});
    }
  }, [local, cloud, creatingSession, perform, acceptSession, refresh, notify]);
  const logout = useCallback(async () => {
    await api('/local/personal/leave', {
      method: 'POST', body: '{}', signal: AbortSignal.timeout(1800),
    }).catch(() => {});
    try {
      await api('/api/logout', { method: 'POST', body: '{}', signal: AbortSignal.timeout(5000) });
    } catch {
    } finally {
      setToken('');
      setCloud(undefined);
      setLocal(undefined);
    }
  }, []);
  const [resourceSource, setResourceSource] = useState<'official' | 'user'>('user');
  const setPageRoute = useCallback((p: Page, source: 'official' | 'user' = 'user') => {
    if (p === 'assets') setResourceSource(source);
    setPage(p);
    history.replaceState(null, '', '/');
  }, []);
  const workspaceReady = !loading && !!cloud && !!local;
  useEffect(() => {
    if (!workspaceReady) return;
    return window.lightmaoDesktop?.onFileMenuAction?.((action) => {
      setPaletteOpen(false);
      setNavOpen(false);
      if (action === 'settings' || action === 'pet') {
        if (action === 'pet') setSettingsSection('pet');
        setSettingsCollapsed(false);
        setPageRoute('settings');
      } else if (action === 'logout') void logout();
    });
  }, [workspaceReady, logout, setPageRoute]);
  const finishLogin = async () => {
    setLoading(true);
    try {
      await refresh();
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };
  const session =
    sessionData && sessionData.owner === cloud?.user.id && sessionData.value.id === activeSessionId
      ? sessionData.value
      : undefined;
  useVoiceAgent({ cloud, local, session: sessionError ? undefined : session }, refresh);
  useEffect(() => {
    const owner = cloud?.user.id;
    if (owner && local?.runtime.online)
      void post('/local/browser-preference', { mode: browserPreference(browserPreferenceKey(owner)) }).catch(() => {});
  }, [cloud?.user.id, local?.runtime.online]);
  const completedSessions = useSessionNotifications(
    cloud?.user.id, local, page === 'workspace' && !loading && !sessionError ? session?.id : undefined,
  );
  const failedMessage = session?.status === 'failed' ? session.messages.at(-1) : undefined;
  const catFood = useCatFood(
    settingsOpen ? undefined : cloud?.user.id,
    local?.sessions.flatMap((s) => s.activeRunId ? [s.activeRunId] : []).sort().join(',') ?? '',
    failedMessage?.runId || failedMessage?.id,
  );
  if (loading)
    return (
      <div className="loading-screen">
        <Logo />
        <Spinner />
        <p>正在打开你的工作空间…</p>
      </div>
    );
  if (!cloud || !local) return <Login error={error} onLogin={finishLogin} />;
  const controlsInTitlebar = sidebarCollapsed || settingsOpen;
  const sidebarButton = (
    <button
      type="button"
      className={controlsInTitlebar ? 'titlebar-icon-btn desktop-only' : 'icon-button desktop-only'}
      aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
      aria-expanded={!sidebarCollapsed}
      aria-controls="workspace-sidebar"
      data-tooltip={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
      data-tooltip-key={navigator.platform.startsWith('Mac') ? '⌘B' : 'Ctrl+B'}
      onClick={() => setSidebarCollapsed((v) => !v)}
    >
      {sidebarCollapsed ? (
        <PanelLeft size={14} />
      ) : (
        <PanelLeftClose size={controlsInTitlebar ? 14 : 17} />
      )}
    </button>
  );
  const commandButton = (className: string, size = 17) => (
    <button
      type="button"
      className={className}
      aria-label="打开命令面板"
      aria-haspopup="dialog"
      aria-expanded={paletteOpen}
      data-tooltip="搜索会话、项目或命令"
      data-tooltip-key={navigator.platform.startsWith('Mac') ? '⌘K' : 'Ctrl+K'}
      onClick={() => setPaletteOpen(true)}
    >
      <Search size={size} aria-hidden="true" />
    </button>
  );
  return (
    <Workspace.Provider
      value={{
        cloud,
        catFood,
        local,
        skills: [...cloud.skills, ...(local.skills || [])],
        session,
        sessionLoading,
        sessionError,
        focusMessageId: focus?.sessionId === activeSessionId ? focus.messageId : undefined,
        pendingDraft: focus?.sessionId === activeSessionId && focus.owner === cloud.user.id ? focus.draft : undefined,
        pendingSkillId: focus?.sessionId === activeSessionId && focus.owner === cloud.user.id ? focus.skillId : undefined,
        consumeDraft,
        activeSessionId,
        page,
        setPage: setPageRoute,
        openPersonalMessage: (location) => {
          setPersonalFocus({ owner: cloud.user.id, location });
          setPageRoute('personal');
        },
        openPersonalSettings: () => {
          setSettingsSection('personal');
          setSettingsCollapsed(false);
          setPageRoute('settings');
        },
        openBilling: () => {
          setSettingsSection('plan');
          setPageRoute('settings');
        },
        openSession,
        refresh,
        notify,
        perform,
        newSession,
        switchSessionProject,
        creatingSession,
        logout,
      }}
    >
      <div
        className={`app-shell ${hasDesktopActions() ? 'desktop-workbench' : ''} ${hasDesktopActions() && navigator.platform.startsWith('Mac') ? 'native-mac' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}
      >
        <WorkspaceToolbar>
          <div className="titlebar-left">
            {controlsInTitlebar && sidebarButton}
            <span className="titlebar-brand">
              <LogoMark size={18} />
              LightMao
            </span>
            {controlsInTitlebar && commandButton('titlebar-icon-btn desktop-only', 14)}
          </div>
          {session?.activeRunId && (
            <div className="titlebar-right" role="status">
              <span className="local-indicator running" />
              <span>执行中</span>
            </div>
          )}
        </WorkspaceToolbar>
        <div className="app-body">
          {navOpen && <div className="nav-scrim" onClick={closeNav} />}
          <div
            id="workspace-sidebar"
            className={`sidebar-holder ${navOpen ? 'open' : ''} ${sidebarCollapsed ? 'collapsed' : ''}`}
          >
            <Sidebar
              completedSessions={completedSessions}
              close={closeNav}
              controls={
                controlsInTitlebar ? undefined : (
                  <>
                    {sidebarButton}
                    {commandButton('icon-button desktop-only')}
                  </>
                )
              }
              settings={
                settingsOpen ? (
                  <SettingsNavigation
                    section={settingsSection}
                    onSelect={(section) => {
                      setSettingsSection(section);
                      closeNav();
                    }}
                    onBack={() => {
                      setPageRoute(returnPage.current);
                      closeNav();
                    }}
                  />
                ) : undefined
              }
            />
          </div>
          <main className="main-area">
            <div className="mobile-toolbar">
              <button
                ref={mobileNavTrigger}
                className="icon-button"
                aria-label="展开导航"
                aria-expanded={navOpen}
                aria-controls="workspace-sidebar"
                onClick={() => {
                  setNavOpen(true);
                  requestAnimationFrame(() =>
                    document
                      .querySelector<HTMLButtonElement>('#workspace-sidebar .mobile-only')
                      ?.focus({ preventScroll: true }),
                  );
                }}
              >
                <PanelLeft size={20} />
              </button>
              <Logo small />
              {commandButton('icon-button mobile-command-btn')}
            </div>
            {page === 'workspace' && (
              <Workbench
                openPreviews={hasDesktopActions() ? openPreviews : undefined}
                onPreviewChange={togglePreview}
              />
            )}
            {page === 'personal' && <PersonalAgent key={cloud.user.id}
              location={personalFocus?.owner === cloud.user.id ? personalFocus.location : undefined} />}
            {(page === 'task-board' || page === 'schedules') && <TaskBoard />}
            {page === 'projects' && <Projects />}
            {isToolPage(page) && <ToolCenter />}
            {page === 'sessions' && (
              <Sessions
                key={historyTarget.key}
                initial={historyTarget.filter}
                revision={historyRevision}
              />
            )}
            {page === 'assets' && <Assets source={resourceSource} />}
            {page === 'settings' && (
              <Settings
                key={settingsSection}
                section={settingsSection}
                withSidebar={settingsOpen}
              />
            )}
          </main>
        </div>
      </div>
      {error && (
        <div className="error-banner" role="alert">
          <span>{displayError(error)}</span>
          <button className="icon-button" aria-label="关闭错误提示" onClick={() => setError('')}>
            <X size={17} />
          </button>
        </div>
      )}
      {paletteOpen && (
        <CommandPalette
          onHistory={(filter) => {
            setHistoryTarget((previous) => ({ filter, key: previous.key + 1 }));
            setPageRoute('sessions');
          }}
          onSessionsChanged={() => setHistoryRevision((value) => value + 1)}
          onClose={() => setPaletteOpen(false)}
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          onTogglePreview={
            page === 'workspace' && session
              ? () => window.dispatchEvent(new Event('lightmao:toggle-preview'))
              : undefined
          }
        />
      )}
      {window.lightmaoDesktop?.onUpdateProgress && <UpdateNotice />}
      {window.lightmaoDesktop?.computerPreview && (
        <div className="background-computer-previews">
          {local.sessions.map(item => item.activeRunId &&
            (page !== 'workspace' || session?.id !== item.id) && (
              <ComputerPreview key={item.activeRunId} run={item.activeRunId} />
            ))}
        </div>
      )}
      {toast && <Toast text={toast} />}
    </Workspace.Provider>
  );
}
function Login({ onLogin, error }: { onLogin: () => Promise<void>; error: string }) {
  const [register, setRegister] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(error),
    [visible, setVisible] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const developer = window.lightmaoDesktop?.profile === 'developer';
  return (
    <main className="login-page">
      <section className="login-intro">
        <Logo />
        <div>
          <h1>
            让每一个想法，
            <br />
            轻盈地成为现实。
          </h1>
          <p lang="en">
            <em>Bring ideas to life, effortlessly.</em>
          </p>
        </div>
      </section>
      <section className="login-form" aria-labelledby="login-title">
        <div>
          <div className="login-heading">
            <h2 id="login-title">
              {register ? '创建 LightMao 账号' : developer ? '登录开发环境' : '欢迎回到 LightMao'}
            </h2>
            {(!developer || !window.lightmaoDesktop?.switchProfile) && hasBackendSettings() && (
              <button
                type="button"
                className="icon-button"
                aria-label="后端连接设置"
                data-tooltip="后端连接设置"
                onClick={() => window.dispatchEvent(new Event('lightmao:configure-backend'))}
              >
                <Settings2 size={18} aria-hidden="true" />
              </button>
            )}
          </div>
          <p>{register ? '注册后即可开始你的第一个项目' : '登录以继续你的项目与对话'}</p>
          <form
            ref={form}
            aria-busy={busy}
            onSubmit={(e) => {
              e.preventDefault();
              if (busy) return;
              setBusy(true);
              setMessage('');
              const data = Object.fromEntries(new FormData(e.currentTarget));
              void post<{ token: string; user: { id: string } }>(
                register ? '/api/auth/register' : '/api/auth/login',
                data,
              )
                .then(async (r) => {
                  setToken(r.token, r.user.id);
                  await onLogin();
                })
                .catch((e) => setMessage(e.message))
                .finally(() => setBusy(false));
            }}
          >
            {register && (
              <div className="login-field">
                <label htmlFor="login-name">称呼</label>
                <div>
                  <UserRound size={17} aria-hidden="true" />
                  <input
                    id="login-name"
                    name="name"
                    required
                    maxLength={60}
                    pattern=".*\S.*"
                    placeholder="如何称呼你"
                    autoComplete="name"
                  />
                </div>
              </div>
            )}
            <div className="login-field">
              <label htmlFor="login-email">邮箱</label>
              <div>
                <Mail size={17} aria-hidden="true" />
                <input
                  id="login-email"
                  name="email"
                  type="email"
                  required
                  maxLength={register ? 200 : undefined}
                  placeholder="you@example.com"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
            </div>
            <div className="login-field">
              {register && <small id="password-length">12 至 200 个字符</small>}
              <label htmlFor="login-password">密码</label>
              <div>
                <LockKeyhole size={17} aria-hidden="true" />
                <input
                  key={register ? 'new' : 'current'}
                  id="login-password"
                  name="password"
                  type={visible ? 'text' : 'password'}
                  required
                  minLength={register ? 12 : 1}
                  maxLength={200}
                  placeholder={register ? '设置密码' : '输入密码'}
                  aria-describedby={register ? 'password-length' : undefined}
                  autoComplete={register ? 'new-password' : 'current-password'}
                  spellCheck={false}
                  autoCapitalize="none"
                />
                <button
                  className="icon-button"
                  type="button"
                  aria-label={visible ? '隐藏密码' : '显示密码'}
                  onClick={() => setVisible(!visible)}
                >
                  {visible ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>
            {message && (
              <p className="inline-error" role="alert">
                {message}
              </p>
            )}
            <button className="button primary full" disabled={busy}>
              {busy ? (
                <>
                  <Spinner />
                  {register ? '正在创建账号…' : '正在登录…'}
                </>
              ) : (
                <>
                  {register ? '创建账号' : '登录'}
                  <ArrowRight size={17} aria-hidden="true" />
                </>
              )}
            </button>
          </form>
          {window.lightmaoDesktop?.switchProfile && (
            <button className="text-button" type="button" disabled={busy}
              onClick={() => void switchDesktopProfile(developer ? 'personal' : 'developer')
                .catch((e) => setMessage(e.message))}>
              切换到{developer ? window.lightmaoDesktop.productionLabel : '开发环境'}
            </button>
          )}
          <button
            className="text-button"
            type="button"
            disabled={busy}
            aria-label={register ? '已有账号？返回登录' : '还没有账号？注册'}
            onClick={() => {
              setMessage('');
              setVisible(false);
              setRegister(!register);
              requestAnimationFrame(() => form.current?.querySelector('input')?.focus());
            }}
          >
            {register ? '已有账号？' : '还没有账号？'}
            <strong>{register ? '返回登录' : '注册'}</strong>
          </button>
        </div>
      </section>
    </main>
  );
}
