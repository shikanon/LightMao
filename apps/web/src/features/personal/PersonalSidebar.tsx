import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ArrowUpRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CirclePause,
  FileAudio,
  FileCode,
  FileImage,
  FileText,
  FileVideo,
  Files,
  Globe,
  ListChecks,
  MessageCircle,
  PanelRight,
  Sheet,
  CircleStop,
} from 'lucide-react';
import {
  workLabels,
  type PersonalSidebarActivity,
  type PersonalSidebarFile,
  type PersonalSidebarPage,
  type PersonalSnapshot,
  type WorkState,
} from '../../../../../packages/shared/personal-agent';
import { outputKind } from '../../../../../packages/shared/run-results';
import { api } from '../../api';
import { useWorkspace } from '../../context';
import { formatTime, Spinner } from '../../components/UI';
import type { PersonalPreviewTarget } from './PersonalFilePreview';
import { base } from './usePersonalDraft';
import './personal-sidebar.css';

const tabs = { activity: '活动会话', files: '文件' };
type Tab = keyof typeof tabs;
type Row = PersonalSidebarActivity | PersonalSidebarFile;

// The sidebar changes line wrapping. Anchor the visible paragraph instead of
// keeping a pixel offset that may now point inside a different reply.
function retainPosition(pane: HTMLElement) {
  if (pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 2)
    return () => {
      pane.scrollTop = pane.scrollHeight;
    };
  const top = pane.getBoundingClientRect().top;
  const visible = (element: Element) => element.getBoundingClientRect().bottom > top;
  const message = Array.from(pane.querySelectorAll('.message[id]')).find(visible);
  const anchor =
    message &&
    (Array.from(message.querySelectorAll('.assistant-body > *')).find(visible) ?? message);
  if (!anchor) return;
  const offset = anchor.getBoundingClientRect().top - top;
  return () => {
    if (anchor.isConnected)
      pane.scrollTop +=
        anchor.getBoundingClientRect().top - pane.getBoundingClientRect().top - offset;
  };
}

export function usePersonalSidebar(owner: string) {
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const key = 'lightmao.personal.sidebar.' + owner;
  const [compact, setCompact] = useState(true);
  const [overlay, setOverlay] = useState(false);
  const [expanded, setExpanded] = useState(() => localStorage.getItem(key) !== 'closed');
  const [tab, select] = useState<Tab>(() =>
    localStorage.getItem(key + '.tab') === 'files' ? 'files' : 'activity',
  );
  useLayoutEffect(() => {
    const pane = container.current!;
    const measure = () => {
      const narrow = pane.clientWidth < 860;
      setCompact(narrow);
      if (!narrow) setOverlay(false);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const open = compact ? overlay : expanded;
  const toggle = useCallback(() => {
    const pane = container.current?.querySelector<HTMLElement>('.conversation > .messages');
    const restore = !compact && pane ? retainPosition(pane) : undefined;
    if (compact) setOverlay(!open);
    else {
      setExpanded(!open);
      localStorage.setItem(key, open ? 'closed' : 'open');
    }
    requestAnimationFrame(() => {
      restore?.();
      const button = open
        ? trigger.current
        : container.current?.querySelector<HTMLButtonElement>('[aria-selected=true]');
      button?.focus({ preventScroll: true });
    });
  }, [compact, open, key]);
  function setTab(tab: Tab) {
    select(tab);
    localStorage.setItem(key + '.tab', tab);
  }
  return { container, trigger, compact, open, toggle, tab, setTab };
}

export function SidebarToggle({ sidebar }: { sidebar: ReturnType<typeof usePersonalSidebar> }) {
  const label = (sidebar.open ? '收起' : '展开') + '活动会话和文件';
  return (
    <button
      ref={sidebar.open ? undefined : sidebar.trigger}
      className="icon-button personal-sidebar-toggle"
      aria-label={label}
      data-tooltip={label}
      aria-expanded={sidebar.open}
      aria-controls={sidebar.open ? 'personal-sidebar' : undefined}
      onClick={sidebar.toggle}
    >
      <PanelRight size={17} />
    </button>
  );
}

const groups: [string, typeof Circle, WorkState[]][] = [
  ['进行中', Circle, ['preparing', 'queued', 'running', 'stopping']],
  ['待处理', CircleAlert, ['planned', 'confirm', 'decision', 'blocked', 'review']],
  ['已暂停', CirclePause, ['paused']],
  ['已回复', MessageCircle, ['reported']],
  ['已完成', CircleCheck, ['completed']],
  ['已结束', CircleStop, ['stopped', 'taken']],
];

function ActivityList({
  items,
  locate,
}: {
  items: PersonalSidebarActivity[];
  locate: (id: string) => void;
}) {
  const w = useWorkspace();
  return groups.map(([label, Icon, states]) => {
    const rows = items.filter((row) => states.includes(row.state));
    if (!rows.length) return null;
    return (
      <section key={label}>
        <h3>{label}</h3>
        {rows.map((row) => (
          <div key={row.id} className="personal-side-row">
            <button
              className="personal-side-item"
              onClick={() => locate(row.messageId)}
              data-tooltip={[row.title, row.detail, '点击定位到消息'].filter(Boolean).join(' · ')}
            >
              <Icon
                size={15}
                aria-hidden="true"
                data-complete={row.state === 'completed' || undefined}
              />
              <span>
                <strong>{row.title}</strong>
                <small>
                  {[
                    row.projectName,
                    label !== workLabels[row.state] && workLabels[row.state],
                    formatTime(row.at),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </span>
            </button>
            {row.sessionId && (
              <button
                className="icon-button"
                onClick={() => w.openSession(row.sessionId!)}
                aria-label={'打开原会话 ' + row.title}
                data-tooltip="打开原会话"
              >
                <ArrowUpRight size={15} />
              </button>
            )}
          </div>
        ))}
      </section>
    );
  });
}

const fileIcons = {
  网页: Globe,
  图片: FileImage,
  视频: FileVideo,
  音频: FileAudio,
  表格: Sheet,
  文档: FileText,
  画布: FileImage,
};
type Preview = (target: PersonalPreviewTarget) => void;
function FileList({ items, preview }: { items: PersonalSidebarFile[]; preview: Preview }) {
  return (
    <section>
      <h3>文件</h3>
      {items.map((file) => {
        const kind = outputKind(file.path);
        const Icon = kind ? fileIcons[kind] : FileCode;
        return (
          <div
            className="personal-side-row"
            key={JSON.stringify([
              file.messageId,
              file.workspace?.id ?? file.path,
              file.sessionVersion,
            ])}
          >
            <button
              className="personal-side-item"
              onClick={() => preview(file)}
              aria-haspopup="dialog"
              data-tooltip={[file.path, file.projectName, file.title].join(' · ')}
            >
              <Icon size={16} aria-hidden="true" />
              <span>
                <strong>{file.path.split(/[\\/]/).at(-1)}</strong>
                <small>
                  <time dateTime={file.at}>{formatTime(file.at)}</time>
                  {typeof file.sessionVersion === 'number' &&
                    ' · 第 ' + file.sessionVersion + ' 版'}
                  {file.projectName && ' · ' + file.projectName}
                </small>
              </span>
            </button>
          </div>
        );
      })}
    </section>
  );
}

// The sidebar has its own pagination. Reading earlier results must not prepend
// messages, move the chat viewport or load the contents of every report.
function SidebarList({
  tab,
  revision,
  preview,
  locate,
}: {
  tab: Tab;
  revision: string;
  preview: Preview;
  locate: (id: string) => void;
}) {
  const [page, setPage] = useState<PersonalSidebarPage<Row>>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef<AbortController | undefined>(undefined);
  const loaded = useRef(0);
  const load = useCallback(
    async (offset = 0) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      setLoading(true);
      setError('');
      try {
        // Keep older pages visible while new work arrives, without combining
        // rows from before and after the change in ordering.
        const items: Row[] = [];
        let nextOffset: number | undefined = offset;
        do {
          const url = base + '/sidebar?tab=' + tab + '&offset=' + nextOffset;
          const next: PersonalSidebarPage<Row> = await api(url, { signal });
          if (signal.aborted) return;
          items.push(...next.items);
          nextOffset = next.nextOffset;
        } while (!offset && nextOffset !== undefined && nextOffset < loaded.current);
        loaded.current = offset + items.length;
        setPage((prev) => ({
          items: offset && prev ? [...prev.items, ...items] : items,
          nextOffset,
        }));
      } catch (e) {
        if (!signal.aborted) setError((e as Error).message);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [tab],
  );
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load, revision]);
  const Icon = tab === 'files' ? Files : ListChecks;
  return (
    <div
      className="personal-side-list"
      role="tabpanel"
      tabIndex={0}
      id="personal-side-list"
      aria-labelledby={'personal-tab-' + tab}
      aria-busy={loading}
    >
      {page &&
        page.items.length > 0 &&
        (tab === 'files' ? (
          <FileList items={page.items as PersonalSidebarFile[]} preview={preview} />
        ) : (
          <ActivityList items={page.items as PersonalSidebarActivity[]} locate={locate} />
        ))}
      {error ? (
        <div className="personal-side-info" role="alert">
          {error}
          <button className="text-button" onClick={() => load()}>
            重新加载
          </button>
        </div>
      ) : loading ? (
        <div className="personal-side-info" role="status">
          <Spinner />
        </div>
      ) : !page?.items.length ? (
        <div className="personal-side-info">
          <Icon size={24} aria-hidden="true" />
          {tab === 'files' ? '轻喵交回的文件会显示在这里' : '交给轻喵的任务会显示在这里'}
        </div>
      ) : (
        page.nextOffset !== undefined && (
          <button className="text-button personal-older" onClick={() => load(page.nextOffset)}>
            加载更多
          </button>
        )
      )}
    </div>
  );
}

export function PersonalSidebar({
  sidebar,
  state,
  profile,
  preview,
  locate,
}: {
  sidebar: ReturnType<typeof usePersonalSidebar>;
  state?: PersonalSnapshot;
  profile: ReactNode;
  preview: Preview;
  locate: (id: string) => void;
}) {
  const { local } = useWorkspace();
  const { compact, tab, setTab, toggle } = sidebar;
  const access = useMemo(
    () =>
      JSON.stringify([
        local.projects.map((p) => [p.id, p.name, p.status, p.access, p.workspaceArchived]).sort(),
        local.sessions.map((s) => [s.id, s.archivedAt]).sort(),
      ]),
    [local.projects, local.sessions],
  );
  const revision = state
    ? [state.next, ...state.works.map((w) => w.id + ':' + w.version)].join()
    : '';
  return (
    <>
      {compact && (
        <button
          className="personal-side-backdrop"
          tabIndex={-1}
          aria-label="返回聊天"
          onClick={toggle}
        />
      )}
      <aside
        id="personal-sidebar"
        className={'personal-sidebar' + (compact ? ' narrow' : '')}
        aria-label="活动会话和文件"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented) toggle();
        }}
      >
        <SidebarToggle sidebar={sidebar} />
        {profile}
        <div className="personal-side-tabs" role="tablist" aria-label="个人助手侧栏">
          {(Object.keys(tabs) as Tab[]).map((id) => (
            <button
              key={id}
              id={'personal-tab-' + id}
              role="tab"
              aria-selected={id === tab}
              aria-controls="personal-side-list"
              tabIndex={id === tab ? 0 : -1}
              onClick={() => setTab(id)}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const next =
                  event.key === 'Home'
                    ? 'activity'
                    : event.key === 'End'
                      ? 'files'
                      : id === 'activity'
                        ? 'files'
                        : 'activity';
                setTab(next);
                document.getElementById('personal-tab-' + next)?.focus();
              }}
            >
              {tabs[id]}
            </button>
          ))}
        </div>
        {state && (
          <SidebarList
            key={[tab, state.historyRevision, access].join()}
            tab={tab}
            revision={revision}
            preview={preview}
            locate={(id) => {
              if (compact) toggle();
              locate(id);
            }}
          />
        )}
      </aside>
    </>
  );
}
