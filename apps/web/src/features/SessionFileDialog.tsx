import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { WorkspaceItem, WorkspaceRequest, WorkspaceResponse } from '../../../../packages/shared/session-workspace';
import { Modal, Spinner } from '../components/UI';
import { fileRef, workspaceRequest, workspaceText } from './session-workspace-client';

const actions = {
  create: ['新建会话文件', '创建文件'],
  replace: ['编辑会话文件', '保存新版本'],
  rename: ['重命名会话文件', '保存名称'],
  export: ['另存到项目', '另存到项目'],
  restore: ['恢复历史版本', '恢复为新版本'],
  merge: ['合并候选稿', '确认合并'],
};

export type FileCommand = { action: 'create' } | {
  action: Exclude<keyof typeof actions, 'create'>; item: WorkspaceItem;
};

export function SessionFileDialog({ sessionId, command, onSaved, onClose }: {
  sessionId: string;
  command: FileCommand;
  onSaved: (result: WorkspaceResponse) => void;
  onClose: () => void;
}) {
  const { action } = command;
  const item = command.action === 'create' ? undefined : command.item;
  const [copy, setCopy] = useState(false);
  const [path, setPath] = useState(item?.path ?? '');
  const [original, setOriginal] = useState<string | undefined>(action === 'replace' ? undefined : '');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const operation = useRef({ body: '', id: '' });
  const dirty = original !== undefined && (text !== original || path !== (item?.path ?? ''));
  const editable = action === 'create' || action === 'replace';
  const needsPath = copy || action === 'rename' || action === 'export' || action === 'create';
  const [title, submit] = actions[copy ? 'create' : action];
  // Modal restores focus when onClose changes. Keep it stable while typing.
  const closeState = useRef({ saving, dirty });
  useEffect(() => { closeState.current = { saving, dirty }; }, [saving, dirty]);
  const close = useCallback(() => {
    if (closeState.current.saving) return;
    if (closeState.current.dirty && editable) setDiscarding(true);
    else onClose();
  }, [editable, onClose]);

  useEffect(() => {
    if (action !== 'replace' || !item) return;
    const controller = new AbortController();
    const { signal } = controller;
    void workspaceText(sessionId, item, signal).then((all) => {
      if (signal.aborted) return;
      setOriginal(all);
      setText(all);
    }).catch((e) => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [sessionId, action, item]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || original === undefined || discarding) return;
    const payload: WorkspaceRequest = copy || !item ? { action: 'create', path: path.trim(), text }
      : action === 'merge'
        ? { action, ...fileRef(item) }
      : action === 'restore'
        ? { action, id: item.id, version: item.currentVersion, fromVersion: item.version }
        : action === 'replace'
          ? { action, ...fileRef(item), text }
          : { action, ...fileRef(item), path: path.trim() };
    const body = JSON.stringify(payload);
    if (body !== operation.current.body) operation.current = { body, id: crypto.randomUUID() };
    setSaving(true);
    setError('');
    try {
      const result = await workspaceRequest(sessionId, { ...payload, operationId: operation.current.id });
      onSaved(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={title} wide={editable} onClose={close}
      description={item && !copy ? `${item.path} · 第 ${item.version} 版` : '文件随会话保留，可随时另存到项目。'}>
      <form className="session-file-editor" onSubmit={save}>
        {action === 'restore' && <p>将第 {item?.version} 版保存为新版本。第 {item?.currentVersion} 版及其验收记录会保留，恢复的内容需要重新核验。</p>}
        {action === 'merge' && <p>将候选稿合并到会话中的目标文件。若双方修改了同一段，系统会保留两份内容并提示冲突。</p>}
        {needsPath && <label>
          {action === 'export' ? '项目相对路径' : '会话文件名'}
          <input required data-initial-focus value={path} disabled={saving} placeholder="调研/报告.md"
            onChange={(e) => setPath(e.target.value)} />
        </label>}
        {action === 'export' && <p className="form-hint">创建独立副本，不会覆盖已有文件。删除会话后副本仍保留。</p>}
        {editable && (original !== undefined ? <label>
          正文
          <textarea data-initial-focus value={text} disabled={saving} spellCheck={false}
            onChange={(e) => setText(e.target.value)} />
        </label> : !error && <p role="status"><Spinner /> 正在读取完整版本…</p>)}
        {error && <p className="inline-error" role="alert">{error}</p>}
        {discarding ? <footer>
          <span>放弃未保存的修改？</span>
          <button type="button" className="button secondary" onClick={() => setDiscarding(false)}>继续编辑</button>
          <button type="button" className="button danger" onClick={onClose}>放弃修改</button>
        </footer> : <footer>
          {action === 'replace' && !copy && error && original !== undefined &&
            <button type="button" className="text-button"
              onClick={() => { setCopy(true); setPath(''); setError(''); }}>另存为会话文件</button>}
          <button type="button" className="button secondary" disabled={saving} onClick={close}>取消</button>
          <button className="button primary" disabled={saving || original === undefined ||
            (needsPath && !path.trim()) || ((action === 'replace' || action === 'rename') && !dirty)}>
            {saving && <Spinner />}{submit}
          </button>
        </footer>}
      </form>
    </Modal>
  );
}
