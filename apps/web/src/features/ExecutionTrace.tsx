import { useEffect, useState, lazy, Suspense } from 'react';
import { ChevronRight, Check, X, Clock3, FileText } from 'lucide-react';
import { Markdown } from '../components/MarkdownContent';
import { api } from '../api';
import { Spinner } from '../components/UI';
import { promptCacheLabel } from './prompt-cache-label';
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

export const toolLabels: Record<string, string> = {
  run_godot: '在 Godot 中验证工程',
  read_engine_log: '读取引擎日志',
  list_files: '读取项目目录',
  read_file: '读取项目文件',
  inspect_project: '检查游戏项目',
  edit_file: '精确编辑文件',
  write_file: '写入项目文件',
  apply_patch: '应用文件补丁',
  delete_file: '删除项目文件',
  asset_inventory: '整理素材清单',
  read_tool_result: '回读执行详情',
  read_skill_resource: '按需读取技能资源',
  update_plan: '更新实施计划',
  discover_capabilities: '发现可用能力',
  request_capability: '请求启用能力',
  complete_goal: '核对目标证据',
  generate_image: '创建图片生成任务',
  generate_video: '创建视频生成任务',
  wait_media_job: '等待同一媒体任务',
  get_media_job: '读取媒体任务状态',
  import_generated_asset: '导入生成素材',
  start_game_preview: '启动可玩预览',
  run_browser_playtest: '自动试玩浏览器游戏',
  run_godot_playtest: '自动试玩Godot原生游戏',
  read_playtest_log: '读取试玩轨迹',
  read_session_history: '回读会话原文',
  load_capabilities: '按需加载已授权能力',
  plan_subagents: '规划子 Agent 分工',
  delegate_subagent: '分派独立子 Agent',
  get_subagent_result: '读取待核验汇报',
  verify_subagent_result: '核对实时状态与文件版本',
  apply_subagent_changes: '合并已核验副本',
  cancel_subagent: '撤销子任务并回收租约',
  advance_subagent_window: '滚动下一组任务',
  read_subagent_log: '回读子任务详情',
  list_monitor_sources: '读取项目监控源',
  capture_visual_output: '采集实际作品画面',
  inspect_visual_frame: '检查作品画面',
  review_visual_output: '视觉评审',
  create_visual_experiment: '创建视觉候选版本',
  compare_visual_candidates: '对比候选画面',
  promote_visual_candidate: '应用候选版本',
  read_visual_reviews: '回顾视觉评审与偏好',
  request_visual_preference: '请求确认视觉偏好',
  capture_ground_truth: '独立采集实时截图',
  rollback_shared_changes: '恢复记录的配置并释放锁',
};
function elapsed(start?: string, end?: string) {
  if (!start) return '执行过程';
  const seconds = Math.max(
    0,
    Math.floor(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000),
  );
  if (!Number.isFinite(seconds)) return '执行过程';
  return `用时 ${seconds < 1 ? '不到 1 秒' : seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`}`;
}

export function isQuotaError(text?: string) {
  return (
    !!text &&
    /^(?:402\s*[:：]?\s*)?["']?(?:TOKEN_QUOTA_EXHAUSTED|(?:对话)?猫粮(?:已)?(?:用完|用尽|不足)(?:，请前往设置购买套餐)?[。！]?)["']?$/.test(
      text.trim(),
    )
  );
}

function toolName(start: RunEvent) {
  return String(start.data.label || toolLabels[String(start.data.name)] || start.data.name);
}

type Step = { start: RunEvent; end?: RunEvent; ambiguous?: boolean };

function toolGroups(events: RunEvent[]) {
  const steps: Step[] = [];
  const byId = new Map<unknown, Step>();
  for (const event of events) {
    if (event.type !== 'tool.started' && event.type !== 'tool.finished') continue;
    const previous = byId.get(event.data.toolCallId);
    if (event.type === 'tool.started') {
      // A reused provider id must never attach one operation's undo to another.
      if (previous) previous.ambiguous = true;
      const step = { start: event, ambiguous: !!previous };
      byId.set(event.data.toolCallId, step);
      steps.push(step);
    } else if (previous) previous.end = event;
  }
  const groups: Step[][] = [];
  for (const step of steps) {
    const { start, end } = step;
    const group = groups.at(-1);
    const prev = group?.[0];
    if (
      group &&
      prev?.end &&
      !prev.end.data.isError &&
      end &&
      !end.data.isError &&
      start.data.name === prev.start.data.name &&
      toolName(start) === toolName(prev.start)
    ) {
      group.push(step);
    } else {
      groups.push([step]);
    }
  }
  return groups;
}

export function ExecutionTrace({
  runId,
  activity,
  open,
  onToggle,
  liveEvents,
  liveText = '',
  waitingForPreference = false,
}: {
  runId: string;
  activity?: RunActivity;
  open: boolean;
  onToggle: () => void;
  liveEvents?: RunEvent[];
  liveText?: string;
  waitingForPreference?: boolean;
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
  const starts = events.filter((e) => e.type === 'tool.started');
  const notes = events.filter((e) =>
    ['context.loaded', 'progress.message', 'model.usage'].includes(e.type),
  );
  const toolContext = activity?.toolContext;
  const compressed = toolContext && toolContext.originalChars > toolContext.retainedChars;
  const count = running ? starts.length : (activity?.toolCount ?? starts.length);
  const errors = running
    ? events.filter((e) => e.type === 'tool.finished' && e.data.isError).length
    : activity?.toolErrorCount || 0;
  const failed = activity?.status === 'failed' || activity?.status === 'interrupted';
  const start = activity?.startedAt || events.find((e) => e.type === 'run.started')?.at;
  return (
    <section className={`execution-trace ${open ? 'expanded' : ''}`} aria-label="执行记录">
      <button
        className="execution-toggle"
        aria-expanded={open}
        aria-controls={`trace-${runId}`}
        onClick={onToggle}
      >
        {running && !waitingForPreference ? <Spinner /> : <Clock3 size={14} />}
        <span className="execution-title">
          {waitingForPreference ? '等待选择方案' : running ? '正在执行' : elapsed(start, activity?.endedAt)}
        </span>
        <span className="execution-pills">
          {running && start && <small className="execution-pill">{elapsed(start)}</small>}
          {count > 0 && <small className="execution-pill">{count} 次操作</small>}
          {(errors > 0 || failed) && (
            <small className="execution-pill execution-warning">
              {errors ? `${errors} 项失败` : '未完成'}
            </small>
          )}
          {activity?.status === 'cancelled' && <small className="execution-pill">已停止</small>}
        </span>
        <ChevronRight className="execution-chevron" size={15} />
      </button>
      {open && (
        <div id={`trace-${runId}`} className="execution-body">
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
              {toolGroups(events).map((group) => {
                const first = group[0];
                if (group.length === 1)
                  return <ToolStep key={first.start.id} {...first} running={running} />;
                return (
                  <details key={first.start.id} className="trace-repeat">
                    <summary>
                      <Check size={13} />
                      {toolName(first.start)} × {group.length}
                      <ChevronRight size={13} />
                    </summary>
                    {group.map((step) => (
                      <ToolStep key={step.start.id} {...step} running={running} />
                    ))}
                  </details>
                );
              })}
              {(notes.length > 0 || compressed) && (
                <details className="trace-notes">
                  <summary>过程说明与模型用量</summary>
                  {notes.map((e) => {
                    if (e.type === 'progress.message')
                      return (
                        <div className="trace-progress" key={e.id}>
                          <Markdown>{String(e.data.text)}</Markdown>
                        </div>
                      );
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
              )}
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
              {running && liveText && (
                <div className="trace-progress streaming">
                  <Markdown>{liveText}</Markdown>
                </div>
              )}
              {!events.length && !running && <p className="muted">这次运行没有工具记录。</p>}
              {activity?.error && !isQuotaError(activity.error) && (
                <p className="execution-warning">{activity.error}</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function ToolStep({ start, end, running, ambiguous }: Step & { running: boolean }) {
  const [open, setOpen] = useState(false);
  const detail = (end?.data.detail || start.data.detail) as ToolDetail | undefined;
  const name = toolName(start);
  const bad = !!end?.data.isError;
  const uncertain = ambiguous && changedFileTools.has(String(start.data.name));
  return (
    <div className={`trace-tool ${open ? 'open' : ''}`}>
      <button
        className="trace-tool-toggle"
        aria-expanded={open}
        aria-label={`${name}详情`}
        onClick={() => setOpen(!open)}
      >
        <span className={`trace-tool-icon ${bad ? 'error' : ''}`}>
          {end ? (
            bad ? (
              <X size={13} />
            ) : (
              <Check size={13} />
            )
          ) : running ? (
            <Spinner />
          ) : (
            <Clock3 size={13} />
          )}
        </span>
        <span className="trace-tool-name">{name}</span>
        {(!end || bad) && (
          <small className={bad ? 'execution-warning' : ''}>
            {bad ? '失败' : running ? '执行中' : '结果未确认'}
          </small>
        )}
        <ChevronRight size={13} />
      </button>
      {open && (uncertain ? (
        <div className="trace-tool-detail">本次调用标识重复，无法可靠地关联文件变更。请核对项目文件。</div>
      ) : detail ? (
        <ToolArchive key={detail.id + detail.sha256} detail={detail} />
      ) : (
        <div className="trace-tool-detail">
          <pre className="trace-raw">
            {JSON.stringify(start.data.args, null, 2)}
            {!end ? '\n尚未收到执行结果。' : ''}
          </pre>
        </div>
      ))}
    </div>
  );
}

export function ToolArchive({ detail }: { detail: ToolDetail }) {
  const path = fileChangePath(detail);
  const archive = <ArchiveContents detail={detail} />;
  return (
    <div className="trace-tool-detail">
      {path ? (
        <Suspense fallback={<Spinner />}>
          <TraceChanges detail={detail} path={path}>{archive}</TraceChanges>
        </Suspense>
      ) : archive}
    </div>
  );
}

function ArchiveContents({ detail }: { detail: ToolDetail }) {
  const [page, setPage] = useState<ToolDetailPage>();
  const [file, setFile] = useState<TraceFile>();
  const [raw, setRaw] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [request, load] = useState({ offset: 0 });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = (offset: number, limit = 4000) => api<ToolDetailPage>(
      `/local/tool-results/${detail.id}?offset=${offset}&limit=${limit}`, { signal },
    );
    setLoading(true);
    setError('');
    void read(request.offset, 2000).then(async current => {
      if (!request.offset && !file) {
        const preview = await traceFile(current, read).catch(() => undefined);
        if (!signal.aborted) setFile(preview);
      }
      if (!signal.aborted) setPage(current);
    }).catch(e => {
      if (!signal.aborted) setError(e.message);
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [request, detail.id]);
  const preview = file && !raw;
  return (
    <div aria-busy={loading}>
      {preview && file.notice && <p className="trace-notice">{file.notice}</p>}
      {preview && detail.isError && !file.notice && <p className="trace-result-summary">{detail.summary}</p>}
      {preview && (
        <Suspense fallback={<Spinner />}>
          <TraceSource file={file} />
        </Suspense>
      )}
      {file && (
        <button className="trace-switch" type="button" onClick={() => setRaw(!raw)}>
          <ChevronRight size={13} />{raw ? '返回代码预览' : '查看原始输入与输出'}
        </button>
      )}
      {!preview && (
        <>
          {(!loading || page) && <p className="trace-result-summary">{detail.summary}</p>}
          <div className="trace-raw-heading">
            <span>原始输入与输出</span>
            {detail && <span title={detail.sha256}>SHA-256 {detail.sha256.slice(0, 10)}…</span>}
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
