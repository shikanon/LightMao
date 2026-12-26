import { useEffect, useState } from 'react';
import {
  impactFeedback,
  type ImpactFeedback,
  type ImpactReport,
  type ImpactRow,
} from '../../../../packages/shared/memory-impact';
import type { Run } from '../../../../packages/shared/types';
import { api, post } from '../api';

const labels: Record<ImpactFeedback, string> = {
  helped: '帮助完成',
  avoided: '避免旧错',
  wrong: '误导决策',
  rework: '造成返工',
  neutral: '没有影响',
};
const statuses = {
  running: '运行中',
  failed: '运行失败',
  completed: '运行完成',
  cancelled: '已取消',
  interrupted: '已中断',
};
const delta = (v: number | null, unit: string) =>
  v === null
    ? unit + ' 未知'
    : v === 0
      ? unit + ' 持平'
      : (v > 0 ? '少用 ' : '多用 ') + Math.abs(v).toLocaleString() + ' ' + unit;
function RunDetail({ row }: { row: ImpactRow }) {
  const [open, setOpen] = useState(false);
  const [run, setRun] = useState<Run | null>();
  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    api<Run>('/local/runs/' + encodeURIComponent(row.runId), { signal: request.signal })
      .then((value) => {
        if (!request.signal.aborted) setRun(value.sessionId === row.sessionId ? value : null);
      })
      .catch(() => {
        if (!request.signal.aborted) setRun(null);
      });
    return () => request.abort();
  }, [open, row.runId, row.sessionId]);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看当时的任务和回答</summary>
      {open &&
        (run ? (
          <>
            <p>{run.prompt}</p>
            <p>{run.text || '未留下回答'}</p>
          </>
        ) : run === null ? (
          '原运行不可用'
        ) : (
          '正在读取…'
        ))}
    </details>
  );
}

export function MemoryImpactPanel({
  base,
  lesson,
  writable,
}: {
  base: string;
  lesson?: string;
  writable: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<ImpactReport>();
  const [offset, setOffset] = useState(0);
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endpoint = base + '/impact';
  useEffect(() => {
    if (!open) return;
    const req = new AbortController();
    setError('');
    setReport(undefined);
    api<ImpactReport>(
      endpoint + '?offset=' + offset + (lesson ? '&lesson=' + encodeURIComponent(lesson) : ''),
      {
        signal: req.signal,
      },
    )
      .then((result) => {
        if (!req.signal.aborted) setReport(result);
      })
      .catch((e) => {
        if (!req.signal.aborted) setError(e.message);
      });
    return () => req.abort();
  }, [open, endpoint, lesson, offset, revision]);
  async function change(row: ImpactRow, key: ImpactFeedback) {
    if (busy || !writable) return;
    setBusy(true);
    const feedback = row.feedback.includes(key)
      ? row.feedback.filter((k) => k !== key)
      : key === 'neutral'
        ? [key]
        : [...row.feedback.filter((k) => k !== 'neutral'), key];
    try {
      await post(endpoint + '/' + encodeURIComponent(row.runId), {
        lesson: row.lesson,
        version: row.version,
        feedbackRevision: row.feedbackRevision,
        feedback,
      });
      refresh((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      className="memory-impact"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) setOffset(0);
      }}
    >
      <summary>{lesson ? '经验收益与反馈' : '最近的经验反馈（含已失效线索）'}</summary>
      {open && (
        <>
          {error && <p role="alert">{error}</p>}
          {!report && !error && <small role="status">正在读取…</small>}
          {report && !report.rows.length && <p>暂无投递记录。下次进入模型请求后开始统计。</p>}
          {!!report?.rows.length && (
            <>
              <p>
                运行完成不代表交付已验收。
                {writable
                  ? '帮助、避错、误导和返工由你标记，可多选，再点一次撤销。'
                  : '当前仅可查看反馈。'}
              </p>
              {report.versions.map((v) => (
                <div className="impact-version" key={v.version}>
                  <strong>
                    {v.revision != null ? '修订 ' + v.revision + ' · ' : ''}
                    {v.version.slice(0, 8)} · {v.runs} 次投递{v.review ? ' · 建议复核' : ''}
                  </strong>
                  <p>
                    未评价 {v.unrated} ·{' '}
                    {impactFeedback.map((k) => labels[k] + ' ' + v[k]).join(' · ')}
                  </p>
                  <small>
                    引用 {v.cited} · 复验支持 {v.verified} · 反例 {v.contradicted} · 用户纠正{' '}
                    {v.corrected} · 提醒后重犯 {v.repeated} · 同题未重现 {v.possibleAvoidance}
                  </small>
                  <p>
                    {v.toolPairs ? (
                      <>
                        同题 {v.toolPairs} 对，{delta(v.toolsSaved, '次工具调用')}。{v.tokenPairs}{' '}
                        对有主模型用量，{delta(v.tokenPairs ? v.tokensSaved : null, 'token')}。
                      </>
                    ) : (
                      '暂无同题对照，节省量未知。'
                    )}
                  </p>
                </div>
              ))}
              <small>
                与此前同模型、同题且只缺这条经验的独立会话比较。差异仅供参考，任务质量需单独核对。
              </small>
              {report.rows.map((row) => (
                <article key={row.runId + '/' + row.lesson}>
                  {!lesson && (
                    <p>
                      {{ note: '项目记忆', trial: '试用经验', hint: '失败线索' }[row.kind]} ·{' '}
                      <code data-tooltip={row.lesson}>{row.lesson.slice(0, 12)}</code>
                    </p>
                  )}
                  <strong>
                    {new Date(row.startedAt).toLocaleString()} · {row.version.slice(0, 8)}
                    {row.branch ? ' · 分叉或工作树' : ''}
                  </strong>
                  <p>
                    {statuses[row.status]}
                    {row.goalAccepted === true
                      ? ' · 所属目标已验收'
                      : row.goalAccepted === false
                        ? ' · 所属目标未验收'
                        : ''}
                    {row.cited ? ' · 已引用' : ''}
                    {row.verified ? ' · 复验支持' : ''}
                    {row.contradicted ? ' · 工具反例' : ''}
                    {row.corrected ? ' · 用户已纠正' : ''}
                    {row.repeated ? ' · 提醒后重犯' : ''}
                    {row.feedback.includes('wrong') || row.feedback.includes('rework')
                      ? ' · 建议复核'
                      : ''}
                    {row.cost?.possibleAvoidance ? ' · 同题未重现' : ''}
                  </p>
                  <small>
                    {row.model ?? '模型不确定'} · 工具 {row.tools} 次，报错 {row.toolErrors} 次 ·{' '}
                    {row.tokens?.toLocaleString() ?? '未知'} token
                  </small>
                  <p>
                    {row.cost ? (
                      <span data-tooltip={'对照运行 ' + row.cost.controlRun}>
                        {delta(row.cost.toolsSaved, '次工具调用')} ·{' '}
                        {delta(row.cost.tokensSaved, 'token')}
                      </span>
                    ) : (
                      '暂无同题对照'
                    )}
                  </p>
                  <RunDetail row={row} />
                  <div className="memory-policy-actions">
                    {writable ? (
                      impactFeedback.map((key) => (
                        <button
                          type="button"
                          key={key}
                          aria-pressed={row.feedback.includes(key)}
                          disabled={busy}
                          onClick={() => void change(row, key)}
                        >
                          {row.feedback.includes(key) ? '✓ ' : ''}
                          {labels[key]}
                        </button>
                      ))
                    ) : (
                      <small>
                        {row.feedback.map((key) => labels[key]).join(' · ') || '暂无人工反馈'}
                      </small>
                    )}
                  </div>
                </article>
              ))}
            </>
          )}
          <div className="memory-policy-actions">
            {offset > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setOffset(Math.max(0, offset - 12))}
              >
                上一页
              </button>
            )}
            {report?.next != null && (
              <button type="button" disabled={busy} onClick={() => setOffset(report.next!)}>
                下一页
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => refresh((n) => n + 1)}>
              刷新记录
            </button>
          </div>
        </>
      )}
    </details>
  );
}
