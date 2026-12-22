import type { AgentPlan, PlanExecution, WorkMode } from '../../../../packages/shared/types.ts';

// A run ending, a model reporting work, and the host verifying a requirement
// are separate events. Only Plan mode can ask to start execution.
export function planStatus(
  plan: AgentPlan,
  execution: PlanExecution | undefined,
  activeRunId: string | undefined,
  mode: WorkMode | undefined,
  quotaBlocked: boolean,
) {
  const active = !!activeRunId && (!execution || execution.runId === activeRunId);
  const planning = execution ? execution.mode === 'plan' : !plan.originRunId && mode === 'plan';
  const needsApproval =
    planning &&
    !plan.goalId &&
    !plan.approvedAt &&
    !activeRunId &&
    !quotaBlocked &&
    (!execution || execution.status === 'completed') &&
    plan.steps.some((step) => step.status === 'pending' || step.status === 'in_progress');
  const ended = !!execution && execution.status !== 'running';
  const steps = plan.steps.map((step) => {
    const activity = execution?.steps.find((row) => row.id === step.id);
    const verified = activity?.verified ?? (step.status === 'completed' && !!step.completion);
    const observed = !!activity?.succeeded;
    const running = active && !ended && step.status === 'in_progress';
    const fileEvidence = step.completion?.evidence.every((e) => e.kind === 'file');
    const status = verified
      ? fileEvidence
        ? '文件证据已核验'
        : '核验通过'
      : running
        ? '进行中'
        : step.status === 'reported'
          ? '已汇报，尚未核验'
          : observed
            ? '有执行记录，尚未核验'
            : activity?.failed
              ? '操作未成功'
              : step.status === 'pending'
                ? '待执行'
                : '尚未核验';
    const facts = [
      activity?.succeeded && `${activity.succeeded} 次操作成功`,
      activity?.checks && `${activity.checks} 次技术检查通过`,
      activity?.interactions && `${activity.interactions} 次浏览器操作`,
      activity?.failed && `${activity.failed} 次操作未确认成功`,
    ].filter(Boolean);
    return {
      step,
      status,
      observed,
      verified,
      running,
      detail: [status, ...facts].join(' · '),
      icon: verified ? '✓' : running ? '◉' : observed || step.status === 'reported' ? '◇' : '○',
    };
  });
  const verified = steps.filter((s) => s.verified).length;
  const observed = steps.filter((s) => s.observed || s.verified).length;
  const reported = steps.filter((s) => !s.verified && s.step.status === 'reported').length;
  const total = steps.length;
  const title =
    quotaBlocked && !ended
      ? '计划已暂停'
      : needsApproval
        ? '计划待确认'
        : active && !ended
          ? planning
            ? '正在制定计划'
            : '正在执行计划'
          : execution?.status === 'cancelled'
            ? '运行已取消'
            : execution?.status === 'failed'
              ? '运行失败'
              : execution?.status === 'interrupted'
                ? '运行已中断'
                : execution?.mode === 'act' && ended
                  ? verified === total
                    ? '计划已核验'
                    : '运行已结束'
                  : '实施计划';
  const summary = [
    observed && observed !== verified && `有执行记录 ${observed}/${total}`,
    verified
      ? `已核验 ${verified}/${total}`
      : reported && !observed
        ? `已汇报 ${reported}/${total}`
        : observed
          ? '尚未核验'
          : `${total} 个步骤`,
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    needsApproval,
    steps,
    title,
    summary,
    label: steps.find((row) => row.running)?.step.text || plan.objective,
  };
}
