import { useEffect, useState, useRef } from 'react';
import { ChevronRight, ListChecks, Target, Pause, Play, PlugZap, ShieldCheck } from 'lucide-react';
import { planStatus } from './plan-status';
import { api, post, patch, displayError } from '../api';
import { reviewIncomplete } from './RunResults';
import { useWorkspace } from '../context';
import { signalDesktopPetOnce } from '../desktop';
import type { AgentPlan, RunActivity, WorkflowView } from '../../../../packages/shared/types';
import { legacyVerificationPluginId } from '../../../../packages/shared/builtin-plugins';

const goalLabels = {
  active: '进行中',
  reviewing: '独立监护审阅中',
  paused: '已暂停',
  waiting_permission: '等待启用能力',
  completed: '证据已核对',
  blocked: '等待处理',
  budget_limited: '旧任务已暂停',
  credit_limited: '积分已用尽',
  interrupted: '待核对后恢复',
};
function AuditReport({ session, hash }: { session: string; hash: string }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setText('正在核对报告…');
    void api<{ text: string }>(`/local/sessions/${session}/goal/report/${hash}`, {
      signal: controller.signal,
    }).then(result => {
      if (!controller.signal.aborted) setText(result.text);
    }).catch(() => {
      if (!controller.signal.aborted) setText('报告已变化或不可用，请核对项目和文件。');
    });
    return () => controller.abort();
  }, [session, hash, open]);
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>查看审计报告</summary>
      {open && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>}
    </details>
  );
}

export function WorkflowPanel({
  sessionId,
  activities,
  activeRunId,
  quotaBlocked,
  messageCount,
  onExecute,
}: {
  sessionId: string;
  activities: Record<string, RunActivity>;
  activeRunId?: string;
  quotaBlocked: boolean;
  messageCount: number;
  onExecute: (plan: AgentPlan) => Promise<void>;
}) {
  const w = useWorkspace();
  const [view, setView] = useState<WorkflowView>();
  const [version, setVersion] = useState(0);
  const observedRun = useRef<string | undefined>(undefined);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await api<WorkflowView>(`/local/sessions/${sessionId}/workflow`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setView(next);
        setError('');
        const latestRun = next.goal?.currentRunId || next.goal?.lastRunId;
        if (latestRun && latestRun !== observedRun.current) {
          observedRun.current = latestRun;
          await w.refresh();
        }
        if (activeRunId || (next.goal && ['active', 'reviewing'].includes(next.goal.status)))
          timer = setTimeout(() => void refresh(), 1800);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '工作流暂不可用');
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [sessionId, activeRunId, messageCount, version, w.refresh]);
  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      setView(await api<WorkflowView>(`/local/sessions/${sessionId}/workflow`));
      setVersion((value) => value + 1);
      setError('');
      await w.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };
  const goal = view?.goal,
    plan = view?.plan;
  const supervision = goal?.supervision;
  const presentation = plan && planStatus(plan, view?.planExecution, activeRunId, w.session?.workMode, quotaBlocked);
  const execution = view?.planExecution;
  const pendingReview = execution?.status === 'failed' && reviewIncomplete(activities[execution.runId]);
  const needsApproval = presentation?.needsApproval;
  const confirmation = view?.requests[0]?.id ??
    (plan && needsApproval ? `plan:${plan.id}:${plan.revision}` : undefined) ??
    (goal && supervision?.status === 'needs_user' ? `review:${goal.id}:${supervision.lastReview?.at ?? ''}` : undefined);
  useEffect(() => {
    if (confirmation) signalDesktopPetOnce('confirm', confirmation);
  }, [confirmation]);

  const lastGoal = useRef<typeof goal>(undefined);
  useEffect(() => {
    if (goal?.status === 'completed' && lastGoal.current?.id === goal.id && lastGoal.current.status !== 'completed')
      signalDesktopPetOnce('complete', goal.id);
    lastGoal.current = goal;
  }, [goal]);

  if (!goal && !plan && !view?.requests.length && !error) return null;
  return (
    <div className="workflow-panel" aria-label="计划与目标">
      {error && (
        <p role="alert" className="workflow-error">
          {displayError(error)}
        </p>
      )}
      {goal && (
        <div className={`goal-strip goal-${goal.status}`}>
          <Target size={16} />
          <div>
            <strong>Goal · {goalLabels[goal.status]}</strong>
            <span data-tooltip={goal.objective}>{goal.objective}</span>
            {goal.reason && <small>{goal.reason}</small>}
          </div>
          <span className="goal-budget">
            已推进 {goal.rounds} 轮 · 持续执行
          </span>
          {['active', 'reviewing'].includes(goal.status) ? (
            <button
              className="icon-button"
              aria-label="暂停目标"
              disabled={busy}
              onClick={() =>
                void act(() =>
                  post(`/local/sessions/${sessionId}/goal/control`, {
                    action: 'pause',
                    revision: goal.revision,
                  }),
                )
              }
            >
              <Pause size={16} />
            </button>
          ) : (
            !['completed', 'credit_limited', 'waiting_permission'].includes(goal.status) && (
              <button
                className="icon-button"
                aria-label="恢复目标"
                disabled={busy || !!goal.currentRunId}
                onClick={() =>
                  void act(() =>
                    post(`/local/sessions/${sessionId}/goal/control`, {
                      action: 'resume',
                      revision: goal.revision,
                    }),
                  )
                }
              >
                <Play size={16} />
              </button>
            )
          )}
        </div>
      )}
      {supervision?.enabled && (
        <details className="goal-supervision">
          <summary>
            <ShieldCheck size={13} />
            <strong>
              独立监护 ·{' '}
              {
                {
                  idle: supervision.lastReview ? '已审阅' : '等待首次审阅',
                  pending: '等待审阅',
                  running: '审阅中',
                  ready: '已审阅，待证据核对',
                  unknown: '结果待核对',
                  needs_user: '需要你确认',
                }[supervision.status]
              }
            </strong>
            {supervision.lastReview && (
              <time>
                {new Date(supervision.lastReview.at).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </time>
            )}
          </summary>
          <p className="supervision-scope">
            只审阅用户与主 Agent 的对话、目标和计划，不读取工具结果、子 Agent 或 Trace。
          </p>
          {supervision.lastReview && (
            <>
              <p>
                <strong>
                  {supervision.lastReview.outcome !== 'completed'
                    ? '审阅结果待核对'
                    : {
                        continue: '继续推进',
                        change_strategy: '建议调整策略',
                        completion_candidate: '完成声明待证据核验',
                        needs_user: '需要你确认',
                      }[supervision.lastReview.action]}
                </strong>{' '}
                · {supervision.lastReview.summary}
              </p>
              {!!supervision.lastReview.alternatives?.length && (
                <ul>
                  {supervision.lastReview.alternatives.slice(0, 6).map((alternative, index) => (
                    <li key={index}>{alternative}</li>
                  ))}
                </ul>
              )}
            </>
          )}
          {supervision.candidate && goal?.status !== 'completed' && (
            <p>完成声明仍需独立审阅和实际证据核验。</p>
          )}
        </details>
      )}
      {!!goal?.evidence.length && (
        <details className="goal-evidence">
          <summary>验收证据 · {goal.evidence.length} 项</summary>
          <ul>
            {goal.evidence.map((evidence) => (
              <li key={evidence.kind + evidence.ref}>
                <strong>
                  {{
                    file: '文件回读',
                    'engine-job': '实际引擎运行',
                    playtest: '实际输入试玩',
                    'media-job': '生成素材',
                    'visual-assessment': '视觉评分',
                    'audio-assessment': '完整原片声音保真',
                    'motion-assessment': '采样动作阶段',
                    'event-observation': '局部原观察交付',
                  }[evidence.kind] || evidence.kind}
                </strong>{' '}
                · <code>{evidence.ref}</code>
                <p>{evidence.summary}</p>
                {evidence.goalReport && evidence.sha256 &&
                  <AuditReport key={sessionId + evidence.sha256} session={sessionId} hash={evidence.sha256} />}
              </li>
            ))}
          </ul>
        </details>
      )}
      {plan && presentation && (
        <details className="plan-card" open={needsApproval}>
          <summary>
            <ListChecks size={16} />
            <strong>{pendingReview ? '已保存，画面检查未完成' : presentation.title}</strong>
            <small data-tooltip={presentation.label}>{presentation.label}</small>
            <span>{presentation.summary}</span>
            <ChevronRight size={15} />
          </summary>
          <p>{plan.objective}</p>
          <ol>
            {presentation.steps.map(({ step, verified, running, icon, detail }) => (
              <li key={step.id} className={verified ? 'plan-completed' : running ? 'plan-in_progress' : 'plan-pending'}>
                <span>{icon}</span>
                <div>
                  {step.text}
                  <small>{detail}</small>
                  <small>验收：{step.acceptance}</small>
                </div>
              </li>
            ))}
          </ol>
          {needsApproval && (
            <>
              <p className="plan-confirm-description">
                确认后，Agent 将按计划开始实现、运行和验证。
              </p>
              <button
                className="button secondary small"
                disabled={busy}
                onClick={() => void act(() => onExecute(plan))}
              >
                确认计划并开始执行
              </button>
            </>
          )}
        </details>
      )}
      {view?.requests.map((request) => {
        const internal = request.pluginId === legacyVerificationPluginId;
        const plugin = w.cloud.plugins.find((p) => p.id === request.pluginId);
        return (
          <div className="capability-request" key={request.id}>
            <PlugZap size={17} />
            <div>
              <strong>{internal ? '项目检查已内置' : '需要' + (plugin?.name || request.pluginId)}</strong>
              <p>{internal ? '继续任务将沿用当前项目权限，无需安装插件。' : request.reason}</p>
            </div>
            <button
              className="button secondary small"
              disabled={busy || plugin?.available === false}
              onClick={() =>
                void act(async () => {
                  if (!internal) await patch(`/api/plugins/${encodeURIComponent(request.pluginId)}`, {
                    installed: true,
                    enabled: true,
                  });
                  await post(`/local/sessions/${sessionId}/capabilities/${request.id}`, {
                    approved: true,
                  });
                })
              }
            >
              {internal ? '继续任务' : '启用'}
            </button>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                void act(() =>
                  post(`/local/sessions/${sessionId}/capabilities/${request.id}`, {
                    approved: false,
                  }),
                )
              }
            >
              暂不
            </button>
          </div>
        );
      })}
    </div>
  );
}
