import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Folder,
  Globe,
  PanelRight,
  RotateCw,
  Shield,
  UserRound,
} from 'lucide-react';
import type { useBrowserProfiles } from './BrowserProfiles';
import type { BrowserPanelEvent, BrowserProfile, PanelTarget } from '../desktop';
import { useWorkspace } from '../context';
import { previewMode, userTask, type BrowserMode } from './browser-routing';
import type { ChatMessage } from '../../../../packages/shared/types';
import './browser-panel.css';

type PageTab = {
  profile?: BrowserProfile;
  token: string;
  url?: string;
  target?: PanelTarget;
  name: string;
};
export function useBrowserChoice(owner: string, messages: ChatMessage[], isolatedSession?: string) {
  // A new isolated chat starts in the panel even when system links are the
  // user's normal preference. Explicit changes stay local to this chat.
  const key = 'lightmao.browser.default.' + owner + (isolatedSession ? '.' + isolatedSession : '');
  const [stored, store] = useState<{ key: string; mode: BrowserMode }>();
  const [dismissed, dismiss] = useState('');
  let preference: BrowserMode = 'panel';
  try {
    if (localStorage.getItem(key) === 'system') preference = 'system';
  } catch {}
  if (stored?.key === key) preference = stored.mode;
  const task = userTask(messages);
  const mode = task && dismissed !== task.id ? previewMode(preference, task.text) : preference;
  return {
    mode,
    preference,
    choose(value: BrowserMode) {
      store({ key, mode: value });
      dismiss(task?.id ?? '');
      try {
        localStorage.setItem(key, value);
      } catch {}
    },
  };
}

export function BrowserChoice({
  mode,
  preference,
  choose,
  profiles,
}: ReturnType<typeof useBrowserChoice> & { profiles: ReturnType<typeof useBrowserProfiles> }) {
  const [open, set] = useState(false),
    root = useRef<HTMLDivElement>(null),
    button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) set(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const name = mode !== preference ? '本次内置' : mode === 'system' ? '系统浏览器' : '内置浏览器';
  const profileLabel = profiles.selected.id === 'isolated'
    ? '隔离 · 仅本会话'
    : '共享 · ' + (profiles.selected.id === 'shared' ? '默认档案' : profiles.selected.name);
  return (
    <div
      className="browser-choice"
      ref={root}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) set(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          set(false);
          button.current?.focus();
        }
      }}
    >
      <button ref={button} aria-expanded={open} data-tooltip="网页默认打开方式" onClick={() => set(!open)}>
        <Globe size={15} />
        {name}
        {mode === 'panel' && profiles.selected && (
          <span className="browser-selected-profile">
            {profiles.selected.id !== 'shared' && profiles.selected.id !== 'isolated' && '共享 · '}
            {profiles.selected.name}
          </span>
        )}
        <ChevronDown size={13} />
      </button>
      {open && (
        <section aria-label="网页默认打开方式">
          <small>链接打开方式</small>
          {(
            [
              ['panel', '内置浏览器', '在右栏打开', PanelRight],
              ['system', '系统浏览器', '用系统默认浏览器打开', ExternalLink],
            ] as const
          ).map(([value, title, hint, Icon]) => (
            <button
              key={value}
              data-tooltip={hint}
              aria-pressed={value === preference}
              onClick={() => {
                choose(value);
                set(false);
                button.current?.focus();
              }}
            >
              <Icon size={17} />
              <span>{title}</span>
              {value === preference && <Check size={16} />}
            </button>
          ))}
          {mode !== preference && <p>本次任务指定使用内置浏览器</p>}
          <hr />
          <button
            onClick={() => {
              set(false);
              profiles.manage();
            }}
            aria-label="浏览器档案"
            aria-haspopup="dialog"
            aria-description={profileLabel}
            data-tooltip={profileLabel}
          >
            <UserRound size={17} />
            <span>浏览器档案</span>
            <small>{profileLabel}</small>
            <ChevronRight size={14} />
          </button>
          <button
            disabled={profiles.creating}
            data-tooltip="使用另一个账号，保留当前会话的登录"
            onClick={() => {
              set(false);
              void profiles.newIsolated();
            }}
          >
            <Shield size={17} />
            <span>新建隔离会话</span>
          </button>
          <details>
            <summary>网页预览规则</summary>
            <p>上述设置适用于链接和 HTML 文件。轻喵交付的网页始终在右栏展示。</p>
          </details>
        </section>
      )}
    </div>
  );
}

// Live pages and URLs must never enter persisted artifact paths or sync to another device.
export function useBrowserTabs(
  scope: string,
  enabled: boolean,
  reveal: () => void,
  empty: () => void,
) {
  const w = useWorkspace();
  const [state, set] = useState<{ scope: string; tabs: PageTab[]; selected: string }>({
    scope,
    tabs: [],
    selected: '',
  });
  const active = enabled && state.scope === scope;
  const tabs = active ? state.tabs : [];
  const selected = active ? state.selected : '';
  const remove = useCallback(
    (token: string) => {
      set((prev) => {
        if (prev.scope !== scope || !prev.tabs.some((t) => t.token === token)) return prev;
        const rest = prev.tabs.filter((t) => t.token !== token);
        return {
          ...prev,
          tabs: rest,
          selected: token === prev.selected ? (rest.at(-1)?.token ?? '') : prev.selected,
        };
      });
    },
    [scope],
  );
  function select(token: string) {
    set((prev) => ({ ...prev, selected: token }));
    if (token) reveal();
  }
  function add(item: PageTab) {
    set((prev) => {
      const all = prev.scope === scope ? prev.tabs : [];
      const match = all.find(
        (t) =>
          t.token === item.token ||
          (!t.target &&
            !item.target &&
            t.url === item.url &&
            t.profile?.id === item.profile?.id &&
            t.profile?.userAgent === item.profile?.userAgent),
      );
      return { scope, tabs: match ? all : [...all, item], selected: match?.token ?? item.token };
    });
    reveal();
  }
  function openUrl(url: string, profile?: BrowserProfile) {
    if (
      tabs.length >= 8 &&
      !tabs.some(
        (t) =>
          !t.target &&
          t.url === url &&
          t.profile?.id === profile?.id &&
          t.profile?.userAgent === profile?.userAgent,
      )
    ) {
      w.notify('请先关闭一个网页标签。');
      return;
    }
    add({
      token: crypto.randomUUID(),
      url,
      profile,
      name: (profile ? profile.name + ' · ' : '') + new URL(url).host,
    });
  }
  const owned = useRef(new Set<string>());
  const listener = useRef<(e: BrowserPanelEvent) => void>(() => {});
  listener.current = (e) => {
    if (e.type === 'agent') {
      const { owner, session, project, entry } = e.target;
      if (owner !== w.cloud.user.id || session !== w.session?.id || project !== w.session.projectId)
        return;
      owned.current.add(e.token);
      add({
        token: e.token,
        target: e.target,
        url: e.address,
        profile: e.profile,
        name:
          entry?.split('/').at(-1) ??
          (e.profile ? e.profile.name + ' · ' : '') + new URL(e.address!).host,
      });
    }
    if (e.type === 'closed') {
      owned.current.delete(e.token);
      if (tabs.length === 1 && selected === e.token) empty();
      remove(e.token);
    }
  };
  useLayoutEffect(() => {
    if (!enabled) {
      set({ scope, tabs: [], selected: '' });
      return;
    }
    set((prev) => (prev.scope === scope ? prev : { scope, tabs: [], selected: '' }));
    const api = window.lightmaoDesktop?.browserPanel;
    const stop = api?.subscribe((e) => listener.current(e));
    return () => {
      stop?.();
      for (const token of owned.current) void api?.command('close', token);
      owned.current.clear();
    };
  }, [scope, enabled]);
  return {
    tabs,
    selected,
    select,
    openUrl,
    close: (token: string) => {
      if (tabs.length === 1 && selected === token) empty();
      remove(token);
      if (tabs.some((t) => t.token === token && t.target))
        void window.lightmaoDesktop?.browserPanel?.command('close', token);
    },
  };
}

export type PageLink = { profile?: BrowserProfile | null; address?: string; local?: string };
export function BrowserPage({
  url,
  profile,
  manage,
  entry,
  agent,
  active,
  onBrowse,
  onClose,
  children,
}: {
  url?: string;
  profile?: BrowserProfile;
  manage?: () => void;
  entry?: string;
  agent?: string;
  active: boolean;
  onBrowse: (link: PageLink, external: boolean) => void;
  onClose?: () => void;
  children?: React.ReactNode;
}) {
  const api = window.lightmaoDesktop!.browserPanel!;
  const workspace = useWorkspace();
  const owner = workspace.cloud.user.id;
  const project = workspace.session?.projectId;
  const session = workspace.session?.id;
  const surface = useRef<HTMLDivElement>(null);
  const [token, setToken] = useState(''),
    [attempt, retry] = useState(0);
  const [error, fail] = useState(''),
    [page, report] = useState<Extract<BrowserPanelEvent, { type: 'state' }>>();
  const callbacks = useRef({ onBrowse, onClose });
  callbacks.current = { onBrowse, onClose };
  useLayoutEffect(() => {
    const id = agent ?? crypto.randomUUID();
    let alive = true;
    setToken(id);
    fail('');
    report(undefined);
    const stop = api.subscribe((event) => {
      if (event.token !== id) return;
      if (event.type === 'state') report(event);
      if (event.type === 'error') fail(event.error);
      if (event.type === 'link')
        callbacks.current.onBrowse(entry ? event : { ...event, profile: profile ?? null }, false);
      if (event.type === 'closed' && !agent) callbacks.current.onClose?.();
    });
    if (!agent)
      void api
        .command(entry ? 'preview' : 'open', id, !entry && profile ? { owner, project, session, url, profile } : url)
        .catch(() => {
          if (alive) fail('无法打开网页，请检查地址或关闭其他标签后重试。');
        });
    return () => {
      alive = false;
      stop();
      if (!agent) void api.command('close', id);
    };
  }, [agent, api, url, entry, attempt, owner, project, session, profile]);
  useLayoutEffect(() => {
    if (!token || !active || error) return;
    let prev = '',
      frame = 0;
    // Native child views are above DOM overlays. Hide before a modal, tab
    // switch or collapse. Moving the divider also invalidates Agent observations.
    const update = () => {
      const node = surface.current;
      const rect = node?.getBoundingClientRect();
      const bounds =
        rect &&
        rect.width > 0 &&
        rect.height > 0 &&
        !document.hidden &&
        !document.querySelector('[aria-modal="true"],dialog[open],.modal-overlay')
          ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          : null;
      const key = JSON.stringify(bounds);
      if (key !== prev) {
        prev = key;
        if (bounds && bounds.x > 320)
          document.body.style.setProperty('--browser-left', bounds.x + 'px');
        else document.body.style.removeProperty('--browser-left');
        void api.command('layout', token, bounds);
      }
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    if (surface.current) resize.observe(surface.current);
    const mutation = new MutationObserver(schedule);
    mutation.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden', 'class', 'open', 'aria-modal'],
    });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      document.body.style.removeProperty('--browser-left');
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', update);
      void api.command('layout', token, null);
    };
  }, [token, active, error, api]);
  const address = page?.address ?? (entry ? undefined : url);
  let path = entry;
  if (entry && page?.local) {
    try {
      path = decodeURIComponent(page.local);
    } catch {}
  }
  const label = path ?? address ?? '正在打开网页';
  return (
    <div className="browser-page" hidden={!active}>
      <div className="browser-toolbar" aria-busy={page?.loading}>
        {(
          [
            ['back', '后退', ArrowLeft, !page?.back],
            ['forward', '前进', ArrowRight, !page?.forward],
            ['reload', '刷新', RotateCw, false],
          ] as const
        ).map(([op, name, Icon, disabled]) => (
          <button
            key={op}
            className="icon-button"
            disabled={disabled}
            data-tooltip={name}
            aria-label={name}
            onClick={() => (error && !agent ? retry((n) => n + 1) : void api.command(op, token))}
          >
            <Icon size={16} />
          </button>
        ))}
        <div className="browser-address" data-tooltip={label}>
          {entry ? <Folder size={15} /> : <Globe size={15} />}
          <input
            aria-label="当前网页地址"
            readOnly
            value={label}
            onFocus={(e) => e.target.select()}
          />
        </div>
        {manage && !entry && profile && (
          <button
            className="profile-chip"
            aria-label="切换浏览器档案"
            data-tooltip={'当前档案 · ' + profile.name}
            onClick={manage}
          >
            <UserRound size={14} />
            <span>{profile.name}</span>
          </button>
        )}
        {children}
        <button
          className="icon-button"
          data-tooltip="在系统浏览器中打开"
          aria-label="在系统浏览器中打开"
          onClick={() => onBrowse({ address, local: entry ? page?.local : undefined }, true)}
        >
          <ExternalLink size={17} />
        </button>
      </div>
      {error ? (
        <div className="browser-error" role="alert">
          {error}
          {!agent && (
            <button className="text-button" onClick={() => retry((n) => n + 1)}>
              重试
            </button>
          )}
        </div>
      ) : (
        <div className="browser-surface" ref={surface}>
          {(!page || page.loading) && <span role="status">正在加载网页…</span>}
        </div>
      )}
    </div>
  );
}

export const BrowserLinks = createContext<{
  browse: (link: PageLink, external: boolean, entry: string, run?: string | null) => void;
  close: (path: string) => void;
} | null>(null);
