import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  PersonalDraft,
  PersonalInput,
  PersonalSnapshot,
} from '../../../../../packages/shared/personal-agent';
import type { Asset } from '../../../../../packages/shared/types';
import { api, currentAuthUser, post } from '../../api';
import type { ConversationAttachment } from '../desktop-session-state';

export const base = '/local/personal';
const filesPath = base + '/attachments';
const asAttachment = (asset: Asset): ConversationAttachment => ({
  id: asset.id,
  kind: 'asset',
  local: true,
  status: 'ready',
  assetId: asset.id,
  name: asset.name,
  mime: asset.mime,
  bytes: asset.size,
});
const keyOf = (text: string, ids: string[], replyTo?: string) =>
  JSON.stringify([text, ids, replyTo]);

export function usePersonalDraft(owner: string, notify: (value: string) => void) {
  const [text, setText] = useState('');
  const [attachments, set] = useState<ConversationAttachment[]>([]);
  const rows = useRef<ConversationAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [ready, markReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [reply, setReply] = useState<{ id: string; text: string }>();
  const version = useRef<number | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const saving = useRef(Promise.resolve());
  const sending = useRef(false);
  const files = useRef(new Map<string, File>());
  const uploads = useRef(new Map<string, AbortController>());
  const pending = useRef<PersonalInput | undefined>(undefined);
  const saved = useRef('');
  const current = useRef<{ text: string; ids: string[]; replyTo?: string }>({ text, ids: [] });
  current.current = {
    text,
    ids: attachments.flatMap((a) => (a.assetId ? [a.assetId] : [])),
    replyTo: reply?.id,
  };
  function assign(next: ConversationAttachment[]) {
    rows.current = next;
    set(next);
  }
  const restore = useCallback((draft?: PersonalDraft) => {
    if (!draft || sending.current || uploads.current.size) return;
    if (version.current !== undefined) {
      if (
        version.current === draft.revision &&
        draft.replyTo &&
        draft.replyTo === current.current.replyTo &&
        draft.replyPreview
      ) {
        setReply((prev) =>
          prev?.id === draft.replyTo && prev && prev.text !== draft.replyPreview
            ? { id: prev.id, text: draft.replyPreview! }
            : prev,
        );
      }
      if (version.current >= draft.revision) return;
      const key = keyOf(current.current.text, current.current.ids, current.current.replyTo);
      if (key !== saved.current) {
        if (
          key !==
          keyOf(
            draft.text,
            draft.attachments.map((a) => a.id),
            draft.replyTo,
          )
        )
          setProblem('另一窗口已更新草稿。当前内容保留在这里，请复制后重新进入。');
        return;
      }
    }
    version.current = draft.revision;
    pending.current = undefined;
    setProblem('');
    saved.current = keyOf(
      draft.text,
      draft.attachments.map((a) => a.id),
      draft.replyTo,
    );
    setReply(
      draft.replyTo ? { id: draft.replyTo, text: draft.replyPreview || '原消息' } : undefined,
    );
    setText(draft.text);
    assign(draft.attachments.map(asAttachment));
    markReady(true);
  }, []);
  const save = useCallback(async () => {
    const write = async () => {
      if (version.current === undefined || owner !== currentAuthUser()) return;
      const { text, ids, replyTo } = current.current;
      const key = keyOf(text, ids, replyTo);
      if (saved.current === key) return;
      const result = await api<PersonalDraft>(base + '/draft', {
        method: 'PUT',
        body: JSON.stringify({
          text,
          attachmentIds: ids,
          replyTo,
          revision: version.current,
        }),
      });
      saved.current = key;
      version.current = result.revision;
      setProblem('');
    };
    const next = saving.current.then(write);
    saving.current = next.catch((e: Error) => setProblem('草稿未保存。' + e.message));
    return next;
  }, [owner]);
  useEffect(() => {
    if (!ready || busy) return;
    const handle = window.setTimeout(() => void save().catch(() => {}), 360);
    return () => clearTimeout(handle);
  }, [ready, text, attachments, reply?.id, busy, save]);
  useEffect(() => {
    const flush = () => {
      if (!sending.current) void save().catch(() => {});
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
      uploads.current.forEach((op) => op.abort());
    };
  }, [save]);
  const upload = async (id: string) => {
    const file = files.current.get(id);
    if (!file || uploads.current.has(id)) return;
    const controller = new AbortController();
    uploads.current.set(id, controller);
    const update = (patch: Partial<ConversationAttachment>) => {
      if (!controller.signal.aborted)
        assign(rows.current.map((a) => (a.id === id ? { ...a, ...patch } : a)));
    };
    update({ status: 'uploading', error: undefined });
    try {
      const body = new FormData();
      body.append('file', file, file.name);
      const asset = await api<Asset>(filesPath, {
        method: 'POST',
        headers: { 'x-lightmao-upload-intent': id },
        body,
        signal: controller.signal,
      });
      update(asAttachment(asset));
    } catch (error) {
      update({ status: 'error', error: (error as Error).message });
    } finally {
      uploads.current.delete(id);
    }
  };
  function addFiles(list: FileList | File[]) {
    if (!ready || sending.current) return;
    for (const file of Array.from(list)) {
      if (rows.current.length >= 8) {
        notify('一次最多添加 8 份附件。');
        break;
      }
      if (!file.size || file.size > 20 * 1024 * 1024) {
        notify('请添加小于等于 20 MiB 的非空文件。');
        continue;
      }
      const id = crypto.randomUUID();
      files.current.set(id, file);
      assign([
        ...rows.current,
        {
          id,
          name: file.name,
          mime: file.type,
          kind: 'asset',
          bytes: file.size,
          local: true,
          status: 'uploading',
        },
      ]);
      void upload(id);
    }
  }
  function removeAttachment(id: string) {
    if (sending.current) return;
    uploads.current.get(id)?.abort();
    files.current.delete(id);
    assign(rows.current.filter((a) => a.id !== id));
    void api(filesPath + '/' + id, { method: 'DELETE' }).catch(() => {});
  }
  const valid =
    ready &&
    !busy &&
    (!!text.trim() || !!attachments.length) &&
    attachments.every((a) => a.status === 'ready');
  async function send(visibleSeq?: number) {
    if (sending.current || !valid) return;
    sending.current = true;
    setBusy(true);
    try {
      await save();
      if (owner !== currentAuthUser()) return;
      const { text, ids, replyTo } = current.current;
      const prior = pending.current;
      if (
        !prior ||
        keyOf(prior.text, prior.attachmentIds, prior.replyTo) !== keyOf(text, ids, replyTo)
      )
        pending.current = {
          requestId: crypto.randomUUID(),
          visibleSeq,
          replyTo,
          draftRevision: version.current,
          text,
          attachmentIds: ids,
        };
      const state = await post<PersonalSnapshot>(base + '/messages', pending.current);
      pending.current = undefined;
      saved.current = keyOf('', []);
      current.current = { text: '', ids: [] };
      version.current = state.draft?.revision;
      setText('');
      setReply(undefined);
      assign([]);
      files.current.clear();
      setProblem('');
      return state;
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }
  return {
    text,
    setText,
    ready,
    busy,
    valid,
    send,
    problem,
    restore,
    reply,
    setReply,
    setDragging,
    composer: {
      fileInputRef,
      attachments,
      dragging,
      addFiles,
      retryAttachment: upload,
      removeAttachment,
    },
  };
}
