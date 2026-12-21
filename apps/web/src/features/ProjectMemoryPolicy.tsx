import { MemoryImpactPanel } from './MemoryImpactPanel';
import { useEffect, useState } from 'react';
import { api, post } from '../api';
import type { FailureHint } from '../../../agent/memory-failure-hints';
import type { ProjectIntentSettings, MemoryMeaning } from '../../../agent/memory-intent';

export function memoryLabel(note: Partial<MemoryMeaning>) {
  const label =
    note.memoryKind &&
    { intent: '用户意图', fact: '文件事实', history: '历史经历', hypothesis: '经验假设' }[
      note.memoryKind
    ];
  const use =
    note.use &&
    {
      apply: '按范围采用',
      reference: '供参考',
      verify: '需核验',
      resolve: '取值冲突',
      shadowed: '已有同名约定',
    }[note.use];
  return [label, use].filter(Boolean).join(' · ');
}

export function ProjectMemoryPolicy({
  base,
  writable,
  refresh,
}: {
  base: string;
  writable: boolean;
  refresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<ProjectIntentSettings>();
  const [hints, setHints] = useState<FailureHint[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!open || dirty || busy) return;
    const c = new AbortController();
    const opts = { signal: c.signal };
    void Promise.all([
      api<ProjectIntentSettings>(base + '/settings', opts),
      api<{ items: FailureHint[] }>(base + '/failure-hints', opts),
    ])
      .then(([rules, recent]) => {
        if (c.signal.aborted) return;
        setData(rules);
        setHints(recent.items);
        setError('');
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [base, open, reload, dirty, busy]);

  function edit(entries: ProjectIntentSettings['entries']) {
    if (!data || !writable || busy) return;
    setData({ ...data, entries });
    setSaved(false);
    setDirty(true);
  }
  async function submit(id?: string) {
    if (!writable || !data || busy) return;
    setBusy(true);
    setError('');
    try {
      if (id) {
        await post(base + '/failure-hints/' + encodeURIComponent(id), { decision: 'discard' });
        setHints((old) => old.filter((h) => h.id !== id));
      } else {
        setData(await post<ProjectIntentSettings>(base + '/settings', data));
        setDirty(false);
        setSaved(true);
      }
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="memory-policy" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>项目约定与近期经验</summary>
      <p>清理会话后，项目约定仍然有效。移除并保存后，将重新采用仍有效的同名记忆或个人偏好。</p>
      <details className="memory-policy-help">
        <summary>如何只在分支或本轮临时修改</summary>
        <p>在会话中单独发送下面任意一行，项目约定保持不变。</p>
        <code>本分支：导出格式 = CSV</code>
        <code>仅本次：导出格式 = PDF</code>
        <code>本分支：导出格式 = 恢复默认</code>
      </details>
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          {data.entries.map((rule, i) => (
            <div key={i} className="memory-policy-row">
              {(['title', 'text'] as const).map((key) => (
                <input
                  key={key}
                  aria-label={(key === 'title' ? '约定名称' : '默认值') + (i + 1)}
                  placeholder={key === 'title' ? '导出格式' : 'PDF'}
                  value={rule[key]}
                  readOnly={!writable}
                  disabled={busy}
                  maxLength={key === 'title' ? 60 : 180}
                  onChange={(e) =>
                    edit(
                      data.entries.map((r, j) => (j === i ? { ...r, [key]: e.target.value } : r)),
                    )
                  }
                />
              ))}
              {writable && (
                <button
                  disabled={busy}
                  onClick={() => edit(data.entries.filter((_, j) => j !== i))}
                >
                  移除
                </button>
              )}
            </div>
          ))}
          {!data.entries.length && <p>还没有独立保存的约定。</p>}
          {writable && (
            <div className="memory-policy-actions">
              <button
                className="button secondary small-button"
                disabled={busy || data.entries.length >= 8}
                onClick={() => edit([...data.entries, { title: '', text: '' }])}
              >
                添加约定
              </button>
              <button
                className="button primary small-button"
                disabled={
                  busy || !dirty || data.entries.some((r) => !r.title.trim() || !r.text.trim())
                }
                onClick={() => void submit()}
              >
                保存约定
              </button>
              {saved && <span role="status">约定已保存</span>}
            </div>
          )}
        </>
      )}
      {(dirty || error) && (
        <button
          disabled={busy}
          onClick={() => {
            setDirty(false);
            setData(undefined);
            setSaved(false);
            setReload((n) => n + 1);
          }}
        >
          {dirty ? '放弃修改并重新加载' : '重新加载'}
        </button>
      )}
      <h4>近期检查与修复线索</h4>
      {!hints.length && data && <p>暂无需要核对的线索。</p>}
      {hints.map((h) => (
        <article key={h.id}>
          <strong>{h.title}</strong>
          <p>{h.text}</p>
          <MemoryImpactPanel key={base + "/" + h.id} base={base} lesson={h.id} writable={writable} />
          <div className="memory-policy-actions">
            <small>仅提醒核查 · {new Date(h.expiresAt).toLocaleString()} 失效</small>
            {writable && (
              <button className="link" disabled={busy} onClick={() => void submit(h.id)}>
                忽略此线索
              </button>
            )}
          </div>
        </article>
      ))}
    </details>
  );
}
