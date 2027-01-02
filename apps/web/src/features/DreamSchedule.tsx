import type { idleBudget } from '../../../agent/dream-idle';

export type DreamBudget = ReturnType<typeof idleBudget>;
export function DreamSchedule({
  budget,
  disabled,
  save,
}: {
  budget: DreamBudget;
  disabled: boolean;
  save: (hours: number) => void;
}) {
  return (
    <select
      aria-label="Dream 复盘周期"
      disabled={disabled}
      value={budget.intervalHours}
      onChange={(event) => save(Number(event.target.value))}
    >
      <option value={0}>关闭</option>
      <option value={3}>每 3 小时</option>
      <option value={24}>每 24 小时</option>
    </select>
  );
}
export function DreamStatus({ budget: b }: { budget: DreamBudget }) {
  return (
    <>
      {b.intervalHours > 0 && b.nextAt && (
        <p>下次检查预计在 {new Date(b.nextAt).toLocaleString()}，忙碌时顺延。</p>
      )}
      <p>
        今日（UTC）已用 {b.runs} 批，{b.calls} 次请求，已计量 {b.tokens} token
        {b.unknown > 0 && '，另有 ' + b.unknown + ' 次用量未知'}。
      </p>
      {b.lastResult && (
        <p>
          最近一次复盘
          {b.lastResult === 'ok'
            ? '发现 ' + (b.lastFindings ?? 0) + ' 项，过滤 ' + (b.lastRejected ?? 0) + ' 项'
            : b.lastResult === 'running'
              ? '正在处理'
              : '未完成'}
          。
        </p>
      )}
    </>
  );
}
