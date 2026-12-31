import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive, ArchiveRestore, ArrowLeft, ChevronLeft, ChevronRight, Copy, FilePlus2, FileText,
  FolderOutput, HardDrive, History, ListChecks, Pencil, Pin, PinOff, RefreshCw, RotateCcw, Search,
} from 'lucide-react';
import type {
  WorkspaceItem, WorkspaceRef, WorkspaceRequest, WorkspaceResponse, WorkspaceReview,
} from '../../../../packages/shared/session-workspace';
import { useWorkspace } from '../context';
import { copyText } from '../clipboard';
import { formatTime, Spinner, Toggle } from '../components/UI';
import { SessionFileDialog, type FileCommand } from './SessionFileDialog';
import { ArchiveContents } from './ExecutionTrace';
import { fileRef, workspaceRequest, workspaceText, RenderedVersion } from './session-workspace-client';
import { fileDiff, type FileDiff } from './trace-diff';
import './session-workspace.css';

const FilePanel = lazy(() => import('./TraceChanges').then(({ FilePanel }) => ({ default: FilePanel })));
const kinds = {
  file: '工作文件', report: '报告', note: '说明', progress: '阶段记录',
  partial: '未写完', candidate: '候选稿', answer: '回答',
};
const scopes = { active: '当前工作', delivered: '已交付', history: '历史', all: '全部' };
const outcomes = { retry: '待复验', held: '未通过', accepted: '已通过' };

type Selection = WorkspaceRef & { matchOffset?: number };
type Props = {
  sessionId: string;
  active: boolean;
  running: boolean;
  revision?: number;
  draftSeq?: number;
  target?: WorkspaceRef;
  readOnly: boolean;
  canExport: boolean;
};

const bytes = (n: number) => n < 1024 ? n + ' B' : n < 1048576
  ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';

function itemStatus(file: WorkspaceItem) {
  if (file.damaged) return '原文损坏或缺失';
  if (file.stale) return '来源已更新，待复核';
  if (file.review && file.review.outcome !== 'accepted') {
    const count = file.review.reasons.length;
    return outcomes[file.review.outcome] + (count ? ` · ${count} 项待检查` : '');
  }
  if (file.deliveredAt) return '已交付';
  if (file.review) return outcomes[file.review.outcome];
  if (file.exportedTo) return '已另存';
  return kinds[file.kind];
}

// Keep host-generated UUID paths in the source disclosure. User filenames
// and explicit renames stay visible as written.
function displayName(file: WorkspaceItem) {
  if (file.kind === 'file' || file.kind === 'candidate') return file.path;
  if (!/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(file.path)) return file.path;
  return `${kinds[file.kind]} · ${formatTime(file.updatedAt)}`;
}

// A late page must never replace a newer search or another version's content.
function usePage(sessionId: string, request: WorkspaceRequest | undefined, revision?: number) {
  const key = JSON.stringify(request);
  const [page, setPage] = useState<{ key: string; result?: WorkspaceResponse; error?: string; code?: string }>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const { signal } = controller;
    void workspaceRequest(sessionId, JSON.parse(key), signal).then(
      (result) => { if (!signal.aborted) setPage({ key, result }); },
      (e) => { if (!signal.aborted) setPage({ key, error: e.message, code: e.code }); },
    );
    return () => controller.abort();
  }, [sessionId, key, revision]);
  return page?.key === key ? page : undefined;
}

function Reviews({ sessionId, file, open }: {
  sessionId: string; file: WorkspaceRef; open: (file: Selection) => void;
}) {
  const page = usePage(sessionId, { action: 'review', id: file.id });
  if (!page) return <Spinner />;
  if (page.error) return <p role="alert" className="inline-error">{page.error}</p>;
  const reviews = page.result?.reviews?.filter((r) => r.version === file.version) ?? [];
  return <div className="session-doc-reviews">
    {reviews.length === 0 && <p>第 {file.version} 版尚无验收记录。</p>}
    {reviews.map((r, index) => <Review key={index} value={r} open={open} />)}
  </div>;
}

function Review({ value, open }: { value: WorkspaceReview; open: (file: Selection) => void }) {
  const batch: (WorkspaceRef & { sha256?: string })[] = value.submission
    ? [value.submission.primary, ...value.submission.deliverables] : [];
  const evidence = new Set(value.evidenceRefs);
  const linked = value.refs.filter((ref) => evidence.has(ref));
  const others = value.refs.filter((ref) => !evidence.has(ref));
  return <article>
    <strong>{outcomes[value.outcome]}</strong> · {formatTime(value.at)}
    <p>{value.requirements != null && `需求第 ${value.requirements} 版 · `}{value.evidenceCount} 条工具回执</p>
    {value.reasons.map((reason, i) => <p key={i}>{reason}</p>)}
    {!!batch.length && <details>
      <summary>同批提交（{batch.length} 份文件）</summary>
      {batch.map((member, index) => <button className="text-button" key={member.id}
        onClick={() => open(fileRef(member))}>
        <bdi>{index ? `附加文件 ${index}` : '主文件'} · {member.id.slice(0, 12)} · 第 {member.version} 版</bdi>
      </button>)}
    </details>}
    {value.inputs.map((source) => <button key={source.id + '@' + source.version} className="text-button"
      onClick={() => open(source)}>查看输入 {source.id} · 第 {source.version} 版</button>)}
    {!!others.length && <details>
      <summary>关联事项与其他引用（{others.length} 项）</summary>
      {others.map((ref) => <div key={ref}>{ref}</div>)}
    </details>}
    {!!linked.length && <Receipts refs={linked} label="验收引用的回执" />}
    {!!evidence.size && <Receipts refs={[...evidence]} />}
    <details>
      <summary>来源与校验信息</summary>
      <div>运行 {value.runId}</div>
      <div>正文 SHA-256 {value.sha256}</div>
      <div>需求 SHA-256 {value.requirementsHash}</div>
      {batch.map((member) => <div key={member.id}>
        {member.id}@{member.version}{member.sha256 && ` · SHA-256 ${member.sha256}`}
      </div>)}
      {value.instructions.map((id) => <div key={id}>指令 {id}</div>)}
      {value.assets.map((id) => <div key={id}>附件 {id}</div>)}
      {value.references.map((id) => <div key={id}>参考资料 {id}</div>)}
    </details>
  </article>;
}

function Receipts({ refs, label = '查看原始回执' }: { refs: string[]; label?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState('');
  const id = refs.includes(selected) ? selected : refs[0];
  return <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
    <summary>{label}（{refs.length} 条）</summary>
    {expanded && <>
      {refs.length > 1 && <select aria-label="选择原始回执" value={id} onChange={(e) => setSelected(e.target.value)}>
        {refs.map((ref, index) => <option key={ref} value={ref}>第 {index + 1} 条 · {ref.slice(0, 12)}</option>)}
      </select>}
      <div>回执编号 {id}</div>
      <div className="trace-tool-detail"><ArchiveContents key={id} id={id} /></div>
    </>}
  </details>;
}

function Differences({ sessionId, file }: { sessionId: string; file: WorkspaceItem }) {
  const current = file.version === file.currentVersion;
  const before = current ? file.version - 1 : file.version;
  const after = file.currentVersion;
  const [diff, setDiff] = useState<FileDiff>();
  const [error, setError] = useState('');
  const { id, path } = file;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([before, after].map((version) => workspaceText(sessionId, { id, version }, signal)))
      .then(([left, right]) => {
        if (!signal.aborted) setDiff(fileDiff({ path, before: left, after: right }));
      }).catch((e) => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [sessionId, id, path, before, after]);
  return <div className="trace-changes">
    <p>第 {before} 版 → 第 {after} 版（当前）</p>
    {error ? <p role="alert" className="inline-error">{error}</p> : diff
      ? <Suspense fallback={<Spinner />}><FilePanel file={diff} initial wrap /></Suspense>
      : <Spinner />}
  </div>;
}

function FileRows({ page, open, back, more }: {
  page: ReturnType<typeof usePage>;
  open: (file: Selection) => void;
  back?: () => void;
  more: (cursor: string) => void;
}) {
  if (!page) return <Spinner />;
  const { items = [], nextCursor, coverage } = page.result ?? {};
  return <>
    {page.error ? <p role="alert" className="inline-error">{page.error}</p>
      : items.length ? <div className="session-doc-rows">
        {items.map((file) => <button type="button" className="session-doc-row" key={file.id + '@' + file.version}
          onClick={() => open({ ...fileRef(file), matchOffset: file.matchOffset })}>
          {file.pinned && file.version === file.currentVersion ? <Pin size={16} aria-label="已固定" /> : <FileText size={16} />}
          <span>
            <bdi title={file.path}>{displayName(file)}</bdi>
            <small className={file.damaged ? 'session-doc-damaged' : undefined}>第 {file.version} 版{file.currentVersion > 1 && file.currentVersion === file.version && '（当前）'} · {itemStatus(file)} · {bytes(file.bytes)}
              {file.archived && ' · 已归档'}</small>
            {!file.damaged && !file.match && file.summary && <small>{file.summary}</small>}
            {file.match && <small className="session-doc-hit">{file.match}</small>}
          </span>
          <ChevronRight size={14} />
        </button>)}
      </div> : <p className="session-doc-empty">{coverage?.complete === false || coverage?.damaged ? '本页暂无匹配' : '暂无文件'}</p>}
    {!!coverage?.damaged && <p role="status" className="session-doc-damaged">
      本页有 {coverage.damaged} 份原文损坏或缺失，仅能检索其文件名和摘要。
    </p>}
    {coverage?.complete === false && <small>还有内容未检索{nextCursor ? '，可继续下一页。' : '。'}</small>}
    {(back || nextCursor) && <div className="session-doc-pages">
      <button className="text-button" disabled={!back} onClick={back}><ChevronLeft size={14} />上一页</button>
      <button className="text-button" disabled={!nextCursor} onClick={() => nextCursor && more(nextCursor)}>
        下一页<ChevronRight size={14} />
      </button>
    </div>}
  </>;
}

export function SessionWorkspace({ sessionId, active, readOnly, running, revision, draftSeq, target, canExport }: Props) {
  const { refresh, notify } = useWorkspace();
  const [selection, setSelection] = useState<Selection | undefined>(target);
  const [scope, setScope] = useState<keyof typeof scopes>('active');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const [offsets, setOffsets] = useState<number[]>([]);
  const [view, setView] = useState<'text' | 'versions' | 'diff' | 'reviews'>('text');
  const [generation, reload] = useState(0);
  const [command, setCommand] = useState<FileCommand>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const root = useRef<HTMLElement>(null);
  const reset = useCallback(() => {
    setView('text');
    setOffsets([]);
    setCursors([]);
    setError('');
    root.current?.parentElement?.scrollTo(0, 0);
  }, []);
  const open = useCallback((file?: Selection) => {
    reset();
    setSelection(file);
    if (file?.matchOffset) setOffsets([0, file.matchOffset]);
  }, [reset]);
  useEffect(() => { open(target); }, [open, target]);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(query.trim());
      setCursors([]);
    }, 220);
    return () => clearTimeout(timer);
  }, [query]);
  useEffect(() => {
    if (!active || !running || command || selection || cursors.length || search) return;
    const timer = setInterval(() => reload((v) => v + 1), 5000);
    return () => clearInterval(timer);
  }, [active, running, command, selection, cursors.length, search]);
  useEffect(() => reload((v) => v + 1), [revision, running, draftSeq]);

  const offset = offsets.at(-1) ?? 0;
  const page = usePage(sessionId, active && selection
    ? { action: 'read', ...fileRef(selection), offset, limit: 6000 } : undefined, generation);
  const listing = usePage(sessionId, active && (!selection || view === 'versions')
    ? { action: 'list', id: selection?.id, scope: selection ? 'history' : scope,
        query: !selection && search ? search : undefined, cursor: cursors.at(-1), limit: 24 }
    : undefined, generation);
  const file = page?.result?.item;
  const { text, nextOffset, totalChars } = page?.result ?? {};
  const storage = listing?.result?.storage;
  const autoSave = listing?.result?.autoSave ?? true;
  const current = file && file.version === file.currentVersion;
  const mutable = file && ['file', 'report', 'candidate', 'answer'].includes(file.kind) && !readOnly;
  const close = useCallback(() => setCommand(undefined), []);

  const rows = <FileRows page={listing} open={open}
    back={cursors.length ? () => setCursors(cursors.slice(0, -1)) : undefined}
    more={(cursor) => setCursors([...cursors, cursor])} />;

  function saved(result: WorkspaceResponse) {
    close();
    reload((v) => v + 1);
    if (result.item) open(fileRef(result.item));
    if (command?.action === 'create') void refresh().catch((e) => notify(e.message));
    notify(result.exportedTo ? '已另存到 ' + result.exportedTo : result.message || '已保存到会话');
  }

  async function run(action: 'organize' | 'archive' | 'pin' | 'copy' | 'autoSave') {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'autoSave') {
        const result = await workspaceRequest(sessionId, { action, value: !autoSave });
        reload((v) => v + 1);
        if (result.autoSave !== !autoSave) throw Error('未确认设置已保存，请刷新后再试。');
        notify(result.autoSave ? '已开启自动保存工作副本' : '已关闭自动保存工作副本');
        return;
      }
      if (action === 'copy' && file) {
        await copyText(await workspaceText(sessionId, file));
        notify('已复制全文');
        return;
      }
      if (action === 'copy') return;
      const result = await workspaceRequest(sessionId, {
        action, ...(file && fileRef(file)), operationId: crypto.randomUUID(),
        value: file && (action === 'pin' ? !file.pinned : !file.archived),
      });
      reload((v) => v + 1);
      if (action === 'archive') {
        open();
        setScope(file?.archived ? 'active' : 'history');
      }
      notify(result.message ?? (action === 'organize' ? '会话文件已整理' : '文件状态已更新'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <section ref={root} aria-label="会话文件" className="session-docs" aria-busy={busy}>
    <header className="session-doc-header">
      {selection && <button className="icon-button" aria-label="返回会话文件" disabled={busy}
        onClick={() => open()}><ArrowLeft size={16} /></button>}
      <h3 title={file?.path}>{file ? displayName(file) : '会话文件'}</h3>
      {!selection && !readOnly && <button className="icon-button" data-tooltip="新建会话文件"
        aria-label="新建会话文件" onClick={() => setCommand({ action: 'create' })}><FilePlus2 size={16} /></button>}
      <button className="icon-button" aria-label="刷新会话文件" data-tooltip="刷新"
        disabled={busy} onClick={() => { setError(''); reload((v) => v + 1); }}>
        <RefreshCw size={15} />
      </button>
    </header>
    {error && <p role="alert" className="inline-error">{error}</p>}
    {!selection ? <>
      <label className="session-doc-search"><Search size={15} />
        <input type="search" aria-label="搜索会话文件" placeholder="搜索文件名或正文" value={query}
          onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="session-doc-filters" role="group" aria-label="文件范围">
        {Object.entries(scopes).map(([id, label]) => <button key={id} aria-pressed={scope === id}
          onClick={() => { setScope(id as keyof typeof scopes); setCursors([]); }}>{label}</button>)}
      </div>
      {rows}
      <footer className="session-doc-storage">
        <span>随会话保留 · 另存到项目可保留独立副本</span>
        {storage && <details>
          <summary><HardDrive size={14} />管理存储 · {storage.files} 个文件 · {bytes(storage.storedBytes)}<ChevronRight size={13} /></summary>
          <div className="session-doc-auto-save">
            自动保存工作副本
            <Toggle label="自动保存工作副本" checked={autoSave} disabled={busy || readOnly || running}
              onChange={() => void run('autoSave')} />
          </div>
          <p>关闭后，普通回答和断流片段不会自动存为文件。聊天和必要记录照常保留，仍可手动保存或让 Agent 写入文件。</p>
          {readOnly ? <p>只读会话无法更改此设置。</p> : running && <p>本轮运行结束后可更改此设置。</p>}
          <p>共 {storage.versions} 个版本，原始大小 {bytes(storage.bytes)}。整理会压缩旧版本，保留可回读的原文。</p>
          {!readOnly && <button className="button secondary small-button" disabled={busy}
            onClick={() => void run('organize')}>整理会话文件</button>}
        </details>}
      </footer>
    </> : !page ? <Spinner /> : !file ? <>
      <div role="alert" className="inline-error">
        <strong>第 {selection.version} 版{page.code === 'WORKSPACE_DAMAGED' ? '原文损坏或缺失，无法核验' : '暂时无法读取'}</strong>
        <p>{page.error}</p>
      </div>
      <div className="session-doc-tools">
        <button onClick={() => setView('versions')}>查看其他版本</button>
        <button onClick={() => setView('reviews')}>查看验收记录</button>
      </div>
      {view === 'versions' && rows}
      {view === 'reviews' && <Reviews key={generation} sessionId={sessionId} file={selection} open={open} />}
    </> : <>
      <div className="session-doc-meta">
        第 {file.version} 版 · {itemStatus(file)} · {bytes(file.bytes)}{displayName(file) === file.path && ' · ' + formatTime(file.updatedAt)}
        {!current && <button className="text-button" onClick={() => open({ id: file.id, version: file.currentVersion })}>
          查看当前版 v{file.currentVersion}</button>}
      </div>
      {file.kind === 'candidate' && !file.archived && <div className="draft-notice" role="status">
        修改已单独保存为候选稿，原文件未被覆盖。
        {current && !readOnly && <button className="text-button"
          onClick={() => setCommand({ action: 'merge', item: file })}>合并候选稿</button>}
      </div>}
      <div className="session-doc-tools">
        {mutable && (current
          ? <button onClick={() => setCommand({ action: 'replace', item: file })}><Pencil size={14} />编辑</button>
          : <button onClick={() => setCommand({ action: 'restore', item: file })}><RotateCcw size={14} />恢复此版</button>)}
        <button disabled={busy} onClick={() => void run('copy')}><Copy size={14} />复制全文</button>
        {canExport && <button onClick={() => setCommand({ action: 'export', item: file })}>
          <FolderOutput size={14} />另存到项目</button>}
        {current && !readOnly && <button aria-label={file.pinned ? '取消固定' : '固定文件'}
          data-tooltip={file.pinned ? '取消固定' : '固定文件'} aria-pressed={file.pinned} disabled={busy}
          onClick={() => void run('pin')}>{file.pinned ? <PinOff size={14} /> : <Pin size={14} />}</button>}
      </div>
      {file.exportedTo && <p className="session-doc-meta">已另存至 {file.exportedTo}</p>}
      {file.review?.reasons.length && view !== 'reviews' ? <div className="draft-notice">
        {file.review.reasons.map((reason, i) => <p key={i}>{reason}</p>)}
      </div> : null}
      <div className="session-doc-filters" role="group" aria-label="文件内容">
        <button aria-pressed={view === 'text'} onClick={reset}>正文</button>
        <button aria-pressed={view === 'versions'} onClick={() => { setView('versions'); setCursors([]); }}>
          <History size={13} />版本
        </button>
        {file.currentVersion > 1 && <button aria-pressed={view === 'diff'}
          onClick={() => setView('diff')}>{current ? '对比上一版' : '对比当前版'}</button>}
        <button aria-pressed={view === 'reviews'} onClick={() => setView('reviews')}><ListChecks size={14} />验收</button>
      </div>
      {view === 'versions' ? rows : view === 'diff'
        ? <Differences key={file.version + '/' + file.currentVersion} sessionId={sessionId} file={file} />
        : view === 'reviews' ? <Reviews key={generation} sessionId={sessionId} file={file} open={open} />
        : <>
          <pre className="session-doc-text" key={offset}>{text}</pre>
          {active && !readOnly && file.deliveredAt && !file.renderedAt && text != null &&
            <RenderedVersion sessionId={sessionId} file={file} />}
          {(offset > 0 || nextOffset != null) && <div className="session-doc-pages">
            <button className="text-button" disabled={!offset} onClick={() => setOffsets(offsets.slice(0, -1))}>
              <ChevronLeft size={14} />{offsets.length === 2 && selection.matchOffset ? '开头' : '上一页'}
            </button>
            <span>{offset + 1}–{nextOffset ?? totalChars} / {totalChars} 字符</span>
            <button className="text-button" disabled={nextOffset == null}
              onClick={() => nextOffset != null && setOffsets([...offsets, nextOffset])}>
              下一页<ChevronRight size={14} />
            </button>
          </div>}
          <details className="session-doc-source">
            <summary>文件信息与来源</summary>
            <div>{file.path}</div>
            {file.renderedAt && <div>客户端首次显示于 {formatTime(file.renderedAt)}</div>}
            <div>{file.id}@{file.version} · {kinds[file.kind]}{file.compressed && ' · 已压缩'}</div>
            <div>SHA-256 {file.sha256}</div>
            {file.runId && <div>运行 {file.runId}</div>}
            {file.sources.map((s) => <button className="text-button" key={s.id + '@' + s.version} onClick={() => open(s)}>
              查看来源 {s.id} · 第 {s.version} 版</button>)}
            {!!file.refs.length && <Receipts refs={file.refs} />}
          </details>
          {current && !readOnly && <div className="session-doc-tools">
            {mutable && <button onClick={() => setCommand({ action: 'rename', item: file })}>重命名</button>}
            <button disabled={busy} onClick={() => void run('archive')}>
              {file.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
              {file.archived ? '移回当前工作' : '移入历史'}
            </button>
          </div>}
        </>}
    </>}
    {command && <SessionFileDialog sessionId={sessionId} command={command} onSaved={saved} onClose={close} />}
  </section>;
}
