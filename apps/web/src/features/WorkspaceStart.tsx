import { useEffect, useId, useRef, useState } from 'react';
import {
  Activity,
  Aperture,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Images,
  PanelTop,
  Route,
  Search,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import type { Project, SessionView } from '../../../../packages/shared/types';
import { linkedProjectFile } from './project-preview-paths';
import type { SessionVersion } from './message-files';
import type { ArtifactTabState, WorkspaceSection } from './workspace-tabs';
import './workspace-start.css';

type Choice = {
  id: string;
  title: string;
  detail: string;
  icon: LucideIcon;
  open: () => void;
};

export function WorkspaceStart({
  session,
  sessionFiles,
  project,
  state,
  files,
  directory,
  sections,
  select,
  openFile,
  openFolder,
  openTab,
  openUrl,
  systemBrowser,
}: {
  session: SessionView;
  sessionFiles: ReadonlyMap<string, SessionVersion>;
  project?: Project;
  state: ArtifactTabState;
  files: { name: string; type: string }[];
  directory: string;
  sections: { id: WorkspaceSection; label: string }[];
  select: (tab: WorkspaceSection) => void;
  openFile: (path: string, sessionVersion?: SessionVersion) => void;
  openFolder: (path: string) => void;
  openTab: (path: string) => void;
  openUrl?: (url: string) => void;
  systemBrowser?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [popup, setPopup] = useState<'search' | 'hover' | 'open'>();
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const openButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const action = (id: WorkspaceSection, title: string, icon: LucideIcon, detail = ''): Choice => ({
    id,
    title,
    icon,
    detail,
    open: () => select(id),
  });
  const material = sections.find(({ id }) => id === 'reference' || id === 'media');
  const activity = sections.find(({ id }) => id === 'activity');
  const run = action('activity', '运行', Activity, activity?.label);
  const tools = [
    action('canvas', '画布', Aperture),
    run,
    ...(material ? [action(material.id, '素材', Images, material.label)] : []),
    action('files', '文件', Folder),
    action('session-files', '会话文件', FileText),
    action('preview', '预览', PanelTop),
    ...sections
      .filter(({ id }) => id !== 'activity' && id !== material?.id)
      .map(({ id, label }) =>
        action(id, label, id === 'trace' ? Route : id === 'collaboration' ? UsersRound : Images),
      ),
  ];
  const entries = new Map<string, Choice>();
  if (project) {
    for (const tab of state.tabs) {
      entries.set(tab.path, {
        id: tab.path,
        title: tab.media?.name || tab.path.split('/').at(-1)!,
        detail: '已打开',
        icon: FileText,
        open: () => openTab(tab.path),
      });
    }
    for (const [path, version] of sessionFiles) {
      if (entries.has(path)) continue;
      entries.set(path, {
        id: path,
        title: path.split('/').at(-1)!,
        detail: version === 'current' ? '会话文件' : '会话文件 · 第 ' + version + ' 版',
        icon: FileText,
        open: () => openFile(path, version),
      });
    }
    const addPath = (path: string, folder = false) => {
      if (entries.has(path)) return;
      entries.set(path, {
        id: path,
        title: path.split('/').at(-1)!,
        detail: folder ? '文件夹' : path.includes('/') ? path : '项目文件',
        icon: folder ? Folder : FileText,
        open: () => (folder ? openFolder(path) : openFile(path)),
      });
    };
    for (const message of session.messages) {
      if (message.role !== 'assistant') continue;
      if (message.sample && !entries.has('关卡设计.md')) {
        entries.set('关卡设计.md', {
          id: '关卡设计.md',
          title: '森林入口 · 关卡设计.md',
          detail: '项目文件',
          icon: FileText,
          open: () => openFile('关卡设计.md'),
        });
      }
      for (const match of message.text.matchAll(/\]\(([^)\n]+)\)/g)) {
        const path = linkedProjectFile(match[1], project.root);
        if (path) addPath(path);
      }
    }
    for (const file of files)
      addPath(
        directory === '.' ? file.name : directory + '/' + file.name,
        file.type === 'directory',
      );
  }
  const recommended = entries.get(state.active) ??
    entries.values().next().value ?? { ...run, title: '活动记录', detail: session.title };
  const term = query.trim().toLowerCase();
  const results = [...entries.values(), ...tools]
    .filter((item) => !term || (item.title + ' ' + (item.detail || '工作区')).toLowerCase().includes(term))
    .slice(0, 6);
  if (/^https?:\/\//i.test(term)) {
    try {
      const url = new URL(query.trim());
      if (!url.username && !url.password && url.href.length <= 2048) {
        results.unshift({
          id: 'url',
          title: url.host,
          detail: systemBrowser ? '在系统浏览器中打开' : '在右栏打开',
          icon: Globe,
          open: async () => {
            try {
              if (openUrl) { openUrl(url.href); setPopup(undefined); return; }
              if (!window.lightmaoDesktop?.openWebUrl) throw Error();
              await window.lightmaoDesktop.openWebUrl(url.href);
              setPopup(undefined);
            } catch {
              setError('无法打开网址，请检查地址或重启轻喵');
            }
          },
        });
      }
    } catch {
      /* The address is still being typed. */
    }
  }
  const searching = popup === 'search';
  const menuOpen = popup === 'hover' || popup === 'open';
  useEffect(() => {
    // A hover preview leaves keyboard focus in the previous pane.
    if (popup !== 'hover') return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) setPopup(undefined);
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [popup]);
  const active = Math.min(cursor, results.length - 1);
  useEffect(() => {
    if (searching) list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, searching]);
  return (
    <div
      className="workspace-start"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && popup) {
          event.stopPropagation();
          if (popup === 'open') openButton.current?.focus({ preventScroll: true });
          setPopup(undefined);
        }
      }}
    >
      <div className="workspace-start-body">
        <div className="workspace-search">
          <Search size={15} aria-hidden />
          <input
            role="combobox"
            aria-label="搜索文件或输入 URL"
            aria-autocomplete="list"
            aria-controls={searching ? listId : undefined}
            aria-expanded={searching}
            aria-activedescendant={searching && active >= 0 ? listId + active : undefined}
            placeholder="搜索文件或输入 URL"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onFocus={() => setPopup('search')}
            onClick={() => setPopup('search')}
            onBlur={() => {
              if (searching) setPopup(undefined);
            }}
            onChange={(event) => {
              setError('');
              setPopup('search');
              setQuery(event.target.value);
              setCursor(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setPopup('search');
                const step = event.key === 'ArrowDown' ? 1 : -1;
                if (results.length) setCursor((active + step + results.length) % results.length);
              } else if (event.key === 'Enter' && searching) {
                event.preventDefault();
                results[active]?.open();
              }
            }}
          />
          {searching && (
            <div
              className="workspace-suggestions"
              ref={list}
              role="listbox"
              id={listId}
              onMouseDown={(event) => event.preventDefault()}
            >
              {results.map((item, i) => (
                <button
                  type="button"
                  key={i + item.id}
                  id={listId + i}
                  role="option"
                  tabIndex={-1}
                  aria-selected={active === i}
                  onClick={item.open}
                  data-tooltip={item.title + ' · ' + (item.detail || '工作区')}
                >
                  <item.icon size={15} />
                  <span>{item.title}</span>
                  <small>— {item.detail || '工作区'}</small>
                </button>
              ))}
              {(!results.length || error) && <p role="status">{error || '未找到匹配项'}</p>}
            </div>
          )}
        </div>
        <div
          className="workspace-open"
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse' && popup === 'hover') setPopup(undefined);
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setPopup(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setPopup('open');
            requestAnimationFrame(() => {
              const buttons = Array.from(menu.current?.querySelectorAll('button') ?? []);
              const index = buttons.findIndex((button) => button === document.activeElement);
              const next = index < 0 ? (step === 1 ? 0 : buttons.length - 1) : index + step;
              buttons.at(next % buttons.length)?.focus();
            });
          }}
        >
          <button
            type="button"
            ref={openButton}
            className="workspace-open-trigger"
            aria-controls={menuOpen ? menuId : undefined}
            aria-expanded={menuOpen}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse' && !popup) setPopup('hover');
            }}
            onClick={() => setPopup(popup === 'open' ? undefined : 'open')}
          >
            <FolderOpen size={16} aria-hidden />
            打开
          </button>
          {menuOpen && (
            <div
              className="workspace-start-menu"
              ref={menu}
              id={menuId}
              role="group"
              aria-label="打开方式"
              onFocus={() => setPopup('open')}
            >
              {tools.map((item) => (
                <button type="button" key={item.id} onClick={item.open}>
                  {item.title}
                  {item.detail && <small>{item.detail}</small>}
                </button>
              ))}
            </div>
          )}
        </div>
        <h3>推荐</h3>
        <button className="workspace-recent" onClick={recommended.open}>
          <recommended.icon size={17} />
          <span>
            {recommended.title}
            <small>{recommended.detail}</small>
          </span>
        </button>
      </div>
    </div>
  );
}
