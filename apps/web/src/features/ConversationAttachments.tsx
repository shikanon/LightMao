import { useEffect, useState } from 'react';
import {
  FileText,
  Film,
  Music,
  Image,
  LoaderCircle,
  RefreshCw,
  X,
  CloudUpload,
  AlertCircle,
} from 'lucide-react';
import { assetMediaUrl, authenticatedFetch } from '../api';
import { desktopShortcutLabels } from './useDesktopShortcuts';
import type { useDesktopComposer } from './useDesktopComposer';
import type { ConversationAttachment } from './desktop-session-state';
import './conversation-attachments.css';
type Composer = Pick<ReturnType<typeof useDesktopComposer>, 'fileInputRef' | 'dragging' | 'removeAttachment'> & {
  attachments: ConversationAttachment[];
  addFiles: (files: FileList) => unknown;
  retryAttachment: (id: string) => unknown;
  projectId?: string;
};
function Thumbnail({ item, projectId }: { item: ConversationAttachment; projectId?: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (item.previewUrl || !item.assetId || !item.mime.startsWith('image/')) return;
    const abort = new AbortController();
    let value: string | undefined;
    const load = item.local && !projectId
      ? authenticatedFetch(`/local/personal/attachments/${item.assetId}/content`, { signal: abort.signal })
        .then(async response => {
          if (!response.ok) throw Error('附件预览失败');
          return URL.createObjectURL(await response.blob());
        })
      : assetMediaUrl(item.assetId, abort.signal, item.local ? projectId : undefined);
    void load
      .then((next) => {
        value = next;
        if (abort.signal.aborted) URL.revokeObjectURL(next);
        else setUrl(next);
      })
      .catch(() => {});
    return () => {
      abort.abort();
      if (value) URL.revokeObjectURL(value);
    };
  }, [item.assetId, item.previewUrl, item.mime, item.local, projectId]);
  if (item.previewUrl || url) return <img src={item.previewUrl || url} alt={item.name} />;
  if (item.kind === 'reference' && item.mime.startsWith('audio/')) return <Music size={20} />;
  return item.kind === 'reference' ? (
    <Film size={20} />
  ) : item.mime.startsWith('image/') ? (
    <Image size={20} />
  ) : (
    <FileText size={20} />
  );
}
const labels = {
  uploading: '上传中',
  processing: '资料处理中',
  ready: '已添加',
  error: '未完成',
  unknown: '待核对',
};
export function ConversationAttachments({ composer }: { composer: Composer }) {
  return (
    <>
      <input
        ref={composer.fileInputRef}
        className="conversation-file-input"
        aria-label="添加对话附件"
        type="file"
        multiple
        onChange={(event) => {
          if (event.target.files) composer.addFiles(event.target.files);
          event.target.value = '';
        }}
      />
      {!!composer.attachments.length && (
        <div className="conversation-attachments" aria-label="本条消息附件" role="list">
          {composer.attachments.map((item) => (
            <div
              className={'conversation-attachment attachment-' + item.status}
              role="listitem"
              key={item.id}
            >
              <div className="attachment-thumb">
                <Thumbnail item={item} projectId={composer.projectId} />
              </div>
              <div className="attachment-copy">
                <strong data-tooltip={item.name}>{item.name}</strong>
                <span>
                  {['uploading', 'processing'].includes(item.status) && (
                    <LoaderCircle className="spin" size={12} />
                  )}
                  {item.status === 'unknown' || item.status === 'error' ? (
                    <AlertCircle size={12} />
                  ) : null}
                  {item.local && item.status === 'ready' ? (
                    <span data-tooltip="原件保存在本机。模型可接收必要的内容，云端生成需要原件时才上传。">
                      本机引用
                    </span>
                  ) : item.local && item.status === 'uploading' ? (
                    '本机准备中'
                  ) : (
                    labels[item.status]
                  )}
                  {item.error && <small data-tooltip={item.error}>{item.error}</small>}
                </span>
              </div>
              {(item.status === 'error' || item.status === 'unknown') && (
                <button
                  type="button"
                  className="attachment-action"
                  aria-label={'重试附件 ' + item.name}
                  data-tooltip="先核对原上传，再重试"
                  onClick={() => composer.retryAttachment(item.id)}
                >
                  <RefreshCw size={14} />
                </button>
              )}
              <button
                type="button"
                className="attachment-action"
                aria-label={'移除附件 ' + item.name}
                data-tooltip="仅移除本条消息引用"
                onClick={() => composer.removeAttachment(item.id)}
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      {composer.dragging && (
        <div className="conversation-drop-overlay" aria-live="polite">
          <CloudUpload size={32} />
          <strong>松开以添加到当前消息</strong>
          <span>图片、文档、录屏或音频 · Esc 取消</span>
        </div>
      )}
    </>
  );
}
export function ComposerShortcutHint() {
  const labels = desktopShortcutLabels();
  return (
    <span
      className="composer-shortcut-hint"
      data-tooltip={`${labels.focus} 聚焦输入 · ${labels.newSession} 新会话 · Alt+Enter 或 Shift+Enter 换行`}
    >
      可拖入文件或粘贴截图 <kbd>{labels.focus}</kbd>
    </span>
  );
}
