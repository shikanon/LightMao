import { useEffect, useState } from 'react';
import { api, post } from '../api';
import type { Experience, CorrectionAudit, MemoryAttention } from '../../../agent/project-memory-files';
const labels: Record<string, string> = {
  approved: '已确认',
  candidate: '待审阅',
  disputed: '有争议',
  retired: '已停用',
};
type Entry = Experience & {
  backlinks: { id: string; topic: string }[];
  parallels: { id: string; topic: string }[];
};
type Review = {
  examined: number;
  candidateObservations: number;
  disputed: number;
  attention?: number;
  unavailable: number;
  nextCursor: number | null;
};
type SourcePage = {
  text: string;
  nextOffset: number | null;
  subsequent: { id: string; role: string; excerpt: string }[];
  originalStillMatches: boolean;
};
type QueueCorrection = CorrectionAudit & {
  topic: string;
  noteRevision: number;
  locked: boolean;
  liveAuditStatus: string | null;
};
type Queue = { corrections: QueueCorrection[]; attention: MemoryAttention[] };
type HistoryItem = {
  revision: number;
  status: keyof typeof labels | string;
  topic: string;
  text: string;
  reason: string;
  at: string;
  sourceKind?: string;
  locked: boolean;
  correctedBy: string | null;
};
type DreamCandidate = {
  id: string;
  noteId: string;
  noteRevision: number;
  noteTitle: string;
  proposedTitle?: string;
  proposedText: string;
  reason: string;
  evidenceQuote: string;
  confidence?: number;
  model?: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  resultingRevision?: number;
};
type DreamSummary = {
  examined: number;
  verified: number;
  called: number;
  candidates: number;
  duplicated: number;
  invalid: number;
  errors: { noteId: string; message: string }[];
  model?: string;
};
type FtsStatus = {
  supported: boolean;
  indexed: number;
  payloads: number;
  missing: number;
  payloadBytes: number;
};
type RebuildJob = {
  running: boolean;
  indexed: number;
  total: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
};
type ArchiveSearchResult = {
  engine: string;
  matches: {
    ref: string; name: string; at: string; runId: string; sessionId: string; projectId: string; snippet: string;
  }[];
  hasMore: boolean;
  indexLag?: number;
};
type RetentionConfig = {
  owner: string;
  enabled: boolean;
  payloadDays: number;
  sessionDays: number;
  minAgeDays: number;
  purgeSessions: boolean;
  batchLimit: number;
  updatedAt: string;
};
type RetentionPlan = {
  cutoff: { payload: string; session: string };
  payload: { candidates: number; bytes: number };
  sessions: { candidates: number; toolDetails: number; toolPayloads: number; payloadBytes: number };
  totals: { candidates: number; bytes: number };
};
type GcReport = {
  id: string;
  at: string;
  deletedPayloads: number;
  freedPayloadBytes: number;
  deletedSessions: number;
  deletedToolDetails: number;
  deletedSessionPayloads: number;
  remainingPayloadCandidates: number;
  batches: number;
};
export function ProjectMemory({ projectId, writable }: { projectId: string; writable: boolean }) {
  const base = `/local/projects/${encodeURIComponent(projectId)}/memory`;
  const [query, Q] = useState(''),
    [offset, O] = useState(0),
    [rev, R] = useState(0),
    [items, L] = useState<Experience[]>([]),
    [open, S] = useState(''),
    [entry, E] = useState<Entry>(),
    [reason, T] = useState(''),
    [auditReason, A] = useState(''),
    [busy, B] = useState(false),
    [error, F] = useState(''),
    [review, D] = useState<Review>(),
    [replacement, U] = useState(''),
    [queue, Qq] = useState<Queue>({ corrections: [], attention: [] }),
    [history, H] = useState<HistoryItem[]>([]),
    [loaded, P] = useState<{ id: string; page: SourcePage }>(),
    [cands, C] = useState<DreamCandidate[]>([]),
    [dreamSummary, DS] = useState<DreamSummary>();
  const source = loaded?.id === open ? loaded.page : undefined;
  useEffect(() => {
    const c = new AbortController();
    F('');
    L([]);
    void api<Experience[]>(base + '?query=' + encodeURIComponent(query) + '&offset=' + offset, {
      signal: c.signal,
    })
      .then((v) => {
        if (!c.signal.aborted) L(v);
      })
      .catch((e) => {
        if (!c.signal.aborted) F(e.message);
      });
    return () => c.abort();
  }, [base, query, offset, rev]);
  useEffect(() => {
    const c = new AbortController();
    E(undefined);
    P(undefined);
    T('');
    if (open)
      void api<Entry>(base + '/' + open, { signal: c.signal })
        .then((v) => {
          if (!c.signal.aborted) {
            E(v);
            U(v.text);
          }
        })
        .catch((e) => {
          if (!c.signal.aborted) F(e.message);
        });
    return () => c.abort();
  }, [base, open, rev]);
  useEffect(() => {
    const c = new AbortController();
    H([]);
    if (open)
      void api<HistoryItem[]>(base + '/' + open + '/history', { signal: c.signal })
        .then((v) => !c.signal.aborted && H(v))
        .catch(() => {});
    return () => c.abort();
  }, [base, open, rev]);
  useEffect(() => {
    const c = new AbortController();
    void api<Queue>(base + '/queue', { signal: c.signal })
      .then((v) => !c.signal.aborted && Qq(v))
      .catch(() => {});
    return () => c.abort();
  }, [base, rev]);
  useEffect(() => {
    const c = new AbortController();
    void api<DreamCandidate[]>(base + '/dream-candidates', { signal: c.signal })
      .then((v) => !c.signal.aborted && C(v))
      .catch(() => {});
    return () => c.abort();
  }, [base, rev]);
  const act = async (f: () => Promise<unknown>) => {
    B(true);
    F('');
    try {
      await f();
      R((x) => x + 1);
    } catch (e) {
      F(e instanceof Error ? e.message : String(e));
    } finally {
      B(false);
    }
  };
  const audit = (decision: 'confirm' | 'revert') =>
    entry &&
    act(() =>
      post(base + '/' + entry.id + '/audit', {
        revision: entry.revision,
        decision,
        ...(auditReason.trim() ? { reason: auditReason.trim() } : {}),
      }),
    );
  const toggleLock = () =>
    entry &&
    act(() =>
      post(base + '/' + entry.id + '/lock', {
        revision: entry.revision,
        locked: !entry.locked,
        ...(auditReason.trim() ? { reason: auditReason.trim() } : {}),
      }),
    );
  const runDreamLlm = () =>
    act(async () => {
      const summary = await post<DreamSummary>(base + '/dream-llm', {});
      DS(summary);
    });
  const decideCandidate = (id: string, decision: 'approved' | 'rejected') =>
    act(() =>
      post(base + '/dream-candidates/' + encodeURIComponent(id) + '/decide', { decision }),
    );
  return (
    <section aria-label="项目经验">
      <p>
        记忆是项目内 <code>memory/</code> 目录下按类别组织的 Markdown 文件，模型用读写文件工具增改、用 project_memory 只读检索。新笔记默认进入 <code>memory/_inbox/</code>，人工批准后才移入分类目录并进入新会话索引（最多四条标题）；原始对话和私有任务状态不会随笔记载入。
        已批准笔记被直接修改会即时生效并进入下方审计队列，可一键回滚；人工锁定的笔记模型不能覆盖，只会产生异议待办。
      </p>
      {writable && (queue.corrections.length > 0 || queue.attention.length > 0) && (
        <div aria-label="待审计与待处理" style={{ border: '1px solid currentColor', padding: 8 }}>
          <h3>模型纠错审计（{queue.corrections.length}）</h3>
          {queue.corrections.map((c) => (
            <div key={c.id}>
              <button className="text-button" onClick={() => S(c.noteId)}>
                {c.topic}
              </button>
              <span> · 修订 {c.revision} · {c.reason}</span>
              <blockquote>新引文：{c.quote}</blockquote>
              <button
                disabled={busy}
                onClick={() =>
                  void act(() =>
                    post(base + '/' + c.noteId + '/audit', {
                      revision: c.noteRevision,
                      decision: 'confirm',
                    }),
                  )
                }
              >
                确认纠正
              </button>{' '}
              <button
                disabled={busy}
                onClick={() =>
                  void act(() =>
                    post(base + '/' + c.noteId + '/audit', {
                      revision: c.noteRevision,
                      decision: 'revert',
                      ...(auditReason.trim() ? { reason: auditReason.trim() } : {}),
                    }),
                  )
                }
              >
                回滚到纠错前
              </button>
            </div>
          ))}
          <h3>锁定经验的异议（{queue.attention.length}）</h3>
          {queue.attention.map((a) => (
            <div key={a.id}>
              <button className="text-button" onClick={() => S(a.noteId)}>
                查看笔记
              </button>
              <span> · {a.kind} · {a.detail}</span>
              <button
                disabled={busy}
                onClick={() => void act(() => post(base + '/attention/' + a.id + '/dismiss', {}))}
              >
                知道了
              </button>
            </div>
          ))}
        </div>
      )}
      <label>
        查找主题或正文
        <input
          value={query}
          onChange={(e) => {
            Q(e.target.value);
            O(0);
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      {items.map((n) => (
        <div key={n.id}>
          <button className="text-button" onClick={() => S(n.id)}>
            {n.topic}
          </button>{' '}
          · {labels[n.status] ?? n.status}
          {n.locked && <span> · 已锁定</span>}
          {n.missing && <span> · 文件已删除（可恢复）</span>}
          {n.auditStatus === 'pending' && <span> · 模型纠错待审计</span>}
          {n.auditStatus === 'confirmed' && n.correctedBy === 'agent' && <span> · 模型纠错已确认</span>}
        </div>
      ))}
      {!items.length && <p>没有匹配的经验。</p>}
      <button disabled={!offset} onClick={() => O(Math.max(0, offset - 25))}>
        上一页
      </button>
      <button disabled={items.length < 25} onClick={() => O(offset + 25)}>
        下一页
      </button>
      {entry && (
        <article>
          <h3>{entry.topic}</h3>
          {entry.path && (
            <small>
              文件：<code>memory/{entry.path.replace(/^memory\//, '')}</code>
              {entry.evidenceValid === false ? ' · 来源校验未通过' : ''}
            </small>
          )}
          <p>{entry.text}</p>
          <small>
            修订 {entry.revision}
            {entry.locked ? ' · 人工锁定' : ''}
            {entry.pendingLockedEdit ? ' · 有未采纳的文件修改' : ''}
            {entry.correctedBy === 'agent'
              ? entry.auditStatus === 'pending'
                ? ' · 模型即时纠错，待审计'
                : entry.auditStatus === 'confirmed'
                  ? ' · 模型纠错，已确认'
                  : ' · 模型纠错已回滚'
              : ''}
          </small>
          {entry.correctedBy === 'agent' && entry.correctionReason && (
            <p>纠错理由：{entry.correctionReason}</p>
          )}
          {entry.source ? (
            <>
              <strong>来源摘录</strong>
              <blockquote>{entry.source.quote}</blockquote>
              <small>
                {entry.source.kind} · {entry.source.ref}
              </small>
              <div>
                <button
                  onClick={() =>
                    void api<SourcePage>(
                      base +
                        '/' +
                        entry.id +
                        '/source' +
                        (source?.nextOffset != null ? '?offset=' + source.nextOffset : ''),
                    )
                      .then((page) => P({ id: entry.id, page }))
                      .catch((e) => F(e.message))
                  }
                >
                  {source?.nextOffset != null ? '下一页原文' : '查看原文和随后消息'}
                </button>
              </div>
            </>
          ) : (
            <p><small>该笔记没有结构化来源引文；可直接在 memory/ 对应 Markdown 中补充 source。</small></p>
          )}
          {source && (
            <aside>
              <p>
                {source.originalStillMatches ? '引文与已记录原文一致' : '原文已变更，需重新核对'}
              </p>
              <pre style={{ whiteSpace: 'pre-wrap' }}>{source.text}</pre>
              {source.subsequent.map((m) => (
                <p key={m.id}>
                  {m.role === 'user' ? '用户' : '助手'}：{m.excerpt}
                </p>
              ))}
            </aside>
          )}
          {entry.reason && <p>审阅记录：{entry.reason}</p>}
          {history.length > 0 && (
            <details>
              <summary>修订历史（{history.length}）</summary>
              <ul>
                {history.map((h, i) => (
                  <li key={i}>
                    <small>
                      r{h.revision} · {labels[h.status] ?? h.status} · {new Date(h.at).toLocaleString()}
                      {h.locked ? ' · 锁定' : ''}
                      {h.correctedBy === 'agent' ? ' · 模型纠错' : ''}
                    </small>
                    <p>{h.text}</p>
                    {h.reason && <small>{h.reason}</small>}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {(entry.links.length > 0 || entry.backlinks.length > 0) && (
            <p>
              关联笔记：
              {entry.links.map((id) => (
                <button className="text-button" key={id} onClick={() => S(id)}>
                  {id.slice(0, 10)}
                </button>
              ))}
              {entry.backlinks.map((n) => (
                <button className="text-button" key={'back' + n.id} onClick={() => S(n.id)}>
                  ← {n.topic}
                </button>
              ))}
            </p>
          )}
          {entry.parallels.length > 0 && (
            <p>
              同主题或相同观察：
              {entry.parallels.map((n) => (
                <button className="text-button" key={n.id} onClick={() => S(n.id)}>
                  {n.topic}
                </button>
              ))}
            </p>
          )}
          {writable && (
            <>
              {entry.auditStatus === 'pending' && entry.correctedBy === 'agent' && (
                <div>
                  <label>
                    审计/回滚说明
                    <input maxLength={400} value={auditReason} onChange={(e) => A(e.target.value)} />
                  </label>
                  <button disabled={busy} onClick={() => audit('confirm')}>
                    确认该纠正
                  </button>{' '}
                  <button disabled={busy} onClick={() => audit('revert')}>
                    回滚到纠错前版本
                  </button>
                </div>
              )}
              {entry.missing && (
                <div>
                  <p>该 Markdown 文件已从 memory/ 目录删除；仍保留人工批准基线，可恢复到原路径。</p>
                  <button disabled={busy} onClick={() => audit('revert')}>
                    从批准基线恢复文件
                  </button>
                </div>
              )}
              <div>
                <button disabled={busy} onClick={toggleLock}>
                  {entry.locked ? '解除人工锁定（允许模型纠正）' : '人工锁定（模型只能异议）'}
                </button>
              </div>
              <label>
                经验表述
                <textarea maxLength={800} value={replacement} onChange={(e) => U(e.target.value)} />
              </label>
              <label>
                审阅依据
                <input maxLength={400} value={reason} onChange={(e) => T(e.target.value)} />
              </label>
              {(['approved', 'disputed', 'retired'] as const).map((status) => (
                <button
                  key={status}
                  disabled={
                    busy ||
                    !reason.trim() ||
                    !replacement.trim() ||
                    (entry.status === status && replacement === entry.text)
                  }
                  onClick={() =>
                    void act(() =>
                      post(base + '/' + entry.id + '/review', {
                        revision: entry.revision,
                        status,
                        reason,
                        replacement,
                      }),
                    )
                  }
                >
                  {
                    { approved: '确认并加入索引候选', disputed: '标记争议', retired: '停用' }[
                      status
                    ]
                  }
                </button>
              ))}
            </>
          )}
        </article>
      )}
      {writable && (
        <button
          disabled={busy}
          onClick={() =>
            void act(async () =>
              D(await post<Review>(base + '/dream', { cursor: review?.nextCursor ?? 0 })),
            )
          }
        >
          {review?.nextCursor ? '继续本地复盘' : '本地复盘'}
        </button>
      )}
      {review && (
        <p role="status">
          本批检查 {review.examined} 条记录，提取或重见 {review.candidateObservations} 条候选，标记{' '}
          {review.disputed} 条争议，{review.attention ?? 0} 条锁定待人工处理，{review.unavailable} 条暂不可核对。
        </p>
      )}
      {writable && (
        <div aria-label="模型离线纠错整合" style={{ border: '1px solid currentColor', padding: 8, marginTop: 12 }}>
          <h3>离线纠错整合（模型只提候选，人工确认才写入）</h3>
          <p>
            读取笔记引用的已认证来源原文，让模型提出纠错候选；每条候选的引文必须逐字命中来源，采纳时会再次校验修订号与来源哈希。
          </p>
          <button disabled={busy} onClick={runDreamLlm}>
            模型离线整合纠错
          </button>
          {dreamSummary && (
            <p role="status">
              核验 {dreamSummary.verified}/{dreamSummary.examined} 条，模型调用 {dreamSummary.called} 次，新增候选{' '}
              {dreamSummary.candidates} 条，去重 {dreamSummary.duplicated} 条，无效 {dreamSummary.invalid} 条
              {dreamSummary.model ? `（${dreamSummary.model}）` : ''}。
              {dreamSummary.errors.length > 0 && ` 错误：${dreamSummary.errors.map((e) => e.message).join('；')}`}
            </p>
          )}
          {cands.filter((c) => c.status === 'pending').length > 0 && (
            <ul>
              {cands
                .filter((c) => c.status === 'pending')
                .map((c) => (
                  <li key={c.id} style={{ marginBottom: 10 }}>
                    <div>
                      <strong>{c.proposedTitle ?? c.noteTitle}</strong>
                      <small>
                        {' '}
                        · 基于修订 {c.noteRevision}
                        {c.confidence != null ? ` · 置信度 ${c.confidence.toFixed(2)}` : ''}
                        {c.model ? ` · ${c.model}` : ''}
                      </small>
                    </div>
                    <blockquote>来源逐字引文：{c.evidenceQuote}</blockquote>
                    <p>建议正文：</p>
                    <pre style={{ whiteSpace: 'pre-wrap' }}>{c.proposedText}</pre>
                    <small>理由：{c.reason}</small>
                    <div>
                      <button disabled={busy} onClick={() => void decideCandidate(c.id, 'approved')}>
                        采纳并写入
                      </button>{' '}
                      <button disabled={busy} onClick={() => void decideCandidate(c.id, 'rejected')}>
                        拒绝
                      </button>
                    </div>
                  </li>
                ))}
            </ul>
          )}
          {cands.some((c) => c.status !== 'pending') && (
            <details>
              <summary>已处理候选</summary>
              <ul>
                {cands
                  .filter((c) => c.status !== 'pending')
                  .map((c) => (
                    <li key={c.id}>
                      {c.noteTitle} · {c.status === 'approved' ? '已采纳' : '已拒绝'}
                      {c.resultingRevision ? ` · 新修订 ${c.resultingRevision}` : ''}
                    </li>
                  ))}
              </ul>
            </details>
          )}
        </div>
      )}
      <ArchiveMaintenance defaultProjectId={projectId} writable={writable} />
    </section>
  );
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function ArchiveMaintenance({
  defaultProjectId,
  writable,
}: {
  defaultProjectId: string;
  writable: boolean;
}) {
  const root = '/local/maintenance/archive';
  const [fts, setFts] = useState<FtsStatus>();
  const [job, setJob] = useState<RebuildJob>();
  const [q, setQ] = useState('');
  const [scopeProject, setScopeProject] = useState(defaultProjectId);
  const [res, setRes] = useState<ArchiveSearchResult>();
  const [searchErr, setSearchErr] = useState('');
  const [cfg, setCfg] = useState<RetentionConfig>();
  const [plan, setPlan] = useState<RetentionPlan>();
  const [reports, setReports] = useState<GcReport[]>([]);
  const [confirmApply, setConfirmApply] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const refreshFts = () => void api<FtsStatus>(root + '/fts').then(setFts).catch(() => {});
  const refreshReports = () =>
    void api<GcReport[]>(root + '/retention/reports').then(setReports).catch(() => {});
  useEffect(() => {
    refreshFts();
    void api<RetentionConfig>(root + '/retention')
      .then(setCfg)
      .catch(() => {});
    refreshReports();
    void api<RebuildJob>(root + '/fts/rebuild-status').then(setJob).catch(() => {});
  }, []);
  useEffect(() => {
    if (!job?.running) return;
    const timer = setInterval(() => {
      void api<RebuildJob>(root + '/fts/rebuild-status').then((j) => {
        setJob(j);
        if (!j.running) refreshFts();
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [job?.running]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg('');
    try {
      await fn();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doSearch = () =>
    run(async () => {
      setSearchErr('');
      const params = new URLSearchParams({ query: q, limit: '20' });
      if (scopeProject.trim()) params.set('projectId', scopeProject.trim());
      try {
        setRes(await api<ArchiveSearchResult>(root + '/search?' + params.toString()));
      } catch (e) {
        setSearchErr(e instanceof Error ? e.message : String(e));
      }
    });

  const saveCfg = () =>
    cfg &&
    run(async () => {
      const next = await api<RetentionConfig>(root + '/retention', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: cfg.enabled,
          payloadDays: cfg.payloadDays,
          sessionDays: cfg.sessionDays,
          minAgeDays: cfg.minAgeDays,
          purgeSessions: cfg.purgeSessions,
          batchLimit: cfg.batchLimit,
        }),
      });
      setCfg(next);
      setPlan(undefined);
      setConfirmApply(false);
      setMsg(next.enabled ? '保留策略已保存，空闲时将自动清扫。' : '保留策略已保存，自动清扫已关闭。');
    });

  const preview = () =>
    run(async () => {
      setConfirmApply(false);
      setPlan(await post<RetentionPlan>(root + '/retention/preview', {}));
    });

  const apply = () =>
    run(async () => {
      const report = await post<GcReport>(root + '/retention/apply', { confirm: true });
      setMsg(
        `已删除 ${report.deletedPayloads} 个过期 payload（释放 ${formatBytes(report.freedPayloadBytes)}）` +
          (report.deletedSessions ? `、${report.deletedSessions} 个旧会话` : '') +
          `，剩余候选 ${report.remainingPayloadCandidates}。`,
      );
      setConfirmApply(false);
      setPlan(undefined);
      refreshReports();
      refreshFts();
    });

  return (
    <details style={{ marginTop: 16 }}>
      <summary>归档全文索引与自动清理维护（FTS5 / 保留期 / GC）</summary>
      <p>
        归档原文是本地库中最大的部分。FTS5 trigram 索引是纯派生数据，可随时重建；删除/清理遵循“先预览、显式确认、最小保护窗”，默认不自动删除，且永不触碰记忆笔记。
      </p>

      <h4>全文索引</h4>
      {fts ? (
        <p>
          {fts.supported ? 'FTS5 可用' : 'FTS5 不可用，将使用有界扫描'} · 已索引 {fts.indexed}/{fts.payloads} 条 payload
          {fts.missing > 0 ? ` · ${fts.missing} 条待重建` : ''} · 约 {formatBytes(fts.payloadBytes)}
        </p>
      ) : (
        <p>索引状态加载中…</p>
      )}
      <button
        disabled={busy || job?.running}
        onClick={() =>
          void run(async () => {
            const { started, job: current } = await post<{ started: boolean; job: RebuildJob }>(
              root + '/fts/rebuild',
            );
            setJob(current);
            if (!current.running) refreshFts();
            setMsg(started ? '已开始后台重建索引。' : '索引已在后台重建。');
          })
        }
      >
        {job?.running ? `重建中 ${job.indexed}/${job.total}` : '重建 FTS 索引'}
      </button>
      {job?.error && <p role="alert">{job.error}</p>}

      <h4>跨归档搜索</h4>
      <label>
        关键词（≥3 字符走 FTS，1–2 字走有界扫描）
        <input value={q} onChange={(e) => setQ(e.target.value)} />
      </label>{' '}
      <label>
        限定项目（可清空为全所有者范围）
        <input value={scopeProject} onChange={(e) => setScopeProject(e.target.value)} />
      </label>
      <button disabled={busy || !q.trim()} onClick={doSearch}>
        搜索归档
      </button>
      {searchErr && <p role="alert">{searchErr}</p>}
      {res && (
        <>
          <small>
            引擎：{res.engine}
            {res.indexLag ? ` · 索引滞后 ${res.indexLag} 条，建议重建` : ''}
          </small>
          <ul>
            {res.matches.map((m) => (
              <li key={m.ref + m.at}>
                <code>{m.ref}</code> · {m.name} · {new Date(m.at).toLocaleString()}
                <pre style={{ whiteSpace: 'pre-wrap' }}>{m.snippet}</pre>
              </li>
            ))}
          </ul>
          {res.matches.length === 0 && <p>没有命中。</p>}
        </>
      )}

      {writable && cfg && (
        <>
          <h4>保留策略</h4>
          <label>
            <input
              type="checkbox"
              checked={cfg.enabled}
              onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })}
            />{' '}
            允许空闲时自动清扫（默认关闭；手动预览/执行不受此开关影响）
          </label>
          <div>
            <label>
              payload 保留天数
              <input
                type="number"
                min={1}
                max={3650}
                value={cfg.payloadDays}
                onChange={(e) => setCfg({ ...cfg, payloadDays: Number(e.target.value) })}
              />
            </label>{' '}
            <label>
              会话保留天数
              <input
                type="number"
                min={1}
                max={3650}
                value={cfg.sessionDays}
                onChange={(e) => setCfg({ ...cfg, sessionDays: Number(e.target.value) })}
              />
            </label>{' '}
            <label>
              最小保护窗（天）
              <input
                type="number"
                min={0}
                max={3650}
                value={cfg.minAgeDays}
                onChange={(e) => setCfg({ ...cfg, minAgeDays: Number(e.target.value) })}
              />
            </label>
          </div>
          <label>
            <input
              type="checkbox"
              checked={cfg.purgeSessions}
              onChange={(e) => setCfg({ ...cfg, purgeSessions: e.target.checked })}
            />{' '}
            同时删除超期旧会话及其归档（默认关闭；置顶/运行中会话始终保护）
          </label>
          <div>
            <button disabled={busy} onClick={saveCfg}>
              保存策略
            </button>{' '}
            <button disabled={busy} onClick={preview}>
              预览将清理的内容（不删除）
            </button>
          </div>
          {plan && (
            <div>
              <p>
                截止时间 payload {new Date(plan.cutoff.payload).toLocaleString()}；候选 payload{' '}
                {plan.payload.candidates} 个 / {formatBytes(plan.payload.bytes)}
                {plan.sessions.candidates > 0 &&
                  `；旧会话 ${plan.sessions.candidates} 个，关联 payload ${plan.sessions.toolPayloads} 个 / ${formatBytes(plan.sessions.payloadBytes)}`}
                。
              </p>
              <label>
                <input type="checkbox" checked={confirmApply} onChange={(e) => setConfirmApply(e.target.checked)} />
                我已核对预览，确认执行不可恢复的清理
              </label>{' '}
              <button disabled={busy || !confirmApply} onClick={apply}>
                执行清理
              </button>
            </div>
          )}
        </>
      )}
      {msg && <p role="status">{msg}</p>}
      {reports.length > 0 && (
        <details>
          <summary>清理报告（{reports.length}）</summary>
          <ul>
            {reports.map((r) => (
              <li key={r.id}>
                {new Date(r.at).toLocaleString()}：payload -{r.deletedPayloads}（{formatBytes(r.freedPayloadBytes)}）
                {r.deletedSessions ? `，会话 -${r.deletedSessions}` : ''}，批次 {r.batches}，剩余候选{' '}
                {r.remainingPayloadCandidates}
              </li>
            ))}
          </ul>
        </details>
      )}
    </details>
  );
}
