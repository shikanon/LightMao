import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronRight, FileDiff as FileIcon, RefreshCw, Undo2, WrapText } from 'lucide-react';
import type { ToolDetail } from '../../../../packages/shared/types';
import type { FileChangeView } from '../../../../packages/shared/file-changes';
import { api, ApiError, post } from '../api';
import { Modal, Spinner } from '../components/UI';
import { diffRows, fileDiff, type FileDiff } from './trace-diff';
import './trace-changes.css';

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="change-counts" aria-label={`新增 ${added} 行，删除 ${removed} 行`}>
      <span className="change-plus">+{added}</span>
      <span className="change-minus">−{removed}</span>
    </span>
  );
}

export const FilePanel = memo(function FilePanel({
  file,
  initial,
  wrap,
}: {
  file: FileDiff;
  initial: boolean;
  wrap: boolean;
}) {
  const [open, setOpen] = useState(initial);
  const [page, setPage] = useState(0);
  return (
    <div className="change-file">
      <button
        type="button"
        className="change-heading"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight size={13} />
        <span>{file.label}</span>
        <bdi data-tooltip={file.path}>{file.path}</bdi>
        <Counts added={file.added} removed={file.removed} />
      </button>
      {open && (
        <>
          {file.pages.length ? (
            <div
              key={page}
              tabIndex={0}
              role="region"
              aria-label={file.path + ' 的差异'}
              className={`change-code${wrap ? ' is-wrapped' : ''}`}
            >
              <div>
                {diffRows(file, page).map(({ kind, old, next, text }, i) =>
                  kind === '@' || kind === '\\' ? (
                    <div className="change-marker" key={i}>
                      {text}
                    </div>
                  ) : (
                    <div key={i} className="change-row" data-sign={kind}>
                      <span aria-hidden="true">{old}</span>
                      <span aria-hidden="true">{next}</span>
                      <span>{kind}</span>
                      <bdi dir="ltr">
                        {text.endsWith('\r') ? (
                          <>
                            {text.slice(0, -1)}
                            <small>CRLF</small>
                          </>
                        ) : (
                          text
                        )}
                      </bdi>
                    </div>
                  ),
                )}
              </div>
            </div>
          ) : (
            <div className="change-marker">{file.label === '修改' ? '内容相同' : '空文件'}</div>
          )}
          {file.pages.length > 1 && (
            <div className="trace-pager" aria-label={file.path + ' 的差异分页'}>
              <span>
                {page + 1} / {file.pages.length}
              </span>
              <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>
                上一页
              </button>
              <button
                type="button"
                disabled={page + 1 === file.pages.length}
                onClick={() => setPage(page + 1)}
              >
                下一页
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
});

const states = { applied: '已应用', undone: '已撤销', partial: '部分已应用，请核对文件' };

export default function TraceChanges({
  detail,
  path,
  children,
}: {
  detail: ToolDetail;
  path: string;
  children: ReactNode;
}) {
  const [view, setView] = useState<FileChangeView>();
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [archive, setArchive] = useState(false);
  const close = useCallback(() => setConfirm(false), []);
  const query = '?detailId=' + encodeURIComponent(detail.id);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError('');
    void api<FileChangeView>(path + query, { signal })
      .then((result) => {
        if (!signal.aborted) setView(result);
      })
      .catch((e) => {
        if (signal.aborted) return;
        setView(undefined);
        if (e instanceof ApiError && e.status === 404) setMissing(true);
        else setError(e.message);
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [path, query, revision]);
  const files = useMemo(() => view?.files.map(fileDiff) ?? [], [view]);
  const undo = async () => {
    if (busy || !view?.canUndo || !confirm || error) return;
    close();
    setBusy(true);
    try {
      setView(await post<FileChangeView>(path + '/undo' + query));
      window.dispatchEvent(new Event('lightmao:file-change-undone'));
    } catch (e) {
      setError('撤销未确认。' + (e instanceof Error ? e.message : '请重新核对文件。'));
    } finally {
      setBusy(false);
    }
  };
  // Earlier clients and operations that never wrote any bytes lack snapshots.
  // Fall back to the archived request without inferring a reversible change.
  if (missing)
    return (
      <>
        {!detail.isError && <div className="trace-context">本次未保存差异，以下为工具记录。</div>}
        {children}
      </>
    );
  return (
    <section className="trace-changes" aria-label="文件变更" aria-busy={busy}>
      {busy && (
        <span className="trace-loading">
          <Spinner /> 正在核对变更…
        </span>
      )}
      {error && (
        <div role="alert" className="execution-warning">
          {error}{' '}
          <button type="button" className="text-button" onClick={() => refresh((n) => n + 1)}>
            重新核对
          </button>
        </div>
      )}
      {view && (
        <>
          <div className="change-bar">
            <FileIcon size={15} />
            <strong role="status" className={view.status === 'partial' ? 'execution-warning' : ''}>
              {states[view.status]} · {files.length} 个文件
            </strong>
            <Counts
              added={files.reduce((acc, f) => acc + f.added, 0)}
              removed={files.reduce((acc, f) => acc + f.removed, 0)}
            />
            <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
              <WrapText size={14} />
              换行
            </button>
            {view.canUndo && view.status === 'applied' && (
              <button type="button" disabled={busy || !!error} onClick={() => setConfirm(true)}>
                <Undo2 size={14} />
                撤销修改
              </button>
            )}
            {!view.canUndo && view.status !== 'undone' && !error && (
              <button type="button" disabled={busy} onClick={() => refresh((n) => n + 1)}>
                <RefreshCw size={13} />
                刷新
              </button>
            )}
          </div>
          {view.status === 'undone' && <div className="trace-context">以下为撤销前的差异。</div>}
          {view.reason && view.status !== 'undone' && (
            <div className="trace-context">{view.reason}</div>
          )}
          {detail.isError && <p className="trace-result-summary">{detail.summary}</p>}
          {files.map((file, i) => (
            <FilePanel key={file.path} file={file} initial={!i} wrap={wrap} />
          ))}
          {confirm && (
            <Modal
              title="撤销本次文件变更？"
              onClose={close}
              description="将按下方列表恢复到本次操作之前的状态。若文件已有新修改，将停止撤销。"
            >
              <ul className="change-undo-list">
                {files.map((file) => (
                  <li key={file.path}>
                    <span>{file.undo}</span>
                    <bdi>{file.path}</bdi>
                  </li>
                ))}
              </ul>
              <footer>
                <button type="button" className="button secondary" onClick={close}>
                  取消
                </button>
                <button type="button" className="button danger" disabled={busy} onClick={undo}>
                  确认撤销
                </button>
              </footer>
            </Modal>
          )}
        </>
      )}
      {(view || error) && (
        <button
          type="button"
          className="trace-switch"
          aria-expanded={archive}
          onClick={() => setArchive(!archive)}
        >
          <ChevronRight size={13} />
          {archive ? '收起工具记录' : '查看工具记录'}
        </button>
      )}
      {archive && children}
    </section>
  );
}
