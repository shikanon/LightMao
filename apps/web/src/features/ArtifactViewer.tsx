import { BrowserLinks, BrowserPage } from './BrowserPanel';
import { lazy, useContext, Suspense, useEffect, useRef, useState } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import type { WorkspaceRef } from '../../../../packages/shared/session-workspace';
import type { SessionVersion } from './message-files';
import { resolveSessionFile, workspaceText } from './session-workspace-client';
import { api, post } from '../api';
import { copyText } from '../clipboard';
import { previewMarkdown } from '../desktop';
import { isWebDocument, type ProjectArtifact } from '../../../../packages/shared/artifacts';
import { useWorkspace } from '../context';
import type { ArtifactViewState } from './workspace-tabs';
import { GameAssetSlotsPanel } from './GameAssetSlots';
import { useMediaUrl } from './useMediaUrl';
import { useBrowserPreview } from './useBrowserPreview';
import { PreviewVideoExport } from './PreviewVideoExport';
import { MarkdownContent } from '../components/MarkdownContent';
import type { CanvasInput, CanvasItem } from './media-canvas-state';
import './document-preview.css';
export { useMediaUrl } from './useMediaUrl';
type PreviewStateProps = {
  active?: boolean;
  viewState?: ArtifactViewState;
  onViewStateChange?: (view: ArtifactViewState) => void;
};
const ModelViewer = lazy(() => import('./ModelViewer'));
const PdfDocumentPreview = lazy(() => import('./PdfDocumentPreview'));
const WordDocumentPreview = lazy(() => import('./WordDocumentPreview'));
const CanvasDocumentPreview = lazy(() => import('./CanvasDocumentPreview'));
type CanvasActionProps = {
  readOnly?: boolean;
  openOriginal?: (item: CanvasInput) => void;
  reference?: (items: CanvasItem[], signal: AbortSignal) => Promise<void>;
  refresh?: () => void;
};
export function ImageCanvas({
  url,
  name,
  viewState,
  onViewStateChange,
}: { url: string; name: string } & PreviewStateProps) {
  const [zoom, setZoom] = useState(viewState?.image?.zoom || 1),
    [position, setPosition] = useState({
      x: viewState?.image?.x || 0,
      y: viewState?.image?.y || 0,
    }),
    [size, setSize] = useState('');
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | undefined>(undefined);
  return (
    <div className="image-workspace">
      <div className="media-toolbar">
        <span>{size}</span>
        <label>
          缩放{' '}
          <input
            aria-label="图片缩放"
            type="range"
            min="0.25"
            max="4"
            step="0.05"
            value={zoom}
            onChange={(e) => {
              const value = Number(e.target.value);
              setZoom(value);
              onViewStateChange?.({ image: { zoom: value, ...position } });
            }}
          />
        </label>
        <span>{Math.round(zoom * 100)}%</span>
        <button
          onClick={() => {
            setZoom(1);
            setPosition({ x: 0, y: 0 });
            onViewStateChange?.({ image: { zoom: 1, x: 0, y: 0 } });
          }}
        >
          适应窗口
        </button>
      </div>
      <div
        className="image-canvas"
        aria-label="图片预览"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, ox: position.x, oy: position.y };
        }}
        onPointerMove={(e) => {
          if (drag.current)
            setPosition({
              x: drag.current.ox + e.clientX - drag.current.x,
              y: drag.current.oy + e.clientY - drag.current.y,
            });
        }}
        onPointerUp={() => {
          drag.current = undefined;
          onViewStateChange?.({ image: { zoom, ...position } });
        }}
        onPointerCancel={() => {
          drag.current = undefined;
          onViewStateChange?.({ image: { zoom, ...position } });
        }}
      >
        <img
          draggable={false}
          alt={name}
          src={url}
          onLoad={(e) =>
            setSize(e.currentTarget.naturalWidth + ' × ' + e.currentTarget.naturalHeight)
          }
          style={{ transform: `translate(${position.x}px, ${position.y}px) scale(${zoom})` }}
        />
      </div>
    </div>
  );
}
export function MediaPlayer({
  url,
  kind,
  name,
  active = true,
  viewState,
  onViewStateChange,
}: {
  url: string;
  kind: 'video' | 'audio';
  name: string;
} & PreviewStateProps) {
  const [error, setError] = useState('');
  const media = useRef<HTMLMediaElement | null>(null),
    restored = useRef(false),
    savedAt = useRef(0);
  const savePosition = () => {
    if (restored.current && media.current) {
      savedAt.current = Date.now();
      onViewStateChange?.({ mediaTime: media.current.currentTime });
    }
  };
  const checkpointPosition = () => {
    if (Date.now() - savedAt.current > 10000) savePosition();
  };
  const restorePosition = () => {
    const element = media.current;
    if (element && viewState?.mediaTime)
      element.currentTime = Math.min(
        viewState.mediaTime,
        Number.isFinite(element.duration)
          ? Math.max(0, element.duration - 0.05)
          : viewState.mediaTime,
      );
    restored.current = true;
  };
  useEffect(() => {
    if (!active) media.current?.pause();
  }, [active]);
  useEffect(() => () => media.current?.pause(), []);
  return (
    <div className="media-player">
      {kind === 'video' ? (
        <video
          ref={(element) => {
            media.current = element;
          }}
          aria-label={name}
          src={url}
          controls
          preload="metadata"
          playsInline
          onLoadedMetadata={restorePosition}
          onTimeUpdate={checkpointPosition}
          onSeeked={savePosition}
          onPause={savePosition}
          onError={() => setError('此视频编码无法播放，请导出 H.264 / AAC MP4 后重试。')}
        />
      ) : (
        <audio
          ref={(element) => {
            media.current = element;
          }}
          aria-label={name}
          src={url}
          controls
          preload="metadata"
          onLoadedMetadata={restorePosition}
          onTimeUpdate={checkpointPosition}
          onSeeked={savePosition}
          onPause={savePosition}
          onError={() => setError('音频解码未完成，请检查文件格式。')}
        />
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
function FileBody({
  item,
  readOnly,
  sessionId,
  active = true,
  viewState,
  onViewStateChange,
  openOriginal,
  reference,
  refresh,
}: { item: ProjectArtifact; sessionId?: string } & PreviewStateProps & CanvasActionProps) {
  const { url, error } = useMediaUrl(`/local/artifacts/${item.id}/content`),
    [text, setText] = useState(''),
    [copied, setCopied] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    if (url && item.kind === 'text')
      void fetch(url, { signal: c.signal })
        .then((r) => r.text())
        .then(setText)
        .catch(() => {});
    return () => c.abort();
  }, [url, item.kind]);
  if (error)
    return (
      <p role="alert" className="inline-error">
        {error}
      </p>
    );
  if (!url) return <p className="form-hint">正在读取预览快照…</p>;
  if (item.kind === 'canvas')
    return <Suspense fallback={<p className="form-hint" role="status">正在打开画布…</p>}>
      <CanvasDocumentPreview url={url} item={item} sessionId={sessionId || ''} readOnly={readOnly}
        active={active} openOriginal={openOriginal} reference={reference} refresh={refresh} />
    </Suspense>;
  if (item.kind === 'pdf' || item.kind === 'docx') {
    const Preview = item.kind === 'pdf' ? PdfDocumentPreview : WordDocumentPreview;
    return <Suspense fallback={<p className="form-hint" role="status">正在打开文档…</p>}>
      <Preview url={url} name={item.name} />
    </Suspense>;
  }
  if (item.kind === 'video' || item.kind === 'audio')
    return (
      <MediaPlayer
        url={url}
        kind={item.kind}
        name={item.name}
        active={active}
        viewState={viewState}
        onViewStateChange={onViewStateChange}
      />
    );
  if (item.kind === 'image')
    return (
      <ImageCanvas
        url={url}
        name={item.name}
        viewState={viewState}
        onViewStateChange={onViewStateChange}
      />
    );
  if (item.kind === 'model')
    return (
      <Suspense fallback={<p>正在加载3D查看器…</p>}>
        <ModelViewer url={url} name={item.name} active={active} />
      </Suspense>
    );
  if (/\.(md|markdown)$/i.test(item.name)) return <MarkdownPreview text={text} />;
  return (
    <div className="code-preview-wrap">
      <div className="code-preview-toolbar">
        <span>
          {text ? `${text.split('\n').length} 行 · ${text.length.toLocaleString()} 字符` : '空文件'}
        </span>
        {text && (
          <button
            type="button"
            className="text-button"
            onClick={() => {
              void copyText(text).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              });
            }}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? '已复制' : '复制内容'}
          </button>
        )}
      </div>
      <pre className="project-code-preview">
        <code>{text || '文件内容为空'}</code>
      </pre>
    </div>
  );
}

export function SessionFilePreview({ sessionId, path, version, open, refresh }: {
  sessionId: string; path: string; version: SessionVersion | WorkspaceRef;
  open?: (file: WorkspaceRef) => void; refresh: () => void;
}) {
  const [document, setDocument] = useState<{ file: WorkspaceRef; text: string }>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      // Saved drafts have a stable id and version even if the file was renamed.
      const file = typeof version === 'object' ? version : await resolveSessionFile(sessionId, path, version, signal);
      if (signal.aborted) return;
      if (!file) {
        setError(version === 'current' ? '此会话中找不到该文件。' : '此会话中找不到该文件的第 ' + version + ' 版。');
        return;
      }
      const text = await workspaceText(sessionId, file, signal);
      if (!signal.aborted) setDocument({ file, text });
    }
    void load().catch(() => {
      if (!signal.aborted) setError('暂时无法读取会话文件，请刷新重试。');
    });
    return () => controller.abort();
  }, [sessionId, path, version]);
  return <>
    <div className="preview-file-name">
      {open && <span className="artifact-path" data-tooltip={path}>{path}</span>}
      {document && !open && <span>会话文件 · 第 {document.file.version} 版</span>}
      {document && open && <button className="text-button" onClick={() => open(document.file)}
        data-tooltip="在会话文件中查看版本或另存到项目">
        会话文件 · 第 {document.file.version} 版
      </button>}
      <button className="icon-button" aria-label="更新预览" onClick={refresh}><RefreshCw size={14} /></button>
    </div>
    {error ? <p className="inline-error" role="alert">{error}</p> :
      !document ? <p className="form-hint">正在读取会话文件…</p> :
        /\.(md|markdown)$/i.test(path) ? <MarkdownPreview text={document.text} sessionFile /> :
          <pre className="project-code-preview">{document.text}</pre>}
  </>;
}

function MarkdownPreview({ text, sessionFile }: { text: string; sessionFile?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="preview-document markdown-file">
      <div className="code-preview-toolbar">
        <span>Markdown · {text.length.toLocaleString()} 字符</span>
        <button
          type="button"
          className="text-button"
          onClick={() => {
            void copyText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            });
          }}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? '已复制' : '复制全文'}
        </button>
      </div>
      {text ? <MarkdownContent textOnly={sessionFile}>{text}</MarkdownContent> : <p>文件内容为空</p>}
    </div>
  );
}
function PreviewError({ error, onShowAnswer }: { error: string; onShowAnswer?: () => void }) {
  const missing = /ENOENT|ENOTDIR|不存在|找不到|已删除|已移[动除]/i.test(error);
  const message = missing ? '找不到文件，可能已移动或删除。' : '暂时无法预览文件。';
  if (!onShowAnswer) return <p className="inline-error" role="alert">{missing ? message : error}</p>;
  return (
    <div role="alert">
      <p>{message}</p>
      <button className="text-button" onClick={onShowAnswer}>查看原回答</button>
    </div>
  );
}
function WebPreview({ projectId, path, checkout, resultSessionId, resultRunId, active, readOnly, onShowAnswer }: {
  active:boolean;
  readOnly?: boolean;
  onShowAnswer?: () => void;
  projectId: string; path: string; checkout?: string; resultSessionId?: string; resultRunId?: string;
}) {
  const links=useContext(BrowserLinks);
  const { local } = useWorkspace();
  const [error, setError] = useState('');
  const { preview, open } = useBrowserPreview(local.runtime.previewReplacement === true);
  useEffect(() => {
    let disposed = false;
    void open(projectId, { entry: path, sessionId: checkout, resultSessionId, resultRunId }).catch((e) => {
      if (!disposed) setError(e.message);
    });
    return () => {
      disposed = true;
    };
  }, [projectId, path, open, checkout, resultSessionId, resultRunId]);
  const slots = !readOnly && !checkout && preview && !preview.historicalEntry && <GameAssetSlotsPanel
        compact={!!links}
        projectId={projectId}
        sourceSha256={preview?.sourceSha256}
        onChanged={(asset) => open(projectId, {
          entry: path, sessionId: checkout,
          expectedAsset: local.runtime.previewReplacement ? asset : undefined,
        })}
      />;
  return (
    <div className={links ? 'web-workspace embedded-web' : 'web-workspace'}>
      {preview && !links && <PreviewVideoExport key={preview.url} url={preview.url} />}
      {preview?.historicalEntry && <small>正在预览这次对话保存的网页。项目里的同名文件已更新。</small>}
      {!links && slots}
      {preview && links ? (
        <BrowserPage key={preview.url} entry={path} url={preview.url} active={active}
          onBrowse={(link,external)=>links.browse(link,external,path,resultSessionId?resultRunId:null)}
          onClose={()=>links.close(path)}>
          {slots}
          <PreviewVideoExport url={preview.url} compact />
        </BrowserPage>
      ) : preview ? (
        <iframe
          title={path}
          src={preview.url}
          sandbox="allow-scripts allow-same-origin"
          referrerPolicy="no-referrer"
        />
      ) : error ? (
        <PreviewError error={error} onShowAnswer={onShowAnswer} />
      ) : (
        <p role="status">正在准备隔离网页…</p>
      )}
    </div>
  );
}
export function ArtifactViewer({
  projectId,
  worktree,
  readOnly,
  onShowAnswer,
  sessionId,
  resultRunId,
  path,
  active = true,
  viewState,
  onViewStateChange,
  openOriginal,
  reference,
  refresh,
}: {
  projectId: string; sessionId?: string; resultRunId?: string | null; path: string;
  worktree?: boolean; onShowAnswer?: () => void;
} & PreviewStateProps & CanvasActionProps) {
  const [state, setState] = useState<{ item?: ProjectArtifact; markdown?: string; error?: string }>({});
  const { local, session } = useWorkspace();
  const checkout = worktree || (session?.worktree && session.id === sessionId) ? sessionId : undefined;
  const nativeMarkdown = !!window.lightmaoDesktop?.previewMarkdown &&
    local.runtime.isolation?.available === false && /^[^/\\:]+\.(md|markdown)$/i.test(path);
  const html = isWebDocument(path);
  useEffect(() => {
    let disposed = false;
    setState({});
    if (nativeMarkdown) {
      void previewMarkdown(projectId, path, sessionId)
        .then((markdown) => {
          if (!disposed) setState({ markdown });
        })
        .catch((e) => {
          if (!disposed) setState({ error: e.message });
        });
    } else if (!html)
      void post<ProjectArtifact>(`/local/projects/${projectId}/artifacts`, { path, sessionId })
        .then((item) => {
          if (!disposed) setState({ item });
        })
        .catch((e) => {
          if (!disposed) setState({ error: e.message });
        });
    return () => {
      disposed = true;
    };
  }, [projectId, path, html, nativeMarkdown, sessionId]);
  if (state.markdown !== undefined) return <MarkdownPreview text={state.markdown} />;
  if (html) return <WebPreview active={active} key={projectId + path} projectId={projectId} path={path} checkout={checkout}
    readOnly={readOnly} onShowAnswer={onShowAnswer}
    resultSessionId={!checkout && resultRunId !== null ? sessionId : undefined}
    resultRunId={!checkout && sessionId ? resultRunId ?? undefined : undefined} />;
  if (state.error) return <PreviewError error={state.error} onShowAnswer={onShowAnswer} />;
  return state.item ? (
    <FileBody
      key={state.item.id}
      readOnly={readOnly}
      item={state.item}
      sessionId={sessionId}
      active={active}
      openOriginal={openOriginal}
      reference={reference}
      refresh={refresh}
      viewState={viewState}
      onViewStateChange={onViewStateChange}
    />
  ) : (
    <p className="form-hint">正在创建文件预览快照…</p>
  );
}
