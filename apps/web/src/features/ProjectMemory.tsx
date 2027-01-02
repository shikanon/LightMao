import { MemoryImpactPanel } from './MemoryImpactPanel';
import { ProjectMemoryTrialsPanel } from './ProjectMemoryTrialsPanel';
import { MemoryLearningSettings } from './MemoryLearningSettings';
import { useEffect, useId, useRef, useState } from 'react';
import { NotebookPen, Plus } from 'lucide-react';
import { api, post } from '../api';
import { useWorkspace } from '../context';
import { projectRuleDraft, validRuleTopic } from './project-form';
import { ProjectMemoryPolicy, memoryLabel } from './ProjectMemoryPolicy';
import { ProjectMemoryTopics } from './ProjectMemoryTopics';
import type {
  Experience, CorrectionAudit, MemoryAttention, MemoryReviewView,
} from '../../../agent/project-memory-files';
import type { MemoryReviewObservation } from '../../../agent/project-memory-review';
import type { DreamCandidate } from '../../../agent/project-dream-candidates';
const labels: Record<string, string> = {
  approved: '已确认',
  candidate: '待审阅',
  disputed: '有争议',
  retired: '已停用',
  superseded: '已被替换',
};
type Entry = MemoryReviewView;
function draftDifferences(entry: Entry) {
  const { workingDraft } = entry;
  const effective = entry.effective ?? entry.suspendedBaseline;
  if (!effective || !workingDraft) return [];
  const fields = [
    ['title', '标题'], ['category', '分类'], ['text', '正文'], ['tags', '标签'],
    ['links', '链接'], ['counterTo', '异议关联'], ['source', '来源'], ['reason', '说明'],
  ] as const;
  return fields.filter(([key]) => JSON.stringify(workingDraft[key]) !==
    JSON.stringify(effective[key])).map(([, label]) => label);
}
type Review = {
  examined: number;
  candidateObservations: number;
  disputed: number;
  attention?: number;
  reviewObservations?: number;
  crossNoteProposals?: number;
  unavailable: number;
  nextCursor: number | null;
};
type SourcePage = {
  text: string;
  nextOffset: number | null;
  subsequent: { id: string; role: string; excerpt: string }[];
  originalStillMatches: boolean;
  reviewObservations?: MemoryReviewObservation[];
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
type DreamSummary = {
  examined: number;
  verified: number;
  called: number;
  reviews?: number;
  rejected?: number;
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
  mode?: 'apply' | 'archived' | 'delete';
  at: string;
  deletedPayloads: number;
  freedPayloadBytes: number;
  deletedSessions: number;
  deletedToolDetails: number;
  deletedSessionPayloads: number;
  remainingPayloadCandidates: number;
  batches: number;
};
type MemoryProps = { projectId: string; writable: boolean; onClose: () => void };

function ProjectRuleComposer({ projectId, writable, onClose, empty }: MemoryProps & { empty: boolean }) {
  const w = useWorkspace();
  const errorId = useId();
  const [editing, setEditing] = useState(false);
  const [topic, setTopic] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draft = projectRuleDraft(topic, content);
  const invalidTopic = !!topic.trim() && !validRuleTopic(topic.trim());
  if (!editing || !writable) {
    if (!empty && !writable) return null;
    return (
      <div className={empty ? 'memory-start' : 'memory-add'}>
        {empty && <>
          <NotebookPen size={24} strokeWidth={1.5} aria-hidden="true" />
          <strong>还没有项目经验</strong>
        </>}
        {writable && (
          <button type="button" className={`button small-button ${empty ? 'primary' : 'secondary'}`} onClick={() => setEditing(true)}>
            <Plus size={15} aria-hidden="true" />添加约定
          </button>
        )}
      </div>
    );
  }
  return (
    <form
      className="memory-draft"
      aria-label="添加约定"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!draft || busy) return;
        setBusy(true);
        setError('');
        if (await w.newSession(projectId, undefined, undefined, draft)) {
          onClose();
          return;
        }
        setError('未能创建新会话，请重试。');
        setBusy(false);
      }}
    >
      <label>
        主题
        <input
          autoFocus required maxLength={60} placeholder="导出格式" value={topic} disabled={busy}
          aria-invalid={invalidTopic} aria-describedby={invalidTopic ? errorId : undefined}
          onChange={event => setTopic(event.target.value)}
        />
      </label>
      {invalidTopic && <p role="alert" id={errorId}>主题需要文字或数字，不能包含冒号或等号。</p>}
      <label>
        内容
        <input
          required maxLength={480} placeholder="优先使用 JSON" value={content} disabled={busy}
          onChange={event => setContent(event.target.value.replace(/[\u2028\u2029]/gu, ' '))}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="memory-add">
        <button type="button" className="button secondary small-button" disabled={busy}
          onClick={() => { setEditing(false); setTopic(''); setContent(''); setError(''); }}>
          取消
        </button>
        <button className="button primary small-button" disabled={!draft || busy}>
          {busy ? '正在创建…' : '填入新会话草稿'}
        </button>
      </div>
    </form>
  );
}

export function ProjectMemory({ projectId, writable, onClose }: MemoryProps) {
  const base = `/local/projects/${encodeURIComponent(projectId)}/memory`;
  const [query, Q] = useState(''),
    [scope, setScope] = useState<'effective' | 'provisional' | 'review' | 'all'>('all'),
    [offset, O] = useState(0),
    [rev, R] = useState(0),
    [items, L] = useState<Experience[]>([]),
    [hasNotes, setHasNotes] = useState<boolean>(),
    [loading, setLoading] = useState(true),
    [listError, setListError] = useState(''),
    [open, S] = useState(''),
    [entry, E] = useState<Entry>(),
    [reason, T] = useState(''),
    [auditReason, A] = useState(''),
    [pinText, setPinText] = useState(''),
    [rankingReason, setRankingReason] = useState(''),
    [busy, B] = useState(false),
    [error, F] = useState(''),
    [review, D] = useState<Review>(),
    [replacement, U] = useState(''),
    [replaceIds, setReplaceIds] = useState<string[]>([]),
    [independent, setIndependent] = useState(false),
    [queue, Qq] = useState<Queue>({ corrections: [], attention: [] }),
    [history, H] = useState<HistoryItem[]>([]),
    [loaded, P] = useState<{ id: string; version: 'display' | 'working'; page: SourcePage }>(),
    [cands, C] = useState<DreamCandidate[]>([]),
    [dreamSummary, DS] = useState<DreamSummary>();
  const source = loaded && loaded.id === entry?.id ? loaded.page : undefined;
  const sourceRequest = useRef<AbortController | null>(null);
  const [sourceError, setSourceError] = useState('');
  const changes = entry ? draftDifferences(entry) : [];
  const filtered = !!query || !!offset || scope !== 'all';
  const showSource = (version: 'display' | 'working') => {
    if (!entry) return;
    // A file edit can introduce an entirely different citation. A failure
    // applies only to versions that use the citation the user just checked.
    const unavailable = () => {
      const checked = version === 'working' ? entry.workingDraft?.source : entry.source;
      if (!checked) return;
      const matches = (source: Entry['source']) => JSON.stringify(source) === JSON.stringify(checked);
      const display = matches(entry.source);
      const draft = matches(entry.workingDraft?.source);
      E(current => {
        if (current?.id !== entry.id || current.revision !== entry.revision) return current;
        return {
          ...current,
          ...(draft && current.workingDraft && {
            workingDraft: { ...current.workingDraft, evidenceValid: false },
          }),
          ...(display && {
            evidenceValid: false,
            effective: null,
            suspendedBaseline: current.effective ?? current.suspendedBaseline,
            provisionalState: current.provisionalState === 'active' ? 'unavailable' as const : current.provisionalState,
          }),
        };
      });
      if (display) L(items => items.map(item => item.id === entry.id && matches(item.source)
        ? { ...item, evidenceValid: false, provisionalState: item.provisionalState === 'active' ? 'unavailable' : item.provisionalState }
        : item));
    };
    const next = loaded?.id === entry.id && loaded.version === version ? loaded.page.nextOffset : null;
    sourceRequest.current?.abort();
    const controller = new AbortController();
    sourceRequest.current = controller;
    setSourceError('');
    P(undefined);
    void api<SourcePage>(base + '/' + entry.id + '/source?' +
      new URLSearchParams({ version, ...(next == null ? {} : { offset: String(next) }) }), { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return;
        if (page.originalStillMatches === false) unavailable();
        P({ id: entry.id, version, page });
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (e.status === 409 && (!e.code || e.code === 'MEMORY_SOURCE_UNAVAILABLE' || e.code === 'MEMORY_NO_SOURCE'))
          unavailable();
        setSourceError(e.message);
      });
  };
  useEffect(() => {
    const c = new AbortController();
    F('');
    setLoading(true);
    setListError('');
    L([]);
    void api<Experience[]>(base + '?query=' + encodeURIComponent(query) + '&offset=' + offset + '&scope=' + scope, {
      signal: c.signal,
    })
      .then((v) => {
        if (c.signal.aborted) return;
        L(v);
        if (!filtered) setHasNotes(!!v.length);
        setLoading(false);
      })
      .catch((e) => {
        if (c.signal.aborted) return;
        setListError(e.message);
        setLoading(false);
      });
    return () => c.abort();
  }, [base, query, offset, rev, scope, filtered]);
  useEffect(() => {
    const c = new AbortController();
    E(undefined);
    setSourceError('');
    A('');
    setReplaceIds([]);
    setIndependent(false);
    P(undefined);
    T('');
    setRankingReason('');
    if (open)
      void api<Entry>(base + '/' + open, { signal: c.signal })
        .then((v) => {
          if (!c.signal.aborted) {
            E(v);
            setPinText(v.pinnedRule ?? (v.effective && v.effective.text.length <= 240 ? v.effective.text : ''));
            U(v.workingDraft?.text ?? v.text);
          }
        })
        .catch((e) => {
          if (!c.signal.aborted) F(e.message);
        });
    return () => {
      c.abort();
      sourceRequest.current?.abort();
    };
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
    const refresh = () => void api<DreamCandidate[]>(base + '/dream-candidates', { signal: c.signal })
      .then((v) => !c.signal.aborted && C(v))
      .catch(() => {});
    refresh();
    window.addEventListener('lightmao:idle-review-done', refresh);
    return () => {
      c.abort();
      window.removeEventListener('lightmao:idle-review-done', refresh);
    };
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
  const decideCandidate = (id: string, decision: 'approved' | 'rejected' | 'reopen' | 'stage-merge') =>
    act(() =>
      post(base + '/dream-candidates/' + encodeURIComponent(id) + '/decide', { decision }),
    );
  return (
    <section aria-label="项目经验">
      <p className="form-hint">Agent 只在当前项目中自动调用这些经验。它整理的记忆会保存在项目目录下的 <code>.lightmao/MEMORY.md</code>。</p>
      {hasNotes !== undefined && (
        <ProjectRuleComposer projectId={projectId} writable={writable} onClose={onClose} empty={!hasNotes && !listError} />
      )}
      {writable && (queue.corrections.length > 0 || queue.attention.length > 0) && (
        <div aria-label="待审计与待处理" style={{ border: '1px solid currentColor', padding: 8 }}>
          <h3>修改审计（{queue.corrections.length}）</h3>
          {queue.corrections.map((c) => (
            <div key={c.id}>
              <button className="text-button" onClick={() => S(c.noteId)}>
                {c.topic}
              </button>
              <span> · 修订 {c.revision} · {c.reason}</span>
              <blockquote>新引文：{c.quote}</blockquote>
            </div>
          ))}
          <h3>待处理（{queue.attention.length}）</h3>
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
      {(hasNotes || filtered) && <div className="memory-filters">
        <label>
          搜索经验
          <input
            placeholder="主题或正文"
            value={query}
            onChange={(e) => {
              Q(e.target.value);
              O(0);
            }}
          />
        </label>
        <label>
          检索范围
          <select value={scope} onChange={(e) => {
            setScope(e.target.value as typeof scope);
            O(0);
          }}>
            <option value="all">全部笔记</option>
            <option value="effective">已确认规则</option>
            <option value="provisional">已启用的参考经验</option>
            <option value="review">待审和待复核</option>
          </select>
        </label>
      </div>}
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status">正在加载经验…</p>}
      {listError && <p role="alert">{listError} <button className="text-button" onClick={() => R(v => v + 1)}>重试</button></p>}
      {items.map((n) => (
        <div key={n.id}>
          <button className="text-button" onClick={() => S(n.id)}>
            {n.topic}
          </button>{' '}
          · {labels[n.status] ?? n.status}
          {n.provisionalState === 'active' && n.status === 'candidate' && <span> · 已作为参考经验生效</span>}
          {(n.provisionalState === 'paused' || n.provisionalState === 'contradicted') && <span> · 已暂停召回</span>}
          {n.locked && <span> · 已锁定</span>}
          {n.missing && <span> · 文件已删除（可恢复）</span>}
          {n.unreadable && <span> · 工作稿无法读取</span>}
          {n.evidenceValid === false && <span> · 来源需重新核对，已暂停召回</span>}
          {n.auditStatus === 'pending' && <span> · 工作稿待确认</span>}
          {n.auditStatus === 'confirmed' && n.correctedBy === 'agent' && <span> · 模型纠错已确认</span>}
        </div>
      ))}
      {!loading && !listError && !items.length && filtered && (
        <p role="status">
          没有匹配的经验。{' '}
          <button className="text-button" onClick={() => { Q(''); O(0); setScope('all'); }}>清除筛选</button>
        </p>
      )}
      {(offset > 0 || items.length >= 25) && (
        <div>
          <button disabled={!offset} onClick={() => O(Math.max(0, offset - 25))}>上一页</button>
          <button disabled={items.length < 25} onClick={() => O(offset + 25)}>下一页</button>
        </div>
      )}
      {entry && (
        <article>
          <h3>{entry.topic}</h3>
          {entry.memoryKind && <p>{memoryLabel(entry)}</p>}
          {entry.appliesWhen && <p>适用范围　{entry.appliesWhen}</p>}
          {entry.withdrawWhen && <p>失效条件　{entry.withdrawWhen}</p>}
          {entry.incompleteConditions && <p>条件过长或不一致，请核对原文。</p>}
          {entry.path && (
            <small>
              {entry.hostDraft ? '本机收件箱 · ' : entry.hostStored ? '本机记忆 · ' : '项目文件 · '}
              <code>{entry.hostStored ? entry.path.split('/').at(-1) : 'memory/' + entry.path}</code>
              {entry.evidenceValid === false ? ' · 来源校验未通过' : ''}
            </small>
          )}
          <p><small>
            {entry.effective ? `已生效版本 · 修订 ${entry.effective.revision}`
              : entry.suspendedBaseline ? `已暂停召回的批准版本 · 修订 ${entry.suspendedBaseline.revision}`
              : entry.status === 'candidate' && entry.provisionalState === 'active' ? '暂定经验 · 已开放召回'
              : entry.workingDraft ? '已保存工作稿'
                : entry.unreadable ? '工作稿无法读取 · 最近保存的版本' : '文件缺失 · 最近保存的版本'}
          </small></p>
          <p>{entry.text}</p>
          <p><small>{entry.category}{entry.tags.length > 0 ? ` · 标签 ${entry.tags.join('、')}` : ''}</small></p>
          {changes.length > 0 && entry.workingDraft && (
            <details open>
              <summary>磁盘工作稿 · 修订 {entry.workingDraft.revision} · 变更 {changes.join('、')}</summary>
              <p>{entry.workingDraft.title} · {entry.workingDraft.category}</p>
              <p>{entry.workingDraft.text}</p>
              {entry.workingDraft.evidenceValid === false && <p>工作稿的引文无法核对，请先修订来源。</p>}
              {entry.workingDraft.tags.length > 0 && <p>标签 {entry.workingDraft.tags.join('、')}</p>}
              {entry.workingDraft.links.length > 0 && <p>链接 {entry.workingDraft.links.join('、')}</p>}
              {entry.workingDraft.counterTo && <p>异议关联 {entry.workingDraft.counterTo}</p>}
              {entry.workingDraft.reason && <p>说明 {entry.workingDraft.reason}</p>}
              {entry.workingDraft.source && (
                <>
                  <blockquote>{entry.workingDraft.source.quote}</blockquote>
                  <button onClick={() => showSource('working')}>
                    {loaded?.version === 'working' && source?.nextOffset != null ? '下一页工作稿来源' : '查看工作稿来源'}
                  </button>
                </>
              )}
            </details>
          )}
          <small>
            修订 {entry.revision}
            {entry.locked ? ' · 人工锁定' : ''}
            {entry.pendingLockedEdit ? ' · 有未采纳的文件修改' : ''}
            {entry.correctedBy === 'unknown' ? ' · 文件修改来源未确认' : ''}
            {entry.correctedBy === 'agent'
              ? entry.auditStatus === 'pending'
                ? ' · 模型修改待确认'
                : entry.auditStatus === 'confirmed'
                  ? ' · 模型纠错，已确认'
                  : ' · 模型纠错已回滚'
              : ''}
          </small>
          {entry.correctionReason && (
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
                <button onClick={() => showSource('display')}>
                  {loaded?.version === 'display' && source?.nextOffset != null ? '下一页原文' : '查看原文和随后消息'}
                </button>
              </div>
            </>
          ) : (
            <p><small>该笔记没有结构化来源引文。{!entry.hostStored && '可在 memory/ 对应 Markdown 中补充 source。'}</small></p>
          )}
          {sourceError && <p role="alert">{sourceError}</p>}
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
          {writable && (entry.effective || entry.provisionalState === 'active') && <details>
            <summary>{entry.rankingFeedback ? '已降权 · 查看或恢复' : '反馈不适用的记忆'}</summary>
            {entry.rankingFeedback && <p>{entry.rankingFeedback.reason}</p>}
            <label>补充说明（可选）
              <input value={rankingReason} maxLength={400} onChange={e => setRankingReason(e.target.value)} />
            </label>
            <button disabled={busy} onClick={() =>
              act(() => post(base + '/' + entry.id + '/feedback', { revision: entry.revision,
                action: entry.rankingFeedback ? 'restore' : 'demote', reason: rankingReason.trim() }))}>
              {entry.rankingFeedback ? '恢复该版本的默认排序' : '降低该版本的召回权重'}
            </button>
          </details>}
          {writable && entry.effective && entry.status === 'approved' && (
            <div>
              <label>常驻规则摘录
                <textarea value={pinText} maxLength={240} onChange={e => setPinText(e.target.value)}
                  placeholder="选择生效正文中的一句规则，每次运行带入上下文" />
              </label>
              <button disabled={busy || !pinText.trim() || pinText.trim() === entry.pinnedRule}
                onClick={() => act(() => post(base + '/' + entry.id + '/pin', { revision: entry.revision, text: pinText.trim() }))}>
                {entry.pinnedRule ? '更新常驻规则' : '置顶规则'}
              </button>
              {entry.pinnedRule && <button disabled={busy} onClick={() =>
                act(() => post(base + '/' + entry.id + '/pin', { revision: entry.revision, text: null }))}>
                取消置顶
              </button>}
            </div>
          )}
          {entry.provisionalState && !entry.supersededBy && (
            <div><small>{entry.provisionalState === 'active'
              ? entry.approvalOrigin === 'user-declaration' ? '用户声明已生效' : '已作为低权参考生效，可选确认'
              : entry.provisionalState === 'contradicted' ? '后续用户反证已暂停该经验'
              : entry.provisionalState === 'paused' ? '已暂停召回' : '来源或草稿已变化，已暂停召回'}</small>{' '}
              {writable && !entry.supersedesIds?.length &&
                <button disabled={busy || entry.locked} onClick={() => act(() => post(base + '/' + entry.id + '/availability',
                  { revision: entry.revision, active: entry.provisionalState !== 'active' }))}>
                  {entry.provisionalState === 'active' ? '暂停召回' : entry.provisionalState === 'unavailable' ? '核对来源并恢复' : '恢复召回'}</button>}
            </div>
          )}
          {entry.approvalOrigin === 'verified-trial' && <p><small>独立会话核对过文件原文，文件变更后需复查</small></p>}
          {entry.supersededBy && <p>已由 <button onClick={() => S(entry.supersededBy!)}>后续规则</button> 替换</p>}
          {entry.supersedesIds?.length ? <p>已替换的规则 {entry.supersedesIds.map(id =>
            <button key={id} onClick={() => S(id)}>{id.slice(0, 10)}</button>)}{' '}
            {writable && entry.status === 'approved' && entry.replacementRevision === entry.revision &&
              <button disabled={busy || entry.locked} onClick={() => act(() => post(base + '/' + entry.id + '/undo-replacement',
                { revision: entry.revision }))}>撤销这次替换</button>}</p> : null}
          {Boolean(entry.trackedCode?.length) && <details>
            <summary>源码指纹基线（{entry.trackedCode!.length}）</summary>
            <ul>{entry.trackedCode!.map(file => <li key={file.path}><code>{file.path}</code> · {
              file.state === 'read' ? file.sha256.slice(0, 12) : file.state === 'missing' ? '文件缺失' : '超出预算或无法读取'
            }</li>)}</ul>
          </details>}
          {entry.usage && (entry.usage.recallCount > 0 || !!entry.usage.deliveryCount || !!entry.usage.citationCount) && <small>
            按运行计数，工具命中 {entry.usage.recallCount} 次，进入模型请求 {entry.usage.deliveryCount == null ? '未记录' : entry.usage.deliveryCount + ' 次'}，
            完整回读 {entry.usage.readCount} 次，答案引用 {entry.usage.citationCount ?? 0} 次。
          </small>}
          <MemoryImpactPanel key={base + "/" + entry.id} base={base} lesson={entry.id} writable={writable} />
          {entry.reason && <p>审阅记录：{entry.reason}</p>}
          <MemoryReviewEvidence
            key={entry.id + ':' + entry.revision}
            endpoint={base + '/' + encodeURIComponent(entry.id) + '/code'}
            observations={source?.reviewObservations ?? entry.reviewObservations ?? []}
          />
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
          {writable && !entry.supersededBy && (
            <>
              {entry.auditStatus === 'pending' && entry.workingDraft && (
                <div>
                  <label>
                    审计/回滚说明
                    <input maxLength={400} value={auditReason} onChange={(e) => A(e.target.value)} />
                  </label>
                  <button disabled={busy || entry.workingDraft.evidenceValid === false} onClick={() => audit('confirm')}>
                    确认并启用工作稿
                  </button>{' '}
                  <button disabled={busy || !entry.restorable} onClick={() => audit('revert')}>
                    回滚到纠错前版本
                  </button>
                </div>
              )}
              {entry.missing && entry.restorable && (
                <div>
                  <p>该 Markdown 文件已删除。仍保留人工批准基线，可恢复到原路径。</p>
                  <button disabled={busy} onClick={() => audit('revert')}>
                    从批准基线恢复文件
                  </button>
                </div>
              )}
              <div>
                <button disabled={busy || !entry.workingDraft} onClick={toggleLock}>
                  {entry.locked ? '解除人工锁定（允许修改工作稿）' : '人工锁定（模型只能异议）'}
                </button>
              </div>
              <label>
                经验表述
                <textarea maxLength={20000} value={replacement} onChange={(e) => U(e.target.value)} />
              </label>
              <label>
                审阅依据（可选）
                <input maxLength={400} value={reason} onChange={(e) => T(e.target.value)} />
              </label>
              {entry.status === 'candidate' && (entry.needsReplacementChoice || !!entry.replacementOptions?.length) && (
                <details open={entry.needsReplacementChoice}>
                  <summary>选择批准后要替换的旧规则</summary>
                  {entry.needsReplacementChoice && !entry.replacementOptions?.some(n => n.suggested) && <p>建议替换的旧规则已失效，请重新核对当前规则。</p>}
                  {(entry.replacementOptions ?? []).map(n => <label key={n.id}>
                    <input type="checkbox" checked={replaceIds.includes(n.id)} disabled={n.locked || n.pending}
                      onChange={e => {
                        setIndependent(false);
                        setReplaceIds(ids => e.target.checked ? [...ids, n.id] : ids.filter(id => id !== n.id));
                      }}/>
                    {n.title} · 修订 {n.revision}{n.suggested ? ' · 可能相关' : ''}{n.locked ? ' · 已锁定' : ''}
                    {n.pending ? ' · 请先处理待确认工作稿' : ''}
                    <small>{n.text}</small>
                  </label>)}
                  <label><input type="checkbox" checked={independent} onChange={e => {
                    setIndependent(e.target.checked); setReplaceIds([]);
                  }}/>作为范围不同的独立规则保留</label>
                </details>
              )}
              {(['approved', 'disputed', 'retired'] as const).map((status) => (
                <button
                  key={status}
                  disabled={
                    busy ||
                    !entry.workingDraft ||
                    (status === 'approved' && entry.workingDraft.evidenceValid === false) ||
                    (status === 'approved' && entry.needsReplacementChoice &&
                      !replaceIds.length && !independent) ||
                    !replacement.trim() ||
                    (entry.status === status && entry.auditStatus !== 'pending' && replacement === entry.workingDraft.text)
                  }
                  onClick={() =>
                    void act(() =>
                      post(base + '/' + entry.id + '/review', {
                        revision: entry.revision,
                        status,
                        reason: reason.trim() || undefined,
                        replacement,
                        ...(entry.status === 'candidate' && status === 'approved' && (replaceIds.length || independent)
                          ? { supersedes: (entry.replacementOptions ?? []).filter(n => replaceIds.includes(n.id))
                            .map(n => ({ id: n.id, revision: n.revision })) } : {}),
                      }),
                    )
                  }
                >
                  {
                    { approved: '确认为项目规则', disputed: '标记争议', retired: '停用' }[
                      status
                    ]
                  }
                </button>
              ))}
            </>
          )}
        </article>
      )}
      <ProjectMemoryPolicy key={'rules-' + base} base={base} writable={writable} refresh={() => R(n => n + 1)} />
      <details className="memory-management">
      <summary>复盘与管理{writable && cands.some(c => c.status === 'pending') && ' · 纠错待确认'}</summary>
      <MemoryImpactPanel key={'impact-' + base} base={base} writable={writable} />
      <ProjectMemoryTopics key={'topics-' + base} base={base} revision={rev} select={S} />
      {writable && (
        <button
          className="button secondary small-button"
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
          {review.disputed} 条争议，{review.attention ?? 0} 条待人工处理，{review.unavailable} 条暂不可核对。
          {review.reviewObservations ? `发现 ${review.reviewObservations} 条后续证据或源码变化。` : ''}
          {review.crossNoteProposals ? `生成 ${review.crossNoteProposals} 条关联笔记提议。` : ''}
        </p>
      )}
      {writable && (
        <details aria-label="模型离线纠错整合">
          <summary>离线纠错{cands.some((c) => c.status === 'pending') && ' · 待确认'}</summary>
          <p>模型提出建议并另行复核，按需补充执行轨迹，每篇至多三次计费请求，确认后写入。</p>
          <button className="button secondary small-button" disabled={busy} onClick={runDreamLlm}>
            模型离线整合纠错
          </button>
          {dreamSummary && (
            <p role="status">
              核验 {dreamSummary.verified}/{dreamSummary.examined} 条，生成 {dreamSummary.called} 次，独立复核 {dreamSummary.reviews ?? 0} 次，过滤 {dreamSummary.rejected ?? 0} 条，新增候选{' '}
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
                    {c.relatedNote && (
                      <p>
                        关联笔记 <button className="text-button" onClick={() => S(c.relatedNote!.id)}>{c.relatedNote.title}</button>
                        {' '}· 修订 {c.relatedNote.revision}。确认关联后仍可分别审阅原笔记。
                      </p>
                    )}
                    {c.observation?.kind === 'user-correction' && <small>后续更正消息 {c.observation.source.ref}</small>}
                    {c.observation?.kind === 'code-drift' && <small>当前源码 <code>{c.observation.current.path}</code></small>}
                    <blockquote>来源逐字引文：{c.evidenceQuote}</blockquote>
                    {c.patch ? <>
                      <p>仅修改以下片段</p>
                      <pre style={{ whiteSpace: 'pre-wrap' }}><del>{c.patch.before}</del></pre>
                      <pre style={{ whiteSpace: 'pre-wrap' }}><ins>{c.patch.after}</ins></pre>
                      <details>
                        <summary>查看修改后的完整正文</summary>
                        <pre style={{ whiteSpace: 'pre-wrap' }}>{c.proposedText}</pre>
                      </details>
                    </> : <pre style={{ whiteSpace: 'pre-wrap' }}>{c.proposedText}</pre>}
                    <small>理由：{c.reason}</small>
                    <div>
                      <button disabled={busy} onClick={() => void decideCandidate(c.id, 'approved')}>
                        {c.relatedNote ? '确认关联' : '采纳并写入'}
                      </button>{' '}
                      {c.relatedNote && <button disabled={busy} onClick={() => void decideCandidate(c.id, 'stage-merge')}>生成整合草稿</button>}{' '}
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
                      {c.noteTitle} · {c.status === 'approved' ? (c.relatedNote ? '已确认关联' : '已采纳') : '已拒绝'}
                      {c.mergeDraftId && <button onClick={() => S(c.mergeDraftId!)}>审阅整合草稿</button>}
                      {c.resultingRevision ? ` · 新修订 ${c.resultingRevision}` : ''}
                      {c.relatedNote && (
                        <button disabled={busy} onClick={() => void decideCandidate(c.id, 'reopen')}>
                          撤回决定
                        </button>
                      )}
                    </li>
                  ))}
              </ul>
            </details>
          )}
        </details>
      )}
      <ProjectMemoryTrialsPanel key={base + "/trials"} base={base} writable={writable} revision={rev} select={S} />
      <MemoryLearningSettings key={base} base={base} writable={writable} onChange={() => R(value => value + 1)} />
      <ArchiveMaintenance defaultProjectId={projectId} writable={writable} />
      </details>
    </section>
  );
}

type CodeReviewPage = {
  observation: Extract<MemoryReviewObservation, { kind: 'code-drift' }>;
  text?: string;
  nextOffset: number | null;
};

function MemoryReviewEvidence({
  endpoint, observations,
}: {
  endpoint: string;
  observations: MemoryReviewObservation[];
}) {
  const [page, setPage] = useState<CodeReviewPage>();
  const [error, setError] = useState('');
  if (!observations.length) return null;
  return (
    <aside aria-label="复核证据">
      <h4>待复核证据</h4>
      {observations.map(item => {
        if (item.kind === 'user-correction') return (
          <div key={item.source.ref}>
            <span>用户有后续更正。原批准版本仍可回读。</span>
            <blockquote>{item.source.quote}</blockquote>
            <small>消息 {item.source.ref}</small>
          </div>
        );
        const path = item.current.path;
        const visible = page?.observation.current.path === path ? page : undefined;
        return (
          <div key={path}>
            <p><code>{path}</code> · {item.current.state === 'read' ? '内容已变化' : item.current.state === 'missing' ? '文件已不存在' : '当前无法读取'}</p>
            {item.approved.state === 'read' && <p><small>批准时 SHA-256 <code>{item.approved.sha256}</code></small></p>}
            {item.current.state === 'read' && (
              <>
                <button
                  onClick={() => {
                    setError('');
                    void api<CodeReviewPage>(endpoint + '?' + new URLSearchParams({
                      path, offset: String(visible?.nextOffset ?? 0),
                    })).then(setPage).catch(e => setError(e.message));
                  }}
                >
                  {visible?.nextOffset != null ? '下一页当前源码' : '查看当前源码'}
                </button>
                {visible?.text !== undefined && <pre style={{ whiteSpace: 'pre-wrap' }}>{visible.text}</pre>}
              </>
            )}
          </div>
        );
      })}
      {error && <p role="alert">{error}</p>}
    </aside>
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
      setMsg(next.enabled ? '保留策略已保存，空闲时将自动清扫。' : '已关闭旧记录自动清扫，不影响已归档会话的保留时间。');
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
      <summary>归档与清理</summary>
      <p>
        这里管理工具原文和旧会话的清理，默认关闭，不会删除记忆笔记。手动归档的会话默认长期保留，可在「历史会话 → 已归档」单独设置保留时间。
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
              旧会话保留天数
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
            同时删除超期的未归档会话、独占文件和工具记录（默认关闭，置顶和运行中的会话保留）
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
                {r.mode === 'archived' || r.mode === 'delete' ? (
                  <>{new Date(r.at).toLocaleString()} · {r.mode === 'delete' ? '手动删除' : '自动清理'}了 {r.deletedSessions} 个已归档会话及 {r.deletedToolDetails} 条工具记录</>
                ) : (
                  <>
                    {new Date(r.at).toLocaleString()} · 工具原文 -{r.deletedPayloads}（{formatBytes(r.freedPayloadBytes)}）
                    {r.deletedSessions ? `，会话 -${r.deletedSessions}` : ''}，批次 {r.batches}，剩余候选{' '}
                    {r.remainingPayloadCandidates}
                  </>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </details>
  );
}
