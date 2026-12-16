import { MemoryImpactPanel } from './MemoryImpactPanel';
import { useEffect, useState } from 'react';
import type { TrialListPage } from '../../../agent/project-memory-trials';
import { api, post } from '../api';

function trialLabel(item: TrialListPage['items'][number]) {
  if (item.status === 'suspended') return item.counterexample ? '遇到反例，已暂停' : '已手动暂停';
  if (item.validationUnavailable) return item.expired ? '核验失效，试用到期' : '独立核验失效，需重新核验';
  if (item.candidateStatus === 'approved' && item.status === 'validated') return '已晋升为项目记忆';
  if (item.candidateStatus && !['candidate', 'approved'].includes(item.candidateStatus))
    return '候选已退出试用';
  if (item.expired) return '试用到期';
  return item.status === 'validated'
    ? item.publication === 'needs_review'
      ? '适用范围待复核'
      : '已验证，等待同步'
    : '试用中';
}

export function ProjectMemoryTrialsPanel({
  base,
  writable,
  revision,
  select,
}: {
  base: string;
  writable: boolean;
  revision: number;
  select: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [page, setPage] = useState<TrialListPage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError('');
    setPage(undefined);
    api<TrialListPage>(base + '/trials?offset=' + offset, { signal: controller.signal })
      .then((p) => {
        if (!controller.signal.aborted) setPage(p);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(String(e));
      });
    return () => controller.abort();
  }, [open, base, revision, reload, offset]);
  async function change(id: string, action: 'pause' | 'resume') {
    setBusy(true);
    setError('');
    try {
      await post(base + '/trials/' + encodeURIComponent(id) + '/' + action);
      setReload((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>项目试用经验</summary>
      {open && (
        <>
          {!page && !error && <p role="status">正在加载试用经验…</p>}
          {page?.items.length === 0 && <p>暂无试用经验。</p>}
          {page?.items.map((t) => (
            <details key={t.id}>
              <summary>
                {t.lesson.title} · {trialLabel(t)}
              </summary>
              <p>{t.lesson.claim}</p>
              <MemoryImpactPanel key={base + "/" + t.id} base={base} lesson={t.id} writable={writable} />
              <dl>
                <dt>适用条件</dt>
                <dd>{t.lesson.appliesWhen}</dd>
                <dt>验证方法</dt>
                <dd>{t.lesson.verifyWith}</dd>
                <dt>撤回条件</dt>
                <dd>{t.lesson.withdrawWhen}</dd>
                <dt>检索记录</dt>
                <dd>
                  检索命中 {t.usage.recallCount} 次，按 ID 读取 {t.usage.readCount} 次
                </dd>
                <dt>试用截止</dt>
                <dd>{new Date(t.expiresAt).toLocaleDateString()}</dd>
                {t.repair && <>
                  <dt>待核对假设</dt>
                  <dd>{t.repair.hypothesis}</dd>
                  <dt>失败回执</dt>
                  <dd><code>{t.repair.failedRef}</code></dd>
                  <dt>实际修改</dt>
                  {t.repair.changes.map(c => <dd key={c.ref}>{c.path} · <code>{c.ref}</code></dd>)}
                  <dt>同条件复验</dt>
                  <dd>{t.repair.scope.tool} · {t.repair.scope.entry} · {t.repair.scope.goal}</dd>
                  <dd>源码 {t.repair.fromSource?.slice(0, 12)} → {t.repair.toSource?.slice(0, 12)}。复验通过，因果关系仍需核对。</dd>
                </>}
                <dt>{t.source.taskId ? '子任务证据' : '主任务证据'}</dt>
                <dd>
                  {t.source.taskId ?? t.repair?.runId} · <code>{t.lesson.evidenceRef}</code>
                </dd>
                <dt>原文</dt>
                <dd>{t.source.quote}</dd>
                {t.validationUnavailable && <>
                  <dt>试用经验 ID</dt>
                  <dd><code>{t.id}</code></dd>
                  <dt>失效的独立核验回执</dt>
                  <dd><code>{t.previousValidationRef ?? '缺失'}</code></dd>
                </>}
                {t.validation && (
                  <>
                    <dt>独立核验回执</dt>
                    <dd>
                      <code>{t.validation.ref}</code>
                    </dd>
                  </>
                )}
                {t.counterexample && (
                  <>
                    <dt>反例回执</dt>
                    <dd>
                      <code>{t.counterexample.ref}</code>
                    </dd>
                  </>
                )}
              </dl>
              {t.candidateId && (
                <button onClick={() => select(t.candidateId!)}>查看项目笔记</button>
              )}
              {writable &&
                (!t.expired || t.status === 'validated') &&
                t.status !== 'suspended' &&
                (!t.candidateStatus || ['approved', 'candidate'].includes(t.candidateStatus)) && (
                  <button disabled={busy} onClick={() => void change(t.id, 'pause')}>
                    暂停试用
                  </button>
                )}
              {writable && !t.expired && !!t.pausedByUserAt && !t.counterexample && (
                <button disabled={busy} onClick={() => void change(t.id, 'resume')}>
                  恢复试用
                </button>
              )}
            </details>
          ))}
          {offset > 0 && (
            <button onClick={() => setOffset(Math.max(0, offset - 25))}>上一页</button>
          )}
          {page?.nextOffset != null && (
            <button onClick={() => setOffset(page.nextOffset!)}>下一页</button>
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </details>
  );
}
