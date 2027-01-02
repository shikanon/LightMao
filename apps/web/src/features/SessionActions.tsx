import { CardSessionAction } from './LightMaoCard';
import { useState, useRef, type FormEvent } from 'react';
import { Archive, ArchiveRestore, Pin, PinOff, GitBranch, Trash2 } from 'lucide-react';
import type { SessionView, SessionSummary } from '../../../../packages/shared/types';
import { useWorkspace } from '../context';
import { api, post, patch } from '../api';
import { Modal, Spinner, formatTime } from '../components/UI';

export function archiveNotice(session: Pick<SessionView, 'archivedAt' | 'pinned'>, hours?: number) {
  if (!hours) return '不自动清理';
  if (session.pinned) return '置顶期间保留';
  if (!session.archivedAt) return `${hours} 小时后自动清理`;
  const due = Date.parse(session.archivedAt) + hours * 3_600_000;
  if (!Number.isFinite(due)) return '暂不清理';
  return due <= Date.now() ? '已到期，等待清理' : `预计 ${formatTime(new Date(due).toISOString())} 清理`;
}

export function ForkSessionDialog({
  session,
  messageId,
  onClose,
}: {
  session: SessionView;
  messageId?: string;
  onClose: () => void;
}) {
  const w = useWorkspace(),
    points = session.messages.filter((message) => message.role === 'assistant');
  const includeCurrent = !session.activeRunId && session.messages.at(-1)?.role === 'assistant';
  const [point, setPoint] = useState(messageId ?? (includeCurrent ? '' : points.at(-1)?.id ?? '')),
    [busy, setBusy] = useState(false);
  const operation = useRef({ id: crypto.randomUUID(), body: '' });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = String(new FormData(event.currentTarget).get('title') || '').trim();
    setBusy(true);
    const body = JSON.stringify([session.id, point, title]);
    if (operation.current.body && operation.current.body !== body)
      operation.current = { id: crypto.randomUUID(), body };
    else operation.current.body = body;
    try {
      const result = await w.perform(async () => {
        const value = await post<SessionView>(`/local/sessions/${session.id}/fork`, {
          messageId: point || undefined,
          title,
          requestId: operation.current.id,
        });
        await w.refresh();
        w.openSession(value.id);
        return value;
      }, '已创建独立会话分支');
      if (result) onClose();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="从选定轮次分叉"
      onClose={onClose}
    >
      <form onSubmit={(event) => void submit(event)}>
        <label>
          分叉位置
          <select
            aria-label="分叉位置"
            value={point}
            onChange={(event) => setPoint(event.target.value)}
            disabled={busy}
          >
            {includeCurrent && <option value="">当前会话（含最新会话文件）</option>}
            {points.map((message, index) => (
              <option key={message.id} value={message.id}>
                {message.sample ? '示例回答' : `第 ${index + 1} 轮回答`} ·{' '}
                {message.text.replace(/[#*\n]/g, ' ').slice(0, 55)}
              </option>
            ))}
          </select>
        </label>
        <label>
          分支名称
          <input
            name="title"
            defaultValue={`${session.title.slice(0, 94)} · 分支`}
            required
            maxLength={100}
            disabled={busy}
          />
        </label>
        <p className="form-hint">
          {point ? '保留所选轮次结束时的对话和会话文件。' : '保留当前对话和最新会话文件，包括手动修订。'}
          分支共用项目目录，不会回滚或重跑。
        </p>
        <footer>
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button className="button primary" disabled={busy || (!point && !includeCurrent)}>
            {busy ? <Spinner /> : <GitBranch size={16} />}创建分支
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function ManageSessionDialog({
  session,
  onClose,
  onChanged,
}: {
  session: SessionView | SessionSummary;
  onClose: () => void;
  onChanged?: () => Promise<void>;
}) {
  const w = useWorkspace(),
    [value, setValue] = useState(session),
    [name, setName] = useState(session.title),
    [fork, setFork] = useState<SessionView>(),
    [deleting, setDeleting] = useState(false),
    [deletionError, setDeletionError] = useState(''),
    [busy, setBusy] = useState(false);
  const current = w.session?.id === value.id ? w.session : undefined;
  const view = current ?? ('messages' in value ? value : undefined);
  const canFork = view
    ? view.messages.some((message) => message.role === 'assistant')
    : 'messageCount' in value && value.messageCount > 0;
  const running = !!(current ?? value).activeRunId;
  async function startFork() {
    setBusy(true);
    try {
      const source = view ?? await w.perform(() =>
        api<SessionView>(`/local/sessions/${encodeURIComponent(value.id)}`),
      );
      if (!source) return;
      if (!source.messages.some((message) => message.role === 'assistant')) {
        w.notify('暂无可分叉的回答');
        return;
      }
      setFork(source);
    } finally {
      setBusy(false);
    }
  }
  async function update(
    input: { title?: string; pinned?: boolean; archived?: boolean },
    message: string,
    close = false,
  ) {
    setBusy(true);
    try {
      const updated = await w.perform(async () => {
        const next = await patch<SessionView>(`/local/sessions/${value.id}`, input);
        setValue(next);
        await Promise.all([w.refresh(), onChanged?.()]);
        return next;
      }, message);
      if (updated && close) onClose();
    } finally {
      setBusy(false);
    }
  }
  function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || running || !name.trim() || name.trim() === value.title) return;
    void update({ title: name.trim() }, '会话名称已保存');
  }
  async function remove() {
    if (busy || running || !value.archivedAt || value.pinned) return;
    setBusy(true);
    setDeletionError('');
    try {
      const result = await api<{ deleted: boolean }>(`/local/sessions/${encodeURIComponent(value.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ archivedAt: value.archivedAt, revision: value.revision ?? 0 }),
      });
      if (!result.deleted) throw Error('未确认会话已删除，请刷新后核对。');
      onClose();
      await w.perform(async () => Promise.all([w.refresh(), onChanged?.()]), '会话已删除，独占文件将由系统清理');
    } catch (e) {
      setDeletionError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (fork) return <ForkSessionDialog session={fork} onClose={onClose} />;
  if (deleting) return (
    <Modal title="彻底删除会话？" onClose={() => !busy && setDeleting(false)}>
      <p className="session-delete-note">「{value.title}」的对话、独占的会话文件和历史版本将无法恢复。项目目录中的文件和已另存的副本会保留。</p>
      {deletionError && <p className="inline-error" role="alert">{deletionError}</p>}
      <footer>
        <button className="button secondary" data-initial-focus disabled={busy} onClick={() => setDeleting(false)}>取消</button>
        <button className="button danger" disabled={busy} onClick={() => void remove()}>
          {busy ? <Spinner /> : <Trash2 size={15} />}确认彻底删除
        </button>
      </footer>
    </Modal>
  );
  return (
    <Modal title="管理会话" onClose={onClose}>
      <form className="session-rename" onSubmit={rename}>
        <input
          className="input"
          aria-label="会话名称"
          name="title"
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          maxLength={100}
          disabled={busy || running}
        />
        <button className="button primary small-button" aria-label="保存名称"
          disabled={busy || running || !name.trim() || name.trim() === value.title}>
          保存
        </button>
      </form>
      <div className="session-manage-actions">
        {!value.archivedAt && <CardSessionAction session={value} />}
        {canFork && (
          <button
            type="button"
            className="session-manage-action"
            aria-label="分叉会话"
            disabled={busy}
            onClick={() => void startFork()}
          >
            <GitBranch size={16} />
            分叉
            <small>选择轮次</small>
          </button>
        )}
        <button
          className="session-manage-action"
          aria-label={value.pinned ? '取消置顶' : '置顶会话'}
          disabled={busy || running}
          onClick={() =>
            void update({ pinned: !value.pinned }, value.pinned ? '已取消置顶' : '会话已置顶')
          }
        >
          {value.pinned ? <PinOff size={16} /> : <Pin size={16} />}
          {value.pinned ? '取消置顶' : '置顶'}
          <small>{value.pinned ? '恢复排序' : '优先显示'}</small>
        </button>
        <button
          className="session-manage-action"
          aria-label={value.archivedAt ? '恢复会话' : '归档会话'}
          disabled={busy || running}
          onClick={() =>
            void update(
              { archived: !value.archivedAt },
              value.archivedAt ? '会话已恢复' : '会话已归档',
              true,
            )
          }
        >
          {value.archivedAt ? <ArchiveRestore size={16} /> : <Archive size={16} />}
          {value.archivedAt ? '恢复' : '归档'}
          <small>{value.archivedAt ? '可继续对话' : archiveNotice(value, w.local.archivedSessionHours)}</small>
        </button>
        {value.archivedAt && (
          <button className="session-manage-action session-delete" type="button"
            disabled={busy || running || !!value.pinned}
            onClick={() => { setDeletionError(''); setDeleting(true); }}>
            <Trash2 size={16} />
            彻底删除
            <small>{value.pinned ? '请先取消置顶' : '无法恢复'}</small>
          </button>
        )}
      </div>
      {running && (
        <p className="form-hint">运行结束后可修改</p>
      )}
      {!running && !!w.local.archivedSessionHours && !value.pinned && (
        <p className="form-hint">
          {value.archivedAt ? archiveNotice(value, w.local.archivedSessionHours) + '。' : ''}
          到期清理会同时移除会话独占的文件和版本。需要长期保存的成果请先另存到项目。
        </p>
      )}
    </Modal>
  );
}
