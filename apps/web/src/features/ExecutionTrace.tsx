import { isQuotaError } from '../../../../packages/shared/quota-error';
import { memo, useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import {
  ChevronRight,
  Check,
  Copy,
  X,
  Clock3,
  History,
  FileText,
  Monitor,
  SquareTerminal,
  Images,
  Files,
  FilePenLine,
  Wrench,
  MessageSquarePlus,
  AlertCircle,
} from 'lucide-react';
import { Markdown } from '../components/MarkdownContent';
import type { WorkspaceRef } from '../../../../packages/shared/session-workspace';
import { api } from '../api';
import { copyText } from '../clipboard';
import { Spinner } from '../components/UI';
import { canInspectDrafts } from '../../../../packages/shared/types';
import { ResultProse, type ProjectFileAction } from './RunResults';
import { promptCacheLabel } from './prompt-cache-label';
import {
  traceTimeline,
  toolLabels,
  stepTitle,
  stepState,
  stateLabels,
  groupTitle,
  type TraceGroup,
  type TraceStep,
} from './trace-timeline';
import { changedFileTools, fileChangePath, traceFile, type TraceFile } from './trace-file';
const TraceChanges = lazy(() => import('./TraceChanges'));
const TraceSource = lazy(() => import('./TraceSource'));
const HistoryMemory = lazy(() =>
  import('./HistoryMemory').then((module) => ({ default: module.HistoryMemory })),
);
import type {
  RunActivity,
  RunEvent,
  ToolDetail,
  ToolDetailPage,
} from '../../../../packages/shared/types';

function elapsed(start?: string, end?: string) {
  if (!start) return '执行过程';
  const seconds = Math.max(
    0,
    Math.floor(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000),
  );
  if (!Number.isFinite(seconds)) return '执行过程';
  return `用时 ${seconds < 1 ? '不到 1 秒' : seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`}`;
}

type DraftProps = { runId: string; openFile: (file: WorkspaceRef) => void; previewOnly?: boolean };
type SavedOutputProps = {
  openDraft: DraftProps['openFile'];
  onOpen?: (path: string) => void;
  onFileAction?: ProjectFileAction;
  onTrace?: () => void;
} & (
  | { activity: RunActivity; blocked?: never }
  | { blocked: Pick<RunActivity, 'id' | 'projectId' | 'sessionId'>; activity?: never }
);

// A blocked delegation can share a session with later, unrelated runs. Only
// request this attempt's file metadata when visible. The report stays lazy.
export function SavedOutputs({ activity, blocked, openDraft, ...links }: SavedOutputProps) {
  const { id, projectId, sessionId } = activity ?? blocked;
  const anchor = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<RunActivity>();
  const [failed, setFailed] = useState(false);
  const inspect = !!blocked || (
    !!activity && activity.status !== 'completed' && activity.status !== 'running' &&
    (canInspectDrafts(activity) || !!activity.results?.files.length)
  );
  useEffect(() => {
    if (!inspect || !anchor.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting || signal.aborted) return;
      observer.disconnect();
      const url = `/local/sessions/${encodeURIComponent(sessionId)}/activity?runId=${encodeURIComponent(id)}`;
      void api<RunActivity[]>(url, { signal })
        .then((rows) => {
          if (signal.aborted) return;
          const current = rows.find((row) => row.id === id && row.projectId === projectId &&
            row.sessionId === sessionId);
          setSnapshot(current?.status === 'completed' || current?.status === 'running' ? undefined : current);
          setFailed(!current);
        })
        .catch(() => { if (!signal.aborted) setFailed(true); });
    });
    observer.observe(anchor.current);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [inspect, id, projectId, sessionId]);
  // Historical file receipts alone cannot say a file is still present. Keep
  // the saved report accessible even if its associated files have disappeared.
  const checked = snapshot?.id === id && snapshot.sessionId === sessionId &&
    snapshot.projectId === projectId ? snapshot : undefined;
  const run = inspect ? checked : activity;
  const files = run?.results && <ResultProse results={run.results} activity={run} {...links} />;
  const draft = canInspectDrafts(run ?? activity);
  if (!inspect && !draft) return files ?? null;
  return (
    <div ref={anchor}>
      {(draft || files) && (
        <section className="saved-outputs" aria-label="未核验成果">
          <div className="saved-outputs-heading">
            <FileText size={15} />
            <strong>{draft ? (files ? '报告草稿和文件已保存' : '报告草稿已保存') : '文件已保存'}</strong>
            <span>尚未通过验收</span>
          </div>
          {files}
          {draft && <UnverifiedDrafts runId={id} openFile={openDraft} previewOnly={!!blocked} />}
        </section>
      )}
      {failed && <span>本次保存的文件暂时无法核对。</span>}
    </div>
  );
}

function UnverifiedDrafts(props: DraftProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="trace-notes draft-view" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        查看未核验草稿
        <ChevronRight size={14} />
      </summary>
      {open && <DraftPreview key={props.runId} {...props} />}
    </details>
  );
}

type DraftResponse = { drafts: string[]; workingFile?: string; reasons?: string[]; workspace?: WorkspaceRef };

// A later run may revise the file. Fetch a fresh snapshot each time the user opens it.
function DraftPreview({ runId, openFile, previewOnly }: DraftProps) {
  const [snapshot, setSnapshot] = useState<DraftResponse>();
  const lengths = useMemo(
    () => snapshot?.drafts.map((text) => Array.from(text).length),
    [snapshot],
  );
  const [index, setIndex] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api<DraftResponse>(`/local/runs/${encodeURIComponent(runId)}/drafts`, { signal })
      .then((result) => {
        if (!signal.aborted) setSnapshot(result);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [runId]);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 1600);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  if (failed) return <p role="alert">草稿读取失败，可收起后重试。</p>;
  if (!snapshot) return <Spinner />;
  const { drafts, workingFile, reasons, workspace } = snapshot;
  if (!drafts.length) return <p>没有可恢复的草稿。</p>;
  return (
    <div className="draft-preview">
      <div className="draft-notice">
        以下草稿尚未通过验收，可能不完整。请以最终交付为准。
        {!!reasons?.length && (
          <>
            <strong>最近验收记录</strong>
            <ul aria-label="最近未通过验收的原因">
              {reasons.map((reason, i) => (
                <li key={i}>{reason}</li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="draft-file">
        {workspace && index === 0 && (
          <button type="button" className="text-button" onClick={() => openFile(workspace)}>
            <Files size={14} />{previewOnly ? '预览草稿' : '在会话文件中打开'}第 {workspace.version} 版
          </button>
        )}
        <button type="button" className="text-button"
          onClick={() => void copyText(drafts[index]).then(
            () => setFeedback('已复制正文'), () => setFeedback('正文复制失败'))}>
          <Copy size={13} />复制正文
        </button>
        <span aria-live="polite">{feedback}</span>
      </div>
      {workingFile && !workspace && (
        <div className="draft-file">
          <span>当前文件</span>
          <code>{workingFile}</code>
          <button
            type="button"
            className="text-button"
            aria-label="复制草稿文件路径"
            onClick={() =>
              void copyText(workingFile).then(
                () => setFeedback('已复制'),
                () => setFeedback('复制失败'),
              )
            }
          >
            {feedback === '已复制' ? <Check size={13} /> : <Copy size={13} />}
            复制路径
          </button>
        </div>
      )}
      {lengths && lengths.length > 1 && (
        <select
          aria-label="选择草稿版本"
          value={index}
          onChange={(e) => setIndex(Number(e.target.value))}
        >
          {lengths.map((length, i) => (
            <option key={i} value={i}>
              {workspace ? (i === 0 ? '本次验收稿' : `先前记录 ${i}（只读）`)
                : workingFile ? (i === 0 ? '当前文件' : `历史草稿 ${i}（只读）`) : `草稿 ${i + 1}`}
              {' · '}
              {length} 字符
            </option>
          ))}
        </select>
      )}
      <pre key={index}>{drafts[index]}</pre>
    </div>
  );
}

export function ExecutionTrace({
  runId,
  activity,
  open,
  onToggle,
  liveEvents,
  liveResults,
  liveText = '',
  waitingForPreference = false,
  errorShown = false,
}: {
  runId: string;
  activity?: RunActivity;
  open: boolean;
  onToggle: () => void;
  liveEvents?: RunEvent[];
  liveResults?: RunActivity['results'];
  liveText?: string;
  waitingForPreference?: boolean;
  errorShown?: boolean;
}) {
  const [saved, setSaved] = useState<RunEvent[]>([]),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(false);
  const [, setClock] = useState(0);
  const running = !!liveEvents || activity?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setClock((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);
  useEffect(() => {
    if (!open || liveEvents) return;
    const abort = new AbortController();
    setLoading(true);
    setError('');
    void api<RunEvent[]>(`/local/runs/${runId}/events`, { signal: abort.signal })
      .then((events) => {
        if (!abort.signal.aborted) setSaved(events);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [runId, open, !!liveEvents]);
  const events = liveEvents || saved;
  const timeline = useMemo(() => traceTimeline(events), [events]);
  const steps = useMemo(
    () => timeline.flatMap((item) => (item.kind === 'group' ? item.steps : [])),
    [timeline],
  );
  const active = running && steps.findLast((step) => !step.end);
  const shellOutput = active && events.findLast(e => e.type === 'process.output' &&
    e.data.toolCallId === active.start.data.toolCallId)?.data.text;
  const notes = useMemo(
    () => events.filter((e) => e.type === 'context.loaded' || e.type === 'model.usage'),
    [events],
  );
  const deliveries = events.filter(e => e.type === 'model.image_input');
  const latest = timeline.at(-1);
  const recent = running && !open && latest?.kind === 'group' && latest.steps.at(-1);
  const recentState = recent && stepState(recent, running);
  const phase = running && events.findLast(e =>
    ['text.started','tool.started','tool.finished','progress.message','run.finished'].includes(e.type));
  const generating = phase && phase.type === 'text.started' && !active &&
    Date.now() - Date.parse(phase.at) >= 5000;
  const liveTitle = waitingForPreference
    ? '等待选择方案'
    : generating ? '模型生成中 · ' + elapsed(phase.at)
    : active && !open
      ? stepTitle(active)
      : recent && recentState
        ? ['上一步', stepTitle(recent), stateLabels[recentState]].filter(Boolean).join(' · ')
        : '正在执行';
  const count = running ? steps.length : Math.max(activity?.toolCount ?? 0, steps.length);
  const errors = running
    ? events.filter((e) => e.type === 'tool.finished' && e.data.isError).length
    : activity?.toolErrorCount || 0;
  const failed = activity?.status === 'failed' || activity?.status === 'interrupted';
  const results = liveResults ?? activity?.results;
  const start = activity?.startedAt || events.find((e) => e.type === 'run.started')?.at;
  return (
    <section className={`execution-trace ${open ? 'expanded' : ''}`} aria-label="执行记录">
      <button
        id={`trace-toggle-${runId}`}
        className="execution-toggle"
        aria-expanded={open}
        aria-controls={`trace-${runId}`}
        data-live={running || undefined}
        onClick={onToggle}
      >
        {running && !waitingForPreference ? <Spinner /> : <Clock3 size={14} />}
        <span className="execution-title">
          {running ? liveTitle : elapsed(start, activity?.endedAt)}
        </span>
        <span className="execution-pills">
          {running && start && <small className="execution-pill">{elapsed(start)}</small>}
          {count > 0 && <small className="execution-pill">{count} 次操作</small>}
          {!results && (errors > 0 || failed) && (
            <small className="execution-pill execution-warning">
              {errors ? `${errors} 次操作报错` : '未完成'}
            </small>
          )}
          {activity?.status === 'cancelled' && <small className="execution-pill">已停止</small>}
        </span>
        <ChevronRight className="execution-chevron" size={15} />
      </button>
      {open && (
        <div id={`trace-${runId}`} className="execution-body">
          {!!results?.issues.length && (
            <>
              <strong>执行中遇到的问题</strong>
              <ul>
                {results.issues.map(({ tool, reason, count }) => (
                  <li key={tool + ':' + reason}>
                    {Object.hasOwn(toolLabels, tool) ? toolLabels[tool] : '工具操作'}
                    {reason && ' · ' + reason}（{count} 次）
                  </li>
                ))}
              </ul>
            </>
          )}
          {loading ? (
            <div className="trace-loading">
              <Spinner /> 正在读取执行记录…
            </div>
          ) : error ? (
            <p role="alert" className="execution-warning">
              {error}，收起后可重新展开加载。
            </p>
          ) : (
            <>
              {deliveries.map(({ id, data }, i) => {
                if (i && JSON.stringify(deliveries[i - 1].data) === JSON.stringify(data)) return null;
                const accepted = Number(data.status) >= 200 && Number(data.status) < 300;
                return (
                  <p className="trace-context" key={id}>
                    {String(data.modelId)} · 原生图片{data.imageInput ? '开启' : '关闭'} ·
                    第 {i + 1} 次请求{accepted ? '已发送' : data.status ? '未成功，HTTP ' + data.status + '，包含' : '发送结果未知，包含'}
                    {' '}{Number(data.included)}/{Number(data.attachments)} 张附件预览
                    {data.included !== data.uniquePreviews && '（相同预览已合并）'}
                    {data.reason ? ' · ' + String(data.reason) : ''}
                  </p>
                );
              })}
              {timeline.map((item) =>
                item.kind === 'group' ? (
                  <OperationGroup key={item.id} group={item} running={running} />
                ) : item.kind === 'progress' ? (
                  <div className="trace-progress" key={item.id}>
                    <Markdown>{item.text}</Markdown>
                  </div>
                ) : (
                  <p key={item.id} className="trace-context">
                    <MessageSquarePlus size={14} /> {item.text}
                  </p>
                ),
              )}
              {typeof shellOutput === 'string' && shellOutput && (
                <pre aria-label="命令实时输出" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{shellOutput}</pre>
              )}
              {running && liveText && (
                <div className="trace-progress streaming">
                  <Markdown>{liveText}</Markdown>
                </div>
              )}
              <TraceNotes notes={notes} toolContext={activity?.toolContext} />
              {events.some((e) => e.type === 'context.compacting') &&
                !events.some((e) => e.type === 'context.compacted') && (
                  <p className="trace-context">
                    历史整理{running ? '进行中' : '未完成'}，原对话与已保存进度保留。
                  </p>
                )}
              {(() => {
                const last = events.findLast((e) => e.type === 'context.compacted');
                const ref =
                  activity?.historyContext?.summaryRef || (last?.data.ref as string | undefined);
                return ref ? (
                  <div className="trace-context history-context-note">
                    较早历史已整理，原对话保留。
                    <Suspense fallback={<Spinner />}>
                      <HistoryMemory reference={ref} />
                    </Suspense>
                  </div>
                ) : null;
              })()}
              {!events.length && !running && <p className="muted">这次运行没有工具记录。</p>}
              {!errorShown && activity?.error && !isQuotaError(activity.error) && (
                <p className="execution-warning">{activity.error}</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

const TraceNotes = memo(function TraceNotes({
  notes,
  toolContext,
}: {
  notes: RunEvent[];
  toolContext?: RunActivity['toolContext'];
}) {
  const [showNotes, setShowNotes] = useState(false);
  const compressed = toolContext && toolContext.originalChars > toolContext.retainedChars;
  if (!notes.length && !compressed) return null;
  return (
    <details className="trace-notes" onToggle={(event) => setShowNotes(event.currentTarget.open)}>
      <summary>
        <FileText size={14} /> 项目上下文与模型用量 <ChevronRight size={13} />
      </summary>
      {showNotes &&
        notes.map((e) => {
          if (e.type === 'context.loaded')
            return (
              <p key={e.id} className="trace-context">
                <FileText size={14} /> 已载入项目上下文
                {(e.data.skills as string[] | undefined)?.length
                  ? ` · ${(e.data.skills as string[]).join('、')}`
                  : ''}
              </p>
            );
          if (e.type === 'model.usage')
            return (
              <p key={e.id} className="trace-context">
                模型缓存：{promptCacheLabel(e.data)}
              </p>
            );
        })}
      {compressed && (
        <p className="trace-storage-note">
          工具记录从 {toolContext.originalChars.toLocaleString()} 字符精简至{' '}
          {toolContext.retainedChars.toLocaleString()} 字符。
        </p>
      )}
    </details>
  );
});

const groupIcons = {
  history: History,
  computer: Monitor,
  command: SquareTerminal,
  process: SquareTerminal,
  read: Files,
  change: FilePenLine,
  image: Images,
  tool: Wrench,
};

const OperationGroup = memo(function OperationGroup({
  group,
  running,
}: {
  group: TraceGroup;
  running: boolean;
}) {
  const [open, setOpen] = useState(false);
  const Icon = groupIcons[group.category];
  const active = running && group.steps.findLast((step) => !step.end);
  const states = group.steps.map((step) => stepState(step, running));
  const warnings = (['failed', 'missed', 'unknown', 'skipped'] as const).flatMap((state) => {
    const count = states.filter((value) => value === state).length;
    return count ? [(group.steps.length > 1 ? count + ' 次' : '') + stateLabels[state]] : [];
  });
  return (
    <div className="trace-group">
      <button
        type="button"
        className="trace-group-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {active ? <Spinner /> : <Icon size={15} />}
        <span className="trace-group-title">{groupTitle(group)}</span>
        {active && (
          <span className="trace-active">
            {group.steps.length === 1 ? '进行中' : '当前 · ' + stepTitle(active)}
          </span>
        )}
        {warnings.length > 0 && <span className="execution-warning">{warnings.join('，')}</span>}
        <ChevronRight size={14} />
      </button>
      {open && (
        <div className="trace-steps">
          {group.steps.map((step, index) => (
            <ToolStep key={step.start.id} step={step} state={states[index]} />
          ))}
        </div>
      )}
    </div>
  );
});

function ToolStep({ step, state }: { step: TraceStep; state: keyof typeof stateLabels }) {
  const { start, end, ambiguous } = step;
  const [open, setOpen] = useState(false);
  const detail = (end?.data.detail || start.data.detail) as ToolDetail | undefined;
  const name = stepTitle(step);
  const warning = state !== 'done' && state !== 'active';
  const uncertain = ambiguous && changedFileTools.has(String(start.data.name));
  const seconds = end && Math.floor((Date.parse(end.at) - Date.parse(start.at)) / 1000);
  return (
    <div className={`trace-tool ${open ? 'open' : ''}`}>
      <button
        type="button"
        className="trace-tool-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className={`trace-tool-icon ${warning ? 'error' : ''}`}>
          {state === 'active' ? (
            <Spinner />
          ) : state === 'failed' ? (
            <X size={13} />
          ) : warning ? (
            <AlertCircle size={13} />
          ) : (
            <Check size={13} />
          )}
        </span>
        <span className="trace-tool-name" data-tooltip={name}>
          {name}
        </span>
        {seconds !== undefined && seconds > 0 && <small>{seconds} 秒</small>}
        {state !== 'done' && (
          <small className={warning ? 'execution-warning' : ''}>{stateLabels[state]}</small>
        )}
        <ChevronRight size={13} />
      </button>
      {open &&
        (uncertain ? (
          <div className="trace-tool-detail">
            本次调用标识重复，无法可靠地关联文件变更。请核对项目文件。
          </div>
        ) : detail ? (
          <ToolArchive key={detail.id + detail.sha256} detail={detail} />
        ) : (
          <div className="trace-tool-detail">
            <pre className="trace-raw">
              {JSON.stringify(
                { name: start.data.name, arguments: start.data.args, result: end?.data.result },
                null,
                2,
              )}
              {!end ? '\n尚未收到执行结果。' : ''}
            </pre>
          </div>
        ))}
    </div>
  );
}

export function ToolArchive({ detail }: { detail: ToolDetail }) {
  const path = fileChangePath(detail);
  const archive = <ArchiveContents id={detail.id} initial={detail} />;
  return (
    <div className="trace-tool-detail">
      {path ? (
        <Suspense fallback={<Spinner />}>
          <TraceChanges detail={detail} path={path}>
            {archive}
          </TraceChanges>
        </Suspense>
      ) : (
        archive
      )}
    </div>
  );
}

export function ArchiveContents({ id, initial }: { id: string; initial?: ToolDetail }) {
  const [page, setPage] = useState<ToolDetailPage>();
  const [file, setFile] = useState<TraceFile>();
  const [raw, setRaw] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [request, load] = useState({ offset: 0 });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = (offset: number, limit = 4000) =>
      api<ToolDetailPage>(`/local/tool-results/${encodeURIComponent(id)}?offset=${offset}&limit=${limit}`, {
        signal,
      });
    setLoading(true);
    setError('');
    void read(request.offset, 2000)
      .then(async (current) => {
        if (!request.offset && !file) {
          const preview = await traceFile(current, read).catch(() => undefined);
          if (!signal.aborted) setFile(preview);
        }
        if (!signal.aborted) setPage(current);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [request, id]);
  const detail = initial ?? page?.detail;
  if (!detail) return loading ? <Spinner /> : (
    <p role="alert" className="execution-warning">
      {error || '无法读取该回执。'}
      <button className="text-button" onClick={() => load({ ...request })}>重试</button>
    </p>
  );
  const preview = file && !raw;
  // Successful computer receipts repeat the JSON already in the raw archive.
  const showSummary = !page || detail.state !== 'completed' || !detail.name.startsWith('computer_');
  return (
    <div aria-busy={loading}>
      {detail.feedback && <p className="execution-warning">{detail.feedback.hint}</p>}
      {preview && file.notice && <p className="trace-notice">{file.notice}</p>}
      {preview && detail.isError && !file.notice && (
        <p className="trace-result-summary">{detail.summary}</p>
      )}
      {preview && (
        <Suspense fallback={<Spinner />}>
          <TraceSource file={file} />
        </Suspense>
      )}
      {file && (
        <button className="trace-switch" type="button" onClick={() => setRaw(!raw)}>
          <ChevronRight size={13} />
          {raw ? '返回代码预览' : '查看原始输入与输出'}
        </button>
      )}
      {!preview && (
        <>
          {showSummary && (!loading || page) && (
            <p className="trace-result-summary">{detail.summary}</p>
          )}
          <div className="trace-raw-heading">
            <span>{detail.name} · 原始输入与输出</span>
            {detail && <span data-tooltip={detail.sha256}>SHA-256 {detail.sha256.slice(0, 10)}…</span>}
          </div>
          {loading && !page ? (
            <p className="trace-loading">
              <Spinner /> 正在读取详情…
            </p>
          ) : error ? (
            <p role="alert" className="execution-warning">
              {error}
              <button className="text-button" onClick={() => load({ ...request })}>
                重试
              </button>
            </p>
          ) : page ? (
            <>
              <pre className="trace-raw">{page.text}</pre>
              {(page.offset > 0 || page.nextOffset !== null) && (
                <div className="trace-pager">
                  <span>
                    {page.offset + 1}–{page.offset + page.text.length} / {page.totalChars} 字符
                  </span>
                  <button
                    disabled={loading || !page.offset}
                    onClick={() => load({ offset: Math.max(0, page.offset - 2000) })}
                  >
                    上一段
                  </button>
                  <button
                    disabled={loading || page.nextOffset === null}
                    onClick={() => load({ offset: page.nextOffset! })}
                  >
                    下一段
                  </button>
                </div>
              )}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

export function SampleExecution({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <section className={`execution-trace ${open ? 'expanded' : ''}`} aria-label="示例执行记录">
      <button className="execution-toggle" aria-expanded={open} onClick={onToggle}>
        <Clock3 size={14} />
        <span>执行过程</span>
        <small>3 个步骤 · 示例</small>
        <ChevronRight className="execution-chevron" size={15} />
      </button>
      {open && (
        <div className="execution-body sample-execution">
          {[
            ['阅读项目设计文档', '项目背景与目标'],
            ['参考关卡设计技能', '空间、动线与教学'],
            ['整理关卡草案', '初步设计示例'],
          ].map(([name, description]) => (
            <div key={name}>
              <Check size={14} />
              <span>{name}</span>
              <small>{description}</small>
            </div>
          ))}
          <p className="trace-storage-note">内置流程示例，不是实际工具执行记录。</p>
        </div>
      )}
    </section>
  );
}

// V0.1 demo replies embedded raw JSON in their answer. Keep the saved original intact,
// while displaying a concise result; the original tool payload remains in the trace.
export function visibleAnswer(text: string, mode: string) {
  if (isQuotaError(text)) return '本次任务因猫粮用尽而停止。';
  if (mode !== 'demo' || !text.startsWith('### 项目上下文已就绪') || !text.includes('```json'))
    return text;
  const context =
    text.match(
      /已(?:载入|选择)技能：[\s\S]*?(?=本次为静态检查|这是演示(?: provider|模式)|$)/,
    )?.[0] ||
    text.match(/已引用资料：[\s\S]*?(?=本次为静态检查|这是演示(?: provider|模式)|$)/)?.[0] ||
    '';
  return `### 项目上下文已就绪\n\n已完成项目检查，详细结果保存在上方执行记录中。\n\n${context}本次仅做静态检查。`;
}
