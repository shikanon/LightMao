import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Aperture, Bot, FileText, Files, Film, Folder, Globe, Image, RefreshCw, SquarePen, X } from 'lucide-react';
import { isCanvasDocument, isWebDocument } from '../../../../packages/shared/artifacts';
import { ArtifactViewer, SessionFilePreview } from './ArtifactViewer';
import type { SessionVersion } from './message-files';
import type { WorkspaceRef } from '../../../../packages/shared/session-workspace';
import { api, currentAuthUser } from '../api';
import { hasDesktopActions, openProjectDocument, revealProjectPath } from '../desktop';
import { projectMediaKind, type CanvasInput, type CanvasItem } from './media-canvas-state';
import { ConversationMediaPreview } from './ConversationMedia';
import {
  artifactStorageKey,
  closeArtifact,
  emptyArtifactTabs,
  readArtifactTabs,
  updateArtifactView,
  type ArtifactTabState,
  type ArtifactViewState,
  type WorkspaceScope,
} from './workspace-tabs';

type StoredLayout = { revision: number; value: unknown; updatedAt?: string };
export function useArtifactTabs(scope: WorkspaceScope, persistent = false) {
  const key = artifactStorageKey(scope);
  const initial = useMemo(() => {
    try {
      const saved = localStorage.getItem(key),
        meta = saved ? JSON.parse(saved)._sync : undefined;
      return {
        value: saved
          ? readArtifactTabs(saved)
          : {
              ...emptyArtifactTabs(),
              panelOpen: !window.matchMedia('(max-width: 1020px)').matches,
            },
        revision: Number.isInteger(meta?.revision) ? Math.max(0, meta.revision) : 0,
        pending: meta?.pending === true,
      };
    } catch {
      return { value: emptyArtifactTabs(), revision: 0, pending: false };
    }
  }, [key]);
  const [record, setRecord] = useState({ key, value: initial.value });
  const value = record.key === key ? record.value : initial.value;
  const [syncTick, setSyncTick] = useState(0),
    [notice, setNotice] = useState({ key, text: '' });
  const activeScope = useRef(scope);
  activeScope.current = scope;
  const activeKey = useRef(key);
  activeKey.current = key;
  const sync = useMemo(
    () => ({
      revision: initial.revision,
      version: initial.pending ? 1 : 0,
      saved: 0,
      hydrated: !persistent,
      busy: false,
      conflict: false,
      value: initial.value,
    }),
    [key, persistent],
  );
  sync.value = value;
  const writeCache = useCallback(() => {
    try {
      localStorage.setItem(
        key,
        JSON.stringify({
          ...sync.value,
          _sync: { revision: sync.revision, pending: sync.version > sync.saved },
        }),
      );
    } catch {
      /* A full local cache never prevents previewing. */
    }
  }, [key, sync]);
  const saveRemote = useCallback(async (): Promise<void> => {
    if (
      !persistent ||
      !scope.session ||
      (activeScope.current.session === scope.session && activeScope.current.project !== scope.project) ||
      !sync.hydrated ||
      sync.busy ||
      sync.conflict ||
      sync.version <= sync.saved ||
      currentAuthUser() !== scope.owner
    )
      return;
    const version = sync.version,
      snapshot = sync.value;
    sync.busy = true;
    try {
      const result = await api<StoredLayout>(
        `/local/sessions/${scope.session}/ui-state/artifacts?projectId=${encodeURIComponent(scope.project)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ revision: sync.revision, value: snapshot }),
          signal: AbortSignal.timeout(6000),
        },
      );
      sync.revision = result.revision;
      sync.saved = version;
      if (activeKey.current === key) setNotice({ key, text: '' });
    } catch (error) {
      sync.conflict = true;
      if (activeKey.current === key)
        setNotice({
          key,
          text:
            (error as { status?: number }).status === 409
              ? '另一个窗口更新了布局；当前调整已保留。'
              : '布局已暂存在当前窗口。',
        });
    } finally {
      sync.busy = false;
      writeCache();
      if (activeKey.current === key) setSyncTick((tick) => tick + 1);
      else if (sync.version > sync.saved && !sync.conflict) queueMicrotask(() => void saveRemote());
    }
  }, [persistent, scope.session, scope.owner, key, sync, writeCache]);
  const update = useCallback(
    (change: (state: ArtifactTabState) => ArtifactTabState) => {
      if (activeKey.current !== key) {
        // Old media pause events save their own scope and cannot replace another chat.
        try {
          sync.value = change(readArtifactTabs(localStorage.getItem(key)));
          sync.version++;
          writeCache();
          void saveRemote();
        } catch {
          /* Scoped metadata only. */
        }
        return;
      }
      sync.version++;
      setRecord((previous) => ({
        key,
        value: change(previous.key === key ? previous.value : sync.value),
      }));
    },
    [key, sync, writeCache, saveRemote],
  );
  useEffect(() => {
    if (!persistent || !scope.session || !scope.owner) return;
    const controller = new AbortController(),
      startedAtVersion = sync.version;
    let live = true;
    void api<StoredLayout>(`/local/sessions/${scope.session}/ui-state/artifacts?projectId=${encodeURIComponent(scope.project)}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
    })
      .then((remote) => {
        if (!live || currentAuthUser() !== scope.owner) return;
        const remoteValue = remote.value
          ? readArtifactTabs(JSON.stringify(remote.value))
          : undefined;
        if (sync.version === startedAtVersion && !initial.pending && remoteValue) {
          sync.value = remoteValue;
          setRecord({ key, value: remoteValue });
        } else if (
          sync.version > sync.saved &&
          remote.value &&
          remote.revision !== sync.revision &&
          JSON.stringify(remoteValue) !== JSON.stringify(sync.value)
        ) {
          sync.conflict = true;
          setNotice({ key, text: '另一个窗口更新了布局；当前调整已保留。' });
        } else if (remoteValue && JSON.stringify(remoteValue) === JSON.stringify(sync.value))
          sync.saved = sync.version;
        sync.revision = remote.revision;
        sync.hydrated = true;
        writeCache();
        setSyncTick((tick) => tick + 1);
      })
      .catch(() => {
        if (live && !controller.signal.aborted) {
          sync.hydrated = true;
          sync.conflict = true;
          setNotice({ key, text: '布局已暂存在当前窗口。' });
          setSyncTick((tick) => tick + 1);
        }
      });
    return () => {
      live = false;
      controller.abort();
      writeCache();
      void saveRemote();
    };
  }, [key, persistent, scope.session, scope.owner]);
  useEffect(() => {
    const cacheTimer = setTimeout(writeCache, 120),
      remoteTimer = setTimeout(() => void saveRemote(), 450);
    const flush = () => {
      writeCache();
      void saveRemote();
    };
    window.addEventListener('beforeunload', flush);
    return () => {
      clearTimeout(cacheTimer);
      clearTimeout(remoteTimer);
      window.removeEventListener('beforeunload', flush);
    };
  }, [key, value, syncTick, writeCache, saveRemote]);
  const resync = useCallback(async () => {
    if (!persistent || currentAuthUser() !== scope.owner) return;
    try {
      const remote = await api<StoredLayout>(`/local/sessions/${scope.session}/ui-state/artifacts?projectId=${encodeURIComponent(scope.project)}`);
      sync.revision = remote.revision;
      sync.hydrated = true;
      sync.conflict = false;
      sync.version++;
      await saveRemote();
    } catch {
      if (activeKey.current === key) setNotice({ key, text: '暂时无法同步，当前布局仍保留。' });
    }
  }, [persistent, scope.owner, scope.session, sync, saveRemote, key]);
  return {
    key,
    value,
    update,
    notice: notice.key === key ? notice.text : '',
    resync,
    restoring: persistent && !!scope.session && !sync.hydrated,
  };
}

export function ArtifactTabStrip({ state, update, visible, pages, onSelect, onLastClose }: {
  pages?: ReturnType<typeof import('./BrowserPanel').useBrowserTabs>;
  onSelect?: () => void;
  onLastClose?: () => void;
  state: ArtifactTabState;
  update: (change: (state: ArtifactTabState) => ArtifactTabState) => void;
  visible: boolean;
}) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const canvas = '/canvas';
  const selected = pages?.selected || (state.section === 'canvas' ? canvas : state.section === 'preview' ? state.active : '');
  const keys = [canvas, ...state.tabs.map((tab) => tab.path), ...(pages?.tabs.map(t=>t.token)??[])];
  useEffect(() => {
    if (visible) buttons.current.get(selected)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, visible]);
  const select = (key: string) => {
    if(pages?.tabs.some(t=>t.token===key))return pages.select(key);
    onSelect?.();
    update((value) => key === canvas
    ? { ...value, section: 'canvas' }
    : { ...value, active: key, section: 'preview' });
  };
  const close = (path: string) => {
    if(pages?.tabs.some(t=>t.token===path))return pages.close(path);
    const next = closeArtifact(state, path);
    if(path===selected && !next.active && isWebDocument(path)){
      if(pages?.tabs.length) pages.select(pages.tabs.at(-1)!.token);
      else onLastClose?.();
    }
    update((value) => {
      const revised = closeArtifact(value, path);
      return revised.section === 'preview' && !revised.active
        ? { ...revised, section: 'canvas' } : revised;
    });
    if (path === selected) queueMicrotask(() => buttons.current.get(next.active || canvas)?.focus());
  };
  return <div className="artifact-tab-strip" role="tablist" aria-label="画布与产物">
    {keys.map((key, index) => {
      const page=pages?.tabs[index-state.tabs.length-1];
      const tab = state.tabs[index - 1], name = page?.name ?? tab?.media?.name ?? tab?.path ?? '画布';
      const media = tab?.media?.kind ?? (tab && projectMediaKind(tab.path));
      const Icon = page?.target ? Bot : page ? Globe : isCanvasDocument(key) ? Aperture : media === 'video' ? Film : media === 'image'
        ? Image : isWebDocument(key) ? Globe : /\.(pdf|docx)$/i.test(key) ? Files : FileText;
      return <div key={index ? `file:${key}` : 'canvas'}
        className={`artifact-tab${key === selected ? ' active' : ''}${tab||page ? '' : ' pinned-canvas-tab'}`}>
        <button
          ref={(element) => {
            if (element) buttons.current.set(key, element);
            else buttons.current.delete(key);
          }}
          role="tab" aria-selected={key === selected} aria-label={name}
          tabIndex={(selected || canvas) === key ? 0 : -1} data-tooltip={page?.target ? 'Agent 演示 · ' + name : name}
          onClick={() => select(key)}
          onKeyDown={(event) => {
            let next: number | undefined;
            if (event.key === 'ArrowLeft') next = (index + keys.length - 1) % keys.length;
            if (event.key === 'ArrowRight') next = (index + 1) % keys.length;
            if (event.key === 'Home') next = 0;
            if (event.key === 'End') next = keys.length - 1;
            if (next !== undefined) {
              event.preventDefault();
              select(keys[next]);
              buttons.current.get(keys[next])?.focus();
            } else if (event.key === 'Delete' && (tab||page)) {
              event.preventDefault();
              close(key);
            }
          }}
        >{(tab||page) && <Icon size={14} />}<span>{page ? name : tab ? tab.media?.name || key.split('/').at(-1) : '画布'}</span></button>
        {(tab||page) && <button className="artifact-tab-close" aria-label={`关闭 ${name}`} data-tooltip={page || isWebDocument(key) ? '关闭网页标签' : '关闭产物标签'}
          onClick={() => close(key)}><X size={12} /></button>}
      </div>;
    })}
  </div>;
}

export function ArtifactTabs({
  projectId,
  sessionId,
  sessionFiles,
  openSessionFile,
  state,
  update,
  perform,
  visible = true,
  cover,
  openCanvas,
  openMediaCanvas,
  openOriginal,
  reference,
}: {
  projectId: string;
  sessionId: string;
  sessionFiles: ReadonlyMap<string, SessionVersion>;
  openSessionFile: (file: WorkspaceRef) => void;
  state: ArtifactTabState;
  update: (change: (state: ArtifactTabState) => ArtifactTabState) => void;
  perform: <T>(work: () => Promise<T>, success?: string) => Promise<T | undefined>;
  visible?: boolean;
  cover?: { path: string; content: ReactNode };
  openCanvas?: (path: string) => void;
  openMediaCanvas?: (media: CanvasInput) => void;
  openOriginal?: (media: CanvasInput) => void;
  reference?: (items: CanvasItem[], signal: AbortSignal) => Promise<void>;
}) {
  const [visited, setVisited] = useState<string[]>(() => (state.active ? [state.active] : []));
  useEffect(() => {
    if (state.active)
      setVisited((previous) =>
        [
          ...previous.filter(
            (path) => path !== state.active && state.tabs.some((tab) => tab.path === path),
          ),
          state.active,
        ],
      );
  }, [state.active, state.tabs.length]);
  // New tabs mount immediately; inactive heavy viewers are not preloaded.
  const mounted = new Set(
    [
      ...visited.filter((path) => state.tabs.some((tab) => tab.path === path)),
      ...(state.active ? [state.active] : []),
    ].slice(-3),
  );
  // Keep browser navigation and form state when switching past the media cache limit.
  if (window.lightmaoDesktop?.browserPanel)
    for (const tab of state.tabs) if (isWebDocument(tab.path) && visited.includes(tab.path)) mounted.add(tab.path);
  const changeView = useCallback(
    (path: string, view: ArtifactViewState) =>
      update((value) => updateArtifactView(value, path, view)),
    [update],
  );
  return (
    <div className="artifact-workspace">
      {state.tabs
        .filter((tab) => mounted.has(tab.path))
        .map((tab) => tab.media ? (
          <div className="artifact-tab-pane media-file-pane" role="tabpanel" key={tab.path}
            aria-label={tab.media.name} hidden={!visible || state.active !== tab.path}>
            <header><strong>{tab.media.name}</strong>
              {openMediaCanvas && <button className="text-button canvas-attachment-action"
                onClick={() => openMediaCanvas(tab.media!)}><SquarePen size={14} /> 在画布中编辑</button>}
            </header>
            <ConversationMediaPreview item={tab.media} scope={{ projectId, sessionId }} active={visible && state.active === tab.path} />
          </div>
        ) : (
          <ArtifactPane
            key={projectId + ':' + tab.path}
            projectId={projectId}
            sessionId={sessionId}
            sessionVersion={tab.sessionVersion ?? (tab.resultRunId === undefined ? sessionFiles.get(tab.path) : undefined)}
            openSessionFile={openSessionFile}
            tab={tab}
            cover={cover?.path === tab.path ? cover.content : undefined}
            active={visible && state.active === tab.path}
            openCanvas={openCanvas}
            openOriginal={openOriginal}
            reference={reference}
            changeView={changeView}
            refresh={() =>
              update((value) => ({
                ...value,
                tabs: value.tabs.map((item) =>
                  item.path === tab.path
                    ? { ...item, revision: item.revision + 1, view: {} }
                    : item,
                ),
              }))
            }
            perform={perform}
          />
        ))}
    </div>
  );
}

function ArtifactPane({
  cover,
  projectId,
  sessionId,
  sessionVersion,
  openSessionFile,
  tab,
  active,
  changeView,
  refresh,
  perform,
  openCanvas,
  openOriginal,
  reference,
}: {
  projectId: string;
  sessionId: string;
  sessionVersion?: SessionVersion;
  openSessionFile: (file: WorkspaceRef) => void;
  tab: ArtifactTabState['tabs'][number];
  cover?: ReactNode;
  active: boolean;
  changeView: (path: string, view: ArtifactViewState) => void;
  refresh: () => void;
  perform: <T>(work: () => Promise<T>, success?: string) => Promise<T | undefined>;
  openCanvas?: (path: string) => void;
  openOriginal?: (media: CanvasInput) => void;
  reference?: (items: CanvasItem[], signal: AbortSignal) => Promise<void>;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const initialScroll = useRef(tab.view.scrollTop || 0);
  const onViewStateChange = useCallback(
    (view: ArtifactViewState) => changeView(tab.path, view),
    [tab.path, changeView],
  );
  useEffect(() => {
    if (active && scroll.current && initialScroll.current) {
      scroll.current.scrollTop = initialScroll.current;
      const timer = setTimeout(() => {
        if (scroll.current) scroll.current.scrollTop = initialScroll.current;
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [active]);
  return (
    <div
      className={`artifact-tab-pane${isCanvasDocument(tab.path) ? ' canvas-document-pane' : ''}`}
      role="tabpanel"
      aria-label={tab.path}
      hidden={!active}
      ref={scroll}
      onScroll={(event) => {
        initialScroll.current = event.currentTarget.scrollTop;
        onViewStateChange({ scrollTop: event.currentTarget.scrollTop });
      }}
    >
      <article className="artifact-document">
        {sessionVersion !== undefined ? (
          <SessionFilePreview key={sessionVersion + ':' + tab.revision} sessionId={sessionId}
            path={tab.path} version={sessionVersion} refresh={refresh} open={openSessionFile} />
        ) : <>
          <div className="preview-file-name" hidden={!!window.lightmaoDesktop?.browserPanel && isWebDocument(tab.path)}>
            <span className="artifact-path" data-tooltip={tab.path}>
              {tab.path}
            </span>
            {openCanvas && projectMediaKind(tab.path) && (
              <button className="text-button canvas-attachment-action" onClick={() => openCanvas(tab.path)}>
                <SquarePen size={14} /> 在画布中编辑
              </button>
            )}
            {hasDesktopActions() && /\.(txt|md|markdown|json|csv)$/i.test(tab.path) && (
              <button
                className="text-button"
                onClick={() => void perform(() => openProjectDocument(projectId, tab.path, sessionId))}
              >
                外部打开
              </button>
            )}
            {hasDesktopActions() && (
              <button
                className="icon-button"
                aria-label="在文件管理器中显示文件"
                onClick={() => void perform(() => revealProjectPath(projectId, tab.path, sessionId))}
              >
                <Folder size={14} />
              </button>
            )}
            <button className="icon-button" aria-label="更新预览" data-tooltip="更新预览" onClick={refresh}>
              <RefreshCw size={14} />
            </button>
          </div>
          {cover}
          <ArtifactViewer
            key={projectId + tab.path + tab.revision}
            projectId={projectId}
            sessionId={sessionId}
            path={tab.path}
            resultRunId={tab.resultRunId}
            openOriginal={openOriginal}
            reference={reference}
            refresh={refresh}
            active={active}
            viewState={tab.view}
            onViewStateChange={onViewStateChange}
          />
        </>}
      </article>
    </div>
  );
}
