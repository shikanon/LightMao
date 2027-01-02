import { DreamSchedule, DreamStatus, type DreamBudget as IdleReview } from './DreamSchedule';
import { useEffect, useState } from 'react';
import type { HistorySnapshot } from '../../../agent/memory-history-learning';
import type { UserMemoryPreferences } from '../../../agent/memory-preferences';
import { api, post } from '../api';

export function MemoryLearningSettings({
  base,
  writable,
  onChange,
}: {
  base: string;
  writable: boolean;
  onChange: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [batches, setBatches] = useState<HistorySnapshot[]>([]);
  const [idle, setIdle] = useState<IdleReview>();
  const idlePath = base + '/idle-review';
  const historyPath = base + '/history-snapshots';
  useEffect(() => {
    if (!expanded || !writable) return;
    const c = new AbortController();
    const refresh = (event?: Event) => {
      if (event)
        void api<HistorySnapshot[]>(historyPath, { signal: c.signal })
          .then(setBatches)
          .catch((e) => {
            if (!c.signal.aborted) setError(e.message);
          });
      void api<IdleReview>(idlePath, { signal: c.signal })
        .then(setIdle)
        .catch((e) => {
          if (!c.signal.aborted) setError(e.message);
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      c.abort();
      window.removeEventListener('focus', refresh);
    };
  }, [idlePath, historyPath, expanded, writable]);
  const [preferences, setPreferences] = useState<UserMemoryPreferences>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const prefPath = '/local/memory/preferences';
  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    Promise.all([
      api<HistorySnapshot[]>(historyPath, { signal: controller.signal }),
      api<UserMemoryPreferences>(prefPath, { signal: controller.signal }),
    ])
      .then(([history, prefs]) => {
        setBatches(history);
        setPreferences(prefs);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(String(e));
      });
    return () => controller.abort();
  }, [expanded, historyPath]);
  async function act(action: () => Promise<string>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      setMessage(await action());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  function generate(useModel: boolean) {
    return act(async () => {
      const result = await post<{ scanned: number; findings: number; rejected?: number }>(
        historyPath,
        { useModel },
      );
      setBatches(await api<HistorySnapshot[]>(historyPath));
      onChange();
      return (
        `新扫描 ${result.scanned} 个会话，本批发现 ${result.findings} 项。` +
        (result.rejected ? '复核过滤 ' + result.rejected + ' 项。' : '')
      );
    });
  }
  function decide(id: string, decision: 'accept' | 'discard', index?: number) {
    return act(async () => {
      await post(historyPath + '/' + encodeURIComponent(id), { decision, index });
      setBatches(await api<HistorySnapshot[]>(historyPath));
      onChange();
      if (index !== undefined) return '已撤回该条经验。';
      return decision === 'accept' ? '批次经验已可供后续会话引用。' : '已撤回该批次的自动经验。';
    });
  }
  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>历史学习与个人偏好</summary>
      {expanded && (
        <>
          <h3>跨会话复盘</h3>
          {writable && idle && (
            <fieldset disabled={busy}>
              <legend>项目 Dream（计费）</legend>
              <p>
                登录后由本地服务定时检查。只有本项目有新完成的任务且服务空闲时，才将相关历史片段、工具回执和笔记交给审阅模型。只归纳项目经验，不提炼个人偏好。
              </p>
              <p>每批最多三次请求，包含按需补充执行轨迹和独立复核。经验是可撤回的参考。</p>
              <label>
                复盘周期{' '}
                <DreamSchedule
                  budget={idle}
                  disabled={busy}
                  save={(intervalHours) => {
                    void act(async () => {
                      setIdle(await post<IdleReview>(idlePath, { intervalHours }));
                      return intervalHours ? '已启用项目定时复盘。' : '已关闭项目定时复盘。';
                    });
                  }}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  disabled={!idle.dailyRuns}
                  checked={idle.reviewNotes}
                  onChange={(event) => {
                    const reviewNotes = event.target.checked;
                    void act(async () => {
                      setIdle(
                        await post<IdleReview>(idlePath, {
                          intervalHours: idle.intervalHours,
                          reviewNotes,
                        }),
                      );
                      return reviewNotes ? '已启用旧笔记复核。' : '已关闭旧笔记复核。';
                    });
                  }}
                />
                同时复核旧笔记
              </label>
              <p>
                开启后每批额外复核至多一篇旧笔记，最多增加三次请求。模型可读取相关依据和源码节选，修改建议需确认后才会应用。
              </p>
              <DreamStatus budget={idle} />
            </fieldset>
          )}
          {writable && (
            <>
              <button disabled={busy} onClick={() => void generate(false)}>
                扫描重复问题
              </button>{' '}
              <button disabled={busy} onClick={() => void generate(true)}>
                使用模型归纳历史（最多三次计费请求）
              </button>
            </>
          )}
          {batches.length === 0 && <p>尚无跨会话复盘批次。</p>}
          {batches.map((batch) => (
            <details key={batch.id}>
              <summary>
                {new Date(batch.at).toLocaleString()} ·{' '}
                {batch.origin === 'local' ? '重复问题' : '模型归纳'} · {batch.findings.length} 项 ·{' '}
                {
                  {
                    pending: '待处理',
                    accepting: '等待继续写入',
                    accepted: '已启用',
                    discarded: '已撤回',
                  }[batch.status]
                }
              </summary>
              <ul>
                {batch.findings.map((finding, i) => (
                  <li key={i}>
                    <strong>{finding.title}</strong>
                    <p>{finding.claim}</p>
                    {batch.discardedIndices?.includes(i) ? (
                      <p>已撤回</p>
                    ) : (
                      writable &&
                      batch.origin === 'model' &&
                      batch.status === 'accepted' && (
                        <button disabled={busy} onClick={() => void decide(batch.id, 'discard', i)}>
                          撤回这条经验
                        </button>
                      )
                    )}
                    {finding.appliesWhen && (
                      <dl>
                        <dt>适用条件</dt>
                        <dd>{finding.appliesWhen}</dd>
                        {finding.keepStep && (
                          <>
                            <dt>保留步骤</dt>
                            <dd>{finding.keepStep}</dd>
                          </>
                        )}
                        {finding.correctStep && (
                          <>
                            <dt>需纠正的步骤</dt>
                            <dd>{finding.correctStep}</dd>
                          </>
                        )}
                        {finding.outcomeDifference && (
                          <>
                            <dt>成败差异</dt>
                            <dd>{finding.outcomeDifference}</dd>
                          </>
                        )}
                        {finding.alternative && (
                          <>
                            <dt>备选方法</dt>
                            <dd>{finding.alternative}</dd>
                          </>
                        )}
                        {finding.expiresAt && (
                          <>
                            <dt>短期警示有效期</dt>
                            <dd>{new Date(finding.expiresAt).toLocaleString()}</dd>
                          </>
                        )}
                        <dt>核验方法</dt>
                        <dd>{finding.verifyWith}</dd>
                        <dt>停用条件</dt>
                        <dd>{finding.withdrawWhen}</dd>
                      </dl>
                    )}
                    {finding.sources.map((source, j) => (
                      <details key={j}>
                        <summary>
                          会话 {source.sessionId} · {source.role ?? source.kind}
                        </summary>
                        <blockquote>{source.quote}</blockquote>
                      </details>
                    ))}
                  </li>
                ))}
              </ul>
              {writable && batch.status === 'accepted' && (
                <button disabled={busy} onClick={() => void decide(batch.id, 'discard')}>
                  撤回本批经验
                </button>
              )}
              {writable && ['pending', 'accepting'].includes(batch.status) && (
                <>
                  <button disabled={busy} onClick={() => void decide(batch.id, 'accept')}>
                    启用批次
                  </button>{' '}
                  <button disabled={busy} onClick={() => void decide(batch.id, 'discard')}>
                    撤回批次
                  </button>
                </>
              )}
            </details>
          ))}
          <h3>个人跨项目偏好</h3>
          <p>保存后在当前账号的其他项目中生效。同名项目规则优先。</p>
          {preferences && (
            <fieldset disabled={busy}>
              <legend>协作偏好</legend>
              {preferences.entries.map((entry, i) => (
                <div key={i}>
                  <input
                    aria-label={'偏好名称 ' + (i + 1)}
                    placeholder="偏好名称"
                    maxLength={60}
                    value={entry.key}
                    onChange={(e) =>
                      setPreferences({
                        ...preferences,
                        entries: preferences.entries.map((v, j) =>
                          j === i ? { ...v, key: e.target.value } : v,
                        ),
                      })
                    }
                  />
                  <input
                    aria-label={'偏好内容 ' + (i + 1)}
                    placeholder="偏好内容"
                    maxLength={240}
                    value={entry.value}
                    onChange={(e) =>
                      setPreferences({
                        ...preferences,
                        entries: preferences.entries.map((v, j) =>
                          j === i ? { ...v, value: e.target.value } : v,
                        ),
                      })
                    }
                  />
                  <button
                    onClick={() =>
                      setPreferences({
                        ...preferences,
                        entries: preferences.entries.filter((_, j) => j !== i),
                      })
                    }
                  >
                    移除
                  </button>
                </div>
              ))}
              <button
                disabled={preferences.entries.length >= 12}
                onClick={() =>
                  setPreferences({
                    ...preferences,
                    entries: [...preferences.entries, { key: '', value: '' }],
                  })
                }
              >
                添加偏好
              </button>{' '}
              <button
                disabled={preferences.entries.some((v) => !v.key.trim() || !v.value.trim())}
                onClick={() =>
                  void act(async () => {
                    setPreferences(await post<UserMemoryPreferences>(prefPath, preferences));
                    return '个人偏好已保存。';
                  })
                }
              >
                保存偏好
              </button>
            </fieldset>
          )}
          {message && <p role="status">{message}</p>}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </details>
  );
}
