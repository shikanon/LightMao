import { useEffect, useState } from 'react';
import { memoryLabel } from './ProjectMemoryPolicy';
import { api } from '../api';
import type { ProjectMemoryFiles } from '../../../agent/project-memory-files';

type Page = Awaited<ReturnType<ProjectMemoryFiles['browseTopics']>>;

export function ProjectMemoryTopics({ base, revision, select }: {
  base: string;
  revision: number;
  select: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ offset: String(offset), ...(topic ? { topic } : {}) });
    setPage(undefined);
    setError('');
    void api<Page>(base + '/topics?' + query, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setPage(value); })
      .catch(e => { if (!controller.signal.aborted) setError(String(e?.message ?? e)); });
    return () => controller.abort();
  }, [base, revision, open, topic, offset]);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>项目记忆专题</summary>
    {error && <p role="alert">{error}</p>}
    {topic && <button onClick={() => { setTopic(''); setOffset(0); }}>返回专题目录</button>}
    {page?.topics?.length === 0 && <p>当前还没有生效的项目记忆。</p>}
    {page?.topics?.map(item => <button key={item.name} onClick={() => {
      setTopic(item.name);
      setOffset(0);
    }}>{item.name}（{item.notes}）</button>)}
    {page?.entries && <>
      <h4>{topic}（{page.notes}）</h4>
      {page.entries.map(entry => <article key={entry.sources[0].id}>
        <strong>{entry.title}</strong> <small>{memoryLabel(entry)}</small>
        {entry.appliesWhen && <p>适用范围　{entry.appliesWhen}</p>}
        {entry.withdrawWhen && <p>失效条件　{entry.withdrawWhen}</p>}
        {entry.incompleteConditions && <p>条件过长或不一致，请核对原文。</p>}
        <p>{entry.text}{entry.truncated && '…'}</p>
        {entry.sources.map(source => <button key={source.id} onClick={() => select(source.id)}>
          {source.category} · r{source.revision}{source.needsReview ? ' · 待复核' : ''}
        </button>)}
      </article>)}
    </>}
    {offset > 0 && <button onClick={() => setOffset(0)}>回到首页</button>}
    {page?.nextOffset != null && <button onClick={() => setOffset(page.nextOffset!)}>下一页</button>}
  </details>;
}
