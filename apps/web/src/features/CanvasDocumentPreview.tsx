import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import type { ProjectArtifact } from '../../../../packages/shared/artifacts';
import type { CanvasDocument } from '../../../../packages/shared/canvas-document';
import { useWorkspace } from '../context';
import { MediaCanvas } from './MediaCanvas';
import { createCanvasDocument, readCanvasDocument } from './canvas-document';
import { downloadCanvasBlob } from './media-canvas-io';
import { useCanvasFile } from './useCanvasFile';
import type { CanvasInput, CanvasItem } from './media-canvas-state';

type Props = {
  readOnly?: boolean;
  url: string; item: ProjectArtifact; sessionId: string; active: boolean;
  openOriginal?: (item: CanvasInput) => void;
  reference?: (items: CanvasItem[], signal: AbortSignal) => Promise<void>;
  refresh?: () => void;
};

function Editor({ initial, item, sessionId, active, openOriginal, reference, refresh, readOnly }: Props & { initial: CanvasDocument }) {
  const w = useWorkspace();
  const editable = !readOnly && w.local.projects.find((project) => project.id === item.projectId)?.access === 'write';
  const checkout = w.session?.id === sessionId && w.session.worktree ? sessionId : undefined;
  const { board, change, status, error, retry, discard } = useCanvasFile(initial, item.path, item.sha256, editable, checkout);
  return <div className="canvas-document-preview">
    <div className="document-preview-toolbar">
      <span role="status" data-tooltip={error || undefined}>画布 · {editable
        ? { saved: '已保存', saving: '正在保存…', conflict: '文件已在别处修改，草稿已保留', error: '保存失败，草稿已保留' }[status]
        : readOnly ? '只读预览' : '项目仅允许预览'}</span>
      {editable && status === 'error' && <button className="text-button" onClick={retry}>重试保存</button>}
      {editable && status === 'conflict' && <button className="text-button" onClick={() => { discard(); refresh?.(); }}>放弃草稿并刷新</button>}
      {editable && (status === 'conflict' || status === 'error')
        ? <button className="text-button" onClick={() => downloadCanvasBlob(createCanvasDocument(initial, board), `草稿-${item.name}`)}>
            <Download size={13} /> 下载草稿</button>
        : null}
    </div>
    <MediaCanvas state={board} projectId={item.projectId} sessionId={sessionId} active={active}
      readOnly={!editable} openOriginal={openOriginal} reference={reference} change={change} />
  </div>;
}

export default function CanvasDocumentPreview(props: Props) {
  const [initial, setInitial] = useState<CanvasDocument>();
  const [error, setError] = useState('');
  const { url, item } = props;
  useEffect(() => {
    const controller = new AbortController();
    void readCanvasDocument(url, item.projectId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setInitial(result);
    }).catch((reason) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法打开画布。');
    });
    return () => controller.abort();
  }, [url, item.projectId]);
  if (error) return <p className="inline-error" role="alert">{error}</p>;
  if (!initial) return <p className="form-hint" role="status">正在打开画布…</p>;
  return <Editor {...props} initial={initial} />;
}
