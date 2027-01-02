import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ArrowDown,
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  Copy,
  Download,
  Mic,
  Paperclip,
  Plus,
  Reply,
  X,
} from 'lucide-react';
import {
  workLabels,
  workActionText,
  imNames,
  type PersonalLocation,
  type PersonalMessage,
  type PersonalSnapshot,
  type PersonalWorkView,
} from '../../../../../packages/shared/personal-agent';
import { api, post } from '../../api';
import { useWorkspace } from '../../context';
import { copyText } from '../../clipboard';
import { Markdown } from '../../components/MarkdownContent';
import { LogoMark, Spinner, formatTime } from '../../components/UI';
import { UserBubble, ComposerFrame, SendButton } from '../ConversationParts';
import { ConversationAttachments } from '../ConversationAttachments';
import { BoardResultPanel } from '../BoardResult';
import { webTarget } from '../browser-routing';
import { linkedProjectFile } from '../project-preview-paths';
import { ProjectFileLink } from '../RunResults';
import { SavedOutputs } from '../ExecutionTrace';
import { isProjectAvailable } from '../../../../../packages/shared/project-state';
import { AgentModelSelect } from '../AgentModelSelect';
import { isQuotaError } from '../../../../../packages/shared/quota-error';
import { base, usePersonalDraft } from './usePersonalDraft';
import { PersonalFilePreview, type PersonalPreviewTarget } from './PersonalFilePreview';
import { PersonalSidebar, SidebarToggle, usePersonalSidebar } from './PersonalSidebar';
import './personal.css';

type Request = (url: string, data: unknown) => Promise<boolean>;
type Preview = (target: PersonalPreviewTarget) => void;
const windowId = crypto.randomUUID();
const messageGroupGap = 15 * 60 * 1000;
const messageDay = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai' });
// A search hit can be a single line above the end. Only follow the tail
// when actually at the bottom, allowing for fractional CSS pixels.
const atEnd = (pane: HTMLElement) => pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 2;

function PlanReceipt({ message, request }: { message: PersonalMessage; request: Request }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [needStart, promptStart] = useState(false);
  useEffect(() => {
    const element = anchor.current;
    if (!element) return;
    const scroll = element.closest('.messages');
    const prose = element.parentElement?.querySelector('.personal-prose');
    if (!scroll || !prose) return;
    let visible = false,
      alive = true,
      active = false,
      pending = false,
      done = false,
      viewedStart = false;
    let frame = 0;
    function check() {
      if (
        !alive ||
        pending ||
        done ||
        document.hidden ||
        !(window.lightmaoDesktop?.onWindowActive ? active : document.hasFocus()) ||
        document.querySelector('[role="dialog"][aria-modal="true"]')
      )
        return;
      // On a long plan the scroll-to-bottom behavior can expose only the
      // footer. Require the start and end to be visible in this active window.
      const top = prose!.getBoundingClientRect();
      const bounds = scroll!.getBoundingClientRect();
      if (top.top >= bounds.top - 1 && top.top < bounds.bottom - 16) {
        const start = document.elementFromPoint(top.left + 8, top.top + 6);
        if (prose!.contains(start)) viewedStart = true;
      }
      if (!viewedStart) {
        if (visible) promptStart(true);
        return;
      }
      promptStart(false);
      if (!visible) return;
      const rect = element!.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit !== element) return;
      pending = true;
      void request('/presented', { id: message.id, digest: message.planDigest, windowId }).then(
        (ok) => {
          done = ok;
          pending = false;
        },
      );
    }
    function seen() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(check);
      });
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting;
        seen();
      },
      { threshold: 0.8 },
    );
    observer.observe(element);
    scroll.addEventListener('scroll', seen, { passive: true });
    window.addEventListener('focus', seen);
    document.addEventListener('visibilitychange', seen);
    const unsubscribe = window.lightmaoDesktop?.onWindowActive?.((value) => {
      active = value;
      seen();
    });
    const retry = window.setInterval(seen, 3000);
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      clearInterval(retry);
      scroll.removeEventListener('scroll', seen);
      window.removeEventListener('focus', seen);
      document.removeEventListener('visibilitychange', seen);
      unsubscribe?.();
    };
  }, [message.id, message.planDigest, request]);
  return (
    <>
      <span ref={anchor} className="personal-receipt" aria-hidden="true" />
      {needStart && (
        <button
          className="text-button"
          onClick={() =>
            anchor.current?.parentElement
              ?.querySelector('.personal-prose')
              ?.scrollIntoView({ block: 'start' })
          }
        >
          先查看计划开头
        </button>
      )}
    </>
  );
}

function WorkLine({
  work,
  request,
  preview,
  showReason,
}: {
  work: PersonalWorkView;
  request: Request;
  preview: Preview;
  showReason?: boolean;
}) {
  const w = useWorkspace();
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  async function act(kind: string, fields: object) {
    if (busy) return;
    setBusy(true);
    const success = await request('/' + kind, { id: work.id, version: work.version, ...fields });
    if (success) setChoice('');
    setBusy(false);
  }
  const decision = work.decision;
  const actions = work.allowed.filter((action) => action !== 'takeover');
  const { blockedRunId, sessionId, projectId } = work;
  const project = blockedRunId && w.local.projects.find((p) => p.id === projectId);
  const session = blockedRunId && w.local.sessions.find((s) => s.id === sessionId);
  const needsAuthorization =
    work.state === 'blocked' && /^本机授权已(?:撤销|过期)/.test(work.detail ?? '');
  return (
    <div className="personal-work" data-state={work.state}>
      <div className="personal-inline personal-work-heading">
        {work.sessionId ? (
          <button
            className="text-button personal-project"
            onClick={() => w.openSession(work.sessionId!)}
            data-tooltip="进入原会话继续聊"
          >
            {work.projectName} · {work.title}
            <ArrowUpRight size={13} />
          </button>
        ) : (
          <span>{work.title}</span>
        )}
        <span className="personal-status">
          {work.state === 'blocked' && <CircleAlert size={14} aria-hidden="true" />}
          {workLabels[work.state]}{work.repairRound && ['running', 'queued', 'preparing'].includes(work.state) ? ' · 第 ' + work.repairRound + ' 次补交' : ''}
        </span>
      </div>
      {work.state === 'blocked' && blockedRunId && sessionId && projectId &&
        project && isProjectAvailable(project) && (!session || (!session.archivedAt && session.projectId === projectId)) && (
          <SavedOutputs
            key={blockedRunId}
            blocked={{ id: blockedRunId, sessionId, projectId }}
            openDraft={(workspace) => preview({ projectId, sessionId, path: '报告草稿.md', workspace })}
            onOpen={(path) => preview({ projectId, sessionId, path, runId: blockedRunId })}
          />
        )}
      {work.state === 'running' && work.progress && <div className="personal-prose">{work.progress}</div>}
      {showReason && <div className="personal-prose">{work.detail}</div>}
      {actions.length > 0 && (
        <div className="personal-inline personal-controls">
          {needsAuthorization && (
            <button
              className="text-button personal-action authorize"
              onClick={() => w.setPage('settings')}
            >
              前往设置 <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          )}
          {actions.map((action) => (
            <button
              key={action}
              className={'text-button personal-action ' + action}
              disabled={busy}
              onClick={() => void act('control', { action })}
            >
              {work.state === 'review' && action === 'cancel' ? '结束委托' : workActionText[action]}
            </button>
          ))}
        </div>
      )}
      {decision && (
        <div className="personal-choice">
          <div className="personal-inline">
            {decision.options.map((item, index) => (
              <button
                key={item}
                className="button"
                disabled={busy}
                onClick={() => void act('answer', { answer: { id: decision.id, index } })}
              >
                {item}
              </button>
            ))}
          </div>
          <form
            className="personal-inline"
            onSubmit={(e) => {
              e.preventDefault();
              if (choice.trim())
                void act('answer', { answer: { id: decision.id, customText: choice } });
            }}
          >
            <input
              aria-label="其他回答"
              placeholder="或补充你的选择"
              value={choice}
              maxLength={4000}
              onChange={(e) => setChoice(e.target.value)}
            />
            <button className="text-button" disabled={busy || !choice.trim()}>
              回答
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

// Polls return fresh objects. Typing or receiving a text delta should not
// reparse every report or replace the links under the reader's cursor.
const Answer = memo(
  function Answer({ message: m, preview }: { message: PersonalMessage; preview: Preview }) {
    const w = useWorkspace();
    // Leave plans and private excerpts literal. Never fetch images on display.
    if (m.kind === 'plan')
      return (
        <div className="personal-prose personal-plan">
          {m.text
            .split(/\n\n(?=\d+\. |等你确认后我再安排。)|\n(?=链接　|约束　|验收　|会把你)/)
            .map((part, index) => {
              const label = /^(链接|约束|验收)　/.exec(part);
              if (index && !label && !/^\d+\. /.test(part)) return <div key={index}>{part}</div>;
              return (
                <div className="personal-plan-row" key={index}>
                  <strong>{label?.[1] ?? '计划'}</strong>
                  <div>{label ? part.slice(label[0].length) : part}</div>
                </div>
              );
            })}
        </div>
      );
    if (m.kind === 'error' && isQuotaError(m.text))
      return (
        <div className="quota-stop" role="alert">
          <CircleAlert size={19} aria-hidden="true" />
          <div>
            <strong>猫粮已用完，这次请求未完成</strong>
            <span>原消息已保留。补充猫粮后，可以回复原消息继续。</span>
          </div>
          <button type="button" onClick={w.openBilling}>查看套餐</button>
        </div>
      );
    if (m.localOnly || m.kind === 'error') return <div className="personal-prose">{m.text}</div>;
    // Bind the action to the recorded handoff, never the last project visited
    // or a more recent attempt of the same delegated task.
    const sessionId = m.delivery?.sessionId ?? m.projectSessionId;
    const session = sessionId ? w.local.sessions.find((s) => s.id === sessionId) : undefined;
    const projectId = m.delivery?.projectId ?? session?.projectId;
    const project = projectId && w.local.projects.find((p) => p.id === projectId);
    const context =
      project &&
      sessionId &&
      isProjectAvailable(project) &&
      (!session || (!session.archivedAt && session.projectId === project.id))
        ? {
            root: session?.worktree?.path || project.root,
            files: m.files?.map((path) => ({ path })),
            sessionPaths: m.sessionPaths,
          }
        : undefined;
    const link = ({
      href,
      children,
      'data-session-file': version,
    }: {
      href?: string;
      children?: ReactNode;
      'data-session-file'?: string;
    }) => {
      const path = href && context && linkedProjectFile(href, context.root);
      if (path && projectId && sessionId) {
        const sessionVersion =
          version === 'current' || version === undefined ? version : Number(version);
        return (
          <ProjectFileLink
            path={path}
            title={'预览 ' + path}
            onOpen={() => preview({
              projectId, sessionId, path, sessionVersion,
              runId: m.delivery?.runId, sourceId: m.delivery && m.source,
            })}
          />
        );
      }
      const url = href && !href.includes('••••') && webTarget(href);
      if (!url) return <span>{children}</span>;
      return (
        <a
          className="personal-web-link"
          target="_blank"
          rel="noopener noreferrer"
          href={url}
          onClick={(event) => {
            const desktop = window.lightmaoDesktop;
            if (context && projectId && sessionId && desktop?.browserPanel) {
              event.preventDefault();
              w.openSession(sessionId, m.source, undefined, { preview: { projectId, url } });
            } else if (desktop?.openWebUrl) {
              event.preventDefault();
              void w.perform(() => desktop.openWebUrl!(url));
            }
          }}
        >
          {children}
        </a>
      );
    };
    return (
      <Markdown
        autoLinks
        projectFiles={context}
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: link,
        }}
      >
        {m.text}
      </Markdown>
    );
  },
  ({ message: a, preview: openA }, { message: b, preview: openB }) =>
    openA === openB && (a === b ||
    (a.id === b.id &&
      a.text === b.text &&
      a.kind === b.kind &&
      a.localOnly === b.localOnly &&
      a.source === b.source &&
      a.projectSessionId === b.projectSessionId &&
      a.delivery?.projectId === b.delivery?.projectId &&
      a.delivery?.sessionId === b.delivery?.sessionId &&
      a.delivery?.runId === b.delivery?.runId &&
      a.sessionPaths?.join('\0') === b.sessionPaths?.join('\0') &&
      a.files?.join('\0') === b.files?.join('\0'))),
);

type ReportContent = Pick<PersonalMessage, 'text' | 'sessionPaths'>;
async function reportContent(m: PersonalMessage, signal?: AbortSignal): Promise<ReportContent> {
  if (!m.report?.more) return m;
  return api<ReportContent>(base + '/messages/' + encodeURIComponent(m.id) + '/report', { signal });
}

function LongReport({ message, preview }: { message: PersonalMessage; preview: Preview }) {
  const [full, setFull] = useState<ReportContent>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  async function read(download: boolean) {
    if (busy) return;
    const controller = new AbortController();
    request.current = controller;
    setFailed(false);
    setBusy(true);
    try {
      const content = await reportContent(message, controller.signal);
      if (controller.signal.aborted) return;
      if (!download) {
        setFull(content);
        return;
      }
      const file = new Blob([content.text], { type: 'text/markdown;charset=utf-8' });
      const link = document.createElement('a');
      link.download = (message.delivery?.title || '完整报告').replace(/[\\/:*?"<>|]/g, '-') + '.md';
      link.href = URL.createObjectURL(file);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <Answer message={full ? { ...message, ...full } : message} preview={preview} />
      <div className="personal-inline personal-report">
        {!full && <span>以上为节选，全文共 {message.report?.length.toLocaleString()} 字。</span>}
        {!full && (
          <button className="text-button" disabled={busy} onClick={() => void read(false)}>
            展开完整报告
          </button>
        )}
        <button className="text-button" disabled={busy} onClick={() => void read(true)}>
          <Download size={13} /> 下载完整报告 (.md)
        </button>
        {busy && <span role="status">正在读取报告…</span>}
        {failed && <span role="alert">暂时无法读取完整报告，请重试或检查原会话是否可用。</span>}
      </div>
    </>
  );
}

function merge(
  state: PersonalSnapshot | undefined,
  next: PersonalSnapshot,
  earlier = false,
): PersonalSnapshot {
  if (!state || next.historyRevision > state.historyRevision) return next;
  if (next.historyRevision < state.historyRevision) return state;
  if (!earlier && next.next < state.next) return state;
  const map = new Map([...state.messages, ...next.messages].map((m) => [m.id, m]));
  const history = Array.from(map.values()).sort((x, y) => x.seq - y.seq);
  const works = new Map(next.works.map((item) => [item.id, item]));
  for (const old of state.works)
    if (old.version > (works.get(old.id)?.version ?? -1) ||
        (old.version === works.get(old.id)?.version &&
          (old.progressSeq ?? 0) > (works.get(old.id)?.progressSeq ?? 0))) works.set(old.id, old);
  return {
    ...(earlier ? state : next),
    messages: history,
    works: [...works.values()],
    hasEarlier: history[0]?.id === next.messages[0]?.id ? next.hasEarlier : state.hasEarlier,
  };
}

// Per renderer window. Retain only an anchor and pixel offset, never message text.
let reading: { owner: string; id: string; offset: number; revision: number } | undefined;
type Destination = { target: PersonalLocation; offset?: number; revision?: number };

export function PersonalAgent({ location }: { location?: PersonalLocation }) {
  const w = useWorkspace();
  const owner = w.cloud.user.id;
  const draft = usePersonalDraft(owner, w.notify);
  const { restore } = draft;
  const [state, setState] = useState<PersonalSnapshot>();
  const [error, setError] = useState('');
  const [commandError, setCommandError] = useState('');
  const [older, setOlder] = useState(false);
  const [lastJump, setLastJump] = useState('');
  const [highlight, setHighlight] = useState('');
  const [destination, navigate] = useState<Destination | undefined>(() =>
    reading?.owner === owner
      ? { target: { id: reading.id }, offset: reading.offset, revision: reading.revision }
      : undefined,
  );
  useLayoutEffect(() => {
    if (location) navigate({ target: location });
  }, [location]);
  const [delivery, openDelivery] = useState<PersonalMessage['delivery']>();
  const [file, preview] = useState<PersonalPreviewTarget>();
  const closePreview = useCallback(() => preview(undefined), []);
  const sidebar = usePersonalSidebar(owner);
  const [follow, setFollow] = useState(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const seq = useRef(0);
  const lastActive = useRef(0);
  const latest = useRef(w);
  latest.current = w;
  const current = useRef(state);
  current.current = state;
  const apply = useCallback(
    (next: PersonalSnapshot, history = false) => {
      if (!history) restore(next.draft);
      setState((previous) => merge(previous, next, history));
      setError('');
    },
    [restore],
  );
  const request = useCallback<Request>(
    async (url, data) => {
      const key = ++seq.current;
      setCommandError('');
      try {
        const next = await post<PersonalSnapshot>(base + url, data);
        if (key === seq.current || next.next >= (current.current?.next ?? 0)) apply(next);
        void latest.current.refresh().catch(() => {});
        return true;
      } catch (e) {
        if (key === seq.current) setCommandError((e as Error).message);
        return false;
      }
    },
    [apply],
  );

  useEffect(() => {
    const abort = new AbortController();
    let timer: number;
    let checking = false,
      returned = false,
      active = !window.lightmaoDesktop?.onWindowActive && document.hasFocus();
    async function refresh() {
      if (checking || abort.signal.aborted) return;
      checking = true;
      const key = seq.current;
      try {
        const snap = await api<PersonalSnapshot>(base, { signal: abort.signal });
        if (abort.signal.aborted || key !== seq.current) return;
        apply(snap);
        if (
          latest.current.local.assistant?.pending !== snap.pending ||
          snap.works.some(
            (t) => t.sessionId && !current.current?.works.find((p) => p.id === t.id)?.sessionId,
          )
        )
          void latest.current.refresh().catch(() => {});
        if (
          !returned &&
          !snap.turn &&
          !snap.draft?.text &&
          !snap.draft?.replyTo &&
          !snap.draft?.attachments.length &&
          active &&
          !document.hidden &&
          Date.now() - lastActive.current > 1500
        ) {
          returned = true;
          const result = await api<PersonalSnapshot>(base + '/return', {
            method: 'POST',
            body: '{}',
            signal: abort.signal,
          });
          if (!abort.signal.aborted && key === seq.current) apply(result);
        }
      } catch (e) {
        if (!abort.signal.aborted) setError((e as Error).message);
      } finally {
        checking = false;
        if (!abort.signal.aborted) {
          const previous = current.current;
          const running = previous?.works.some((t) =>
            ['queued', 'preparing', 'running', 'stopping', 'decision', 'planned'].includes(t.state),
          );
          timer = window.setTimeout(
            refresh,
            document.hidden ? 8000 : previous?.turn ? 380 : running ? 1450 : 4600,
          );
        }
      }
    }
    function wake() {
      if (!window.lightmaoDesktop?.onWindowActive) active = document.hasFocus();
      if (!document.hidden) {
        clearTimeout(timer);
        void refresh();
      }
    }
    const stop = window.lightmaoDesktop?.onWindowActive?.((value) => {
      active = value;
      if (!active) returned = false;
      else wake();
    });
    void refresh();
    window.addEventListener('focus', wake);
    window.addEventListener('lightmao:personal-update', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      abort.abort();
      clearTimeout(timer);
      stop?.();
      window.removeEventListener('focus', wake);
      window.removeEventListener('lightmao:personal-update', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [apply, owner]);
  const goToEnd = useCallback(() => {
    followRef.current = true;
    setFollow(true);
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, []);
  const tail = state?.messages.at(-1);
  const status = state?.works.map((x) => x.version).join();
  const lastDelivery = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const incoming = tail?.kind === 'result' && lastDelivery.current !== tail.id;
    lastDelivery.current = tail?.id;
    if (!followRef.current || destination) return;
    const pane = scroll.current;
    const report = incoming && document.getElementById('personal-' + tail.id);
    if (pane && report && report.offsetHeight > pane.clientHeight) {
      pane.scrollTop += report.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
      followRef.current = false;
      setFollow(false);
    } else goToEnd();
  }, [tail?.id, tail?.kind, state?.turn?.text, status, goToEnd]);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = Math.min(200, field.scrollHeight) + 'px';
  }, [draft.text, sidebar.open, sidebar.compact]);
  useEffect(() => {
    if (draft.ready) input.current?.focus({ preventScroll: true });
  }, [draft.ready]);
  async function send() {
    if (!draft.valid) return;
    ++seq.current;
    setCommandError('');
    let visibleSeq = tail?.seq;
    if (!draft.reply && !followRef.current && scroll.current) {
      const viewport = scroll.current.getBoundingClientRect();
      visibleSeq =
        current.current?.messages.findLast((m) => {
          const bounds = document.getElementById('personal-' + m.id)?.getBoundingClientRect();
          return (
            !!bounds &&
            bounds.bottom > viewport.top &&
            (bounds.bottom <= viewport.bottom + 1 ||
              (m.kind === 'result' && bounds.top < viewport.top + viewport.height / 2))
          );
        })?.seq ?? 0;
    }
    const result = await draft.send(visibleSeq);
    if (!result) return;
    ++seq.current;
    apply(result);
    goToEnd();
    requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    if (result.turn) {
      window.setTimeout(() => window.dispatchEvent(new Event('lightmao:personal-update')), 300);
    }
  }
  async function previous(before = state?.messages[0]?.seq) {
    if (!state?.messages.length || older) return;
    const element = scroll.current!;
    const height = element.scrollHeight,
      top = element.scrollTop;
    setOlder(true);
    try {
      const result = await api<PersonalSnapshot>(base + '?before=' + before);
      followRef.current = false;
      setFollow(false);
      apply(result, true);
      requestAnimationFrame(() => {
        element.scrollTop = top + element.scrollHeight - height;
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setOlder(false);
    }
  }
  const pending =
    state?.works.filter((work) =>
      ['planned', 'confirm', 'decision', 'review', 'blocked'].includes(work.state),
    ) ?? [];
  // A remote point in a long timeline needs one page around the selected
  // message. Loading the entire intervening conversation can block the UI.
  useLayoutEffect(() => {
    const pane = scroll.current;
    return () => {
      if (!pane || !current.current) return;
      reading = undefined;
      if (followRef.current) return;
      const top = pane.getBoundingClientRect().top;
      for (const el of pane.querySelectorAll<HTMLElement>('.message[id]')) {
        const bounds = el.getBoundingClientRect();
        if (bounds.bottom <= top || bounds.top >= top + pane.clientHeight) continue;
        reading = {
          owner,
          id: el.id.slice('personal-'.length),
          offset: bounds.top - top,
          revision: current.current.historyRevision,
        };
        break;
      }
    };
  }, [owner]);
  useLayoutEffect(() => {
    if (!destination || !state || !scroll.current) return;
    if (destination.revision !== undefined && destination.revision !== state.historyRevision) {
      navigate(undefined);
      return;
    }
    const target = destination.target;
    const existing = state.messages.find((m) =>
      'id' in target ? m.id === target.id : 'seq' in target ? m.seq === target.seq : false,
    );
    const el = existing && document.getElementById('personal-' + existing.id);
    if (el) {
      const pane = scroll.current;
      followRef.current = false;
      pane.scrollTop +=
        el.getBoundingClientRect().top -
        pane.getBoundingClientRect().top -
        (destination.offset ?? 22);
      followRef.current = atEnd(pane);
      setFollow(followRef.current);
      if (destination.offset === undefined) setHighlight(existing.id);
      navigate(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ id: string; page: PersonalSnapshot }>(base + '/locate', {
      method: 'POST',
      body: JSON.stringify(target),
      signal,
    })
      .then(({ id, page }) => {
        if (signal.aborted) return;
        if (
          page.historyRevision !== state.historyRevision ||
          !page.messages.some((m) => m.id === id)
        ) {
          navigate(undefined);
          return;
        }
        apply(page, true);
        navigate({ ...destination, target: { id } });
      })
      .catch((e) => {
        if (signal.aborted) return;
        if (destination.offset === undefined) setCommandError((e as Error).message);
        navigate(undefined);
      });
    return () => controller.abort();
  }, [destination, !!state, state?.historyRevision, apply]);
  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => setHighlight(''), 2400);
    return () => clearTimeout(timer);
  }, [highlight]);
  function jumpToMessage(source?: number) {
    if (!state) return;
    if (source) {
      navigate({ target: { seq: source } });
      return;
    }
    if (!pending.length) return;
    const index = pending.findIndex((w) => w.id === lastJump);
    const target = pending[(index + 1) % pending.length];
    setLastJump(target.id);
    const last = state.messages.findLast((m) => m.workIds?.includes(target.id));
    navigate({
      target:
        target.state === 'planned'
          ? { id: target.planId }
          : last
            ? { id: last.id }
            : target.sessionId
              ? { sessionId: target.sessionId }
              : { id: target.planId },
    });
  }
  const { composer } = draft;
  const messages = state?.messages ?? [];
  const last = new Map<string, string>();
  for (const m of messages) for (const id of m.workIds ?? []) last.set(id, m.id);
  const openVoice = window.lightmaoDesktop?.openVoice;
  const profile = (
    <button
      className="personal-profile"
      aria-label="轻喵，个人助手设置"
      data-tooltip="个人助手设置"
      onClick={w.openPersonalSettings}
    >
      <LogoMark size={50} />
      <span>
        轻喵
        <ChevronRight size={14} />
      </span>
    </button>
  );
  return (
    <div
      ref={sidebar.container}
      className="workbench personal-agent"
      data-skin-view="conversation"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          draft.setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) draft.setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        draft.setDragging(false);
        composer.addFiles(e.dataTransfer.files);
      }}
    >
      <section className="conversation" aria-label="个人助手" inert={sidebar.open && sidebar.compact}>
        <header className={'personal-header' + (messages.length || state?.turn ? ' in-chat' : '')}>
          {(!sidebar.open || sidebar.compact) && profile}
          <div className="personal-tools">
            {!!state?.pending && pending.length > 0 && (
              <button
                className="text-button personal-jump"
                disabled={older}
                aria-label="跳到待处理消息"
                onClick={() => void jumpToMessage()}
              >
                {pending.length} 项待处理
              </button>
            )}
            <AgentModelSelect running={!!state?.turn} compact />
            {!sidebar.open && <SidebarToggle sidebar={sidebar} />}
          </div>
        </header>
        <div
          className="messages"
          ref={scroll}
          onScroll={(e) => {
            followRef.current = atEnd(e.currentTarget);
            setFollow(followRef.current);
          }}
        >
          {!state && !error && <Spinner />}
          {state && !messages.length && !state.turn && (
            <div className="message assistant personal-welcome">
              <div className="assistant-body">我是轻喵。想一起琢磨点什么，还是有事交给我？</div>
            </div>
          )}
          {state?.hasEarlier && (
            <button
              className="text-button personal-older"
              onClick={() => void previous()}
              disabled={older}
            >
              查看更早的消息
            </button>
          )}
          {messages.map((m, index) => {
            const previousMessage = messages[index - 1];
            const time = formatTime(m.at);
            const gap = previousMessage && previousMessage.seq + 1 < m.seq;
            const showTime =
              !previousMessage ||
              gap ||
              Date.parse(m.at) - Date.parse(previousMessage.at) >= messageGroupGap ||
              messageDay.format(Date.parse(m.at)) !==
                messageDay.format(Date.parse(previousMessage.at));
            const related = state!.works.filter((work) => m.workIds?.includes(work.id));
            const currentWorks = related.filter((work) => last.get(work.id) === m.id);
            // Older notices stay in the timeline. Only combine the exact current
            // blocked notice with its controls, never a free-form reply.
            const [work] = currentWorks;
            const delivery = m.kind === 'result' && m.delivery;
            const showSource = delivery && !currentWorks.some((item) => item.state === 'review');
            const blockedNotice =
              m.kind === 'question' &&
              currentWorks.length === 1 &&
              work.state === 'blocked' &&
              !!work.detail &&
              m.text === '「' + work.title + '」需要处理。' + work.detail;
            const wait =
              m.planDigest &&
              (m.source === 'im-offer' ||
                related.some((work) => work.planId === m.id && work.state === 'planned'));
            return (
              <Fragment key={m.id}>
                {gap && (
                  <button
                    className="text-button personal-older"
                    disabled={older}
                    onClick={() => void previous(m.seq)}
                  >
                    查看中间的消息
                  </button>
                )}
                {showTime && (
                  <time className="personal-time" dateTime={m.at}>
                    {time}
                  </time>
                )}
                <div
                  className={'message ' + m.role + (highlight === m.id ? ' focused-message' : '')}
                  id={'personal-' + m.id}
                  title={time}
                >
                  {m.role === 'user' ? (
                    <>
                      {m.text && <UserBubble>{m.text}</UserBubble>}
                      {m.attachments?.map((f) => (
                        <span className="message-meta" key={f.id}>
                          <Paperclip size={13} />
                          {f.name}
                        </span>
                      ))}
                    </>
                  ) : (
                    <>
                      <div className="assistant-body">
                        {!blockedNotice && (m.assessmentSummary ? (
                          <>
                            <div className="personal-prose">{m.assessmentSummary}</div>
                            <details>
                              <summary className="text-button">查看项目交付报告</summary>
                              {m.report?.more ? <LongReport message={m} preview={preview} /> : <Answer message={m} preview={preview} />}
                            </details>
                          </>
                        ) : m.report?.more ? <LongReport message={m} preview={preview} /> : <Answer message={m} preview={preview} />)}
                        {wait && !destination && <PlanReceipt message={m} request={request} />}
                        {m.source === 'im-offer' && m.provider && (
                          <div className="personal-inline">
                            <button className="text-button" onClick={w.openPersonalSettings}>
                              查看{imNames[m.provider]}连接
                            </button>
                            <button
                              className="text-button"
                              onClick={() => {
                                draft.setText('这次不用');
                                draft.setReply(m);
                                input.current?.focus();
                              }}
                            >
                              这次不用
                            </button>
                          </div>
                        )}
                        {m.suggestionProjectId && !m.dismissed && (
                          <div className="personal-inline">
                            <button
                              className="text-button"
                              onClick={() => void request('/dismiss', { id: m.id, mute: false })}
                            >
                              略过这条
                            </button>
                            <button
                              className="text-button"
                              onClick={() => void request('/dismiss', { id: m.id, mute: true })}
                            >
                              不再主动提醒此项目
                            </button>
                          </div>
                        )}
                        {m.personalSource && (
                          <button
                            className="text-button"
                            onClick={() => void jumpToMessage(m.personalSource)}
                          >
                            查看当时的消息 <ArrowUpRight size={14} />
                          </button>
                        )}
                        {m.projectSessionId && !m.dismissed && (
                          <button
                            className="text-button"
                            onClick={() => w.openSession(m.projectSessionId!)}
                          >
                            查看原会话 <ArrowUpRight size={14} />
                          </button>
                        )}
                        {showSource && delivery ? (
                          <div className="personal-work" data-state={work?.state ?? 'reported'}>
                            <div className="personal-inline personal-work-heading">
                              <button
                                className="text-button personal-project"
                                onClick={() => w.openSession(delivery.sessionId, m.source)}
                                data-tooltip="进入原会话继续聊"
                              >
                                {related[0]?.projectName && related[0].projectName + ' · '}
                                {delivery.title} <ArrowUpRight size={13} />
                              </button>
                            </div>
                          </div>
                        ) : (
                          currentWorks.map((work) => (
                            <WorkLine
                              key={work.id}
                              work={work}
                              request={request}
                              preview={preview}
                              showReason={blockedNotice}
                            />
                          ))
                        )}
                      </div>
                      {m.files?.length && m.delivery ? (
                        <button
                          className="text-button personal-files"
                          aria-haspopup="dialog"
                          onClick={() => m.files?.length === 1 && m.delivery
                            ? preview({ ...m.delivery, path: m.files[0], sourceId: m.source })
                            : openDelivery(m.delivery)}
                        >
                          <Paperclip size={13} />
                          {m.files.length === 1
                            ? m.files[0]
                            : '查看文件 · ' + m.files.length}
                          <ArrowUpRight size={13} />
                        </button>
                      ) : null}
                    </>
                  )}
                  <div className="message-actions">
                    <button
                      className="icon-button"
                      aria-label="复制消息"
                      data-tooltip="复制"
                      onClick={() =>
                        void reportContent(m)
                          .then(({ text }) => copyText(text))
                          .then(() => w.notify('已复制'))
                          .catch(() => w.notify('未能复制'))
                      }
                    >
                      <Copy size={13} />
                    </button>
                    <button
                      className="icon-button"
                      aria-label="回复这条消息"
                      data-tooltip="回复"
                      onClick={() => {
                        draft.setReply(m);
                        input.current?.focus();
                      }}
                    >
                      <Reply size={14} />
                    </button>
                  </div>
                </div>
              </Fragment>
            );
          })}
          {state?.turn && (
            <div className="message assistant">
              <div className="assistant-body personal-prose" role="status">
                {state.turn.text || '正在梳理…'}
              </div>
            </div>
          )}
        </div>
        {!follow && (
          <button className="jump-latest text-button" onClick={goToEnd}>
            <ArrowDown size={14} />
            回到最新消息
          </button>
        )}
        <div className="composer-region">
          {(error || draft.problem || commandError) && (
            <div className="personal-error" role="alert">
              {error || draft.problem || commandError}
            </div>
          )}
          <ComposerFrame openFiles={() => composer.fileInputRef.current?.click()}>
            {draft.reply && (
              <div className="personal-reply">
                <Reply size={14} />
                <span>{draft.reply.text}</span>
                <button
                  className="icon-button"
                  aria-label="取消引用"
                  onClick={() => draft.setReply(undefined)}
                >
                  <X size={14} />
                </button>
              </div>
            )}
            <ConversationAttachments composer={composer} />
            <div className="personal-input">
              <button
                type="button"
                className="icon-button"
                aria-label="添加附件"
                data-tooltip="添加附件"
                disabled={!draft.ready || draft.busy}
                onClick={() => composer.fileInputRef.current?.click()}
              >
                <Plus size={18} />
              </button>
              <textarea
                ref={input}
                aria-label="发送消息"
                maxLength={16000}
                value={draft.text}
                readOnly={draft.busy}
                disabled={!draft.ready}
                rows={1}
                placeholder="发送消息"
                aria-description="Enter 发送，Alt+Enter 或 Shift+Enter 换行"
                onChange={(e) => {
                  lastActive.current = Date.now();
                  draft.setText(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.altKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    e.preventDefault();
                    if (!e.repeat) void send();
                  }
                  if (e.key === 'Escape' && !e.nativeEvent.isComposing) draft.setReply(undefined);
                }}
                onPaste={(e) => {
                  const files = Array.from(e.clipboardData.files);
                  if (files.length) {
                    e.preventDefault();
                    composer.addFiles(files);
                  }
                }}
              />
              {openVoice && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label="语音聊天"
                  data-tooltip="语音聊天"
                  onClick={() => void openVoice('chat').catch(() => w.notify('无法开启语音聊天'))}
                >
                  <Mic size={16} />
                </button>
              )}
              <SendButton
                busy={draft.busy}
                disabled={!draft.valid}
                send={() => void send()}
                stop={
                  state?.turn && !draft.text.trim()
                    ? () => void request('/stop', { id: state.turn!.id })
                    : undefined
                }
                stopLabel="停止这次回复"
              />
            </div>
          </ComposerFrame>
        </div>
      </section>
      {sidebar.open && (
        <PersonalSidebar sidebar={sidebar} state={state} profile={profile} preview={preview}
          locate={(id) => navigate({ target: { id } })} />
      )}
      {file && <PersonalFilePreview target={file} close={closePreview} />}
      {delivery && (
        <BoardResultPanel
          task={{ id: delivery.taskId, prompt: delivery.title }}
          lane={delivery}
          close={() => openDelivery(undefined)}
        />
      )}
    </div>
  );
}
