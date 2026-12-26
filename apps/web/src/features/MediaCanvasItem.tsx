import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent,
  type Ref,
} from 'react';
import {
  AlertCircle,
  Crop as CropIcon,
  Download,
  Eraser,
  Expand,
  Film,
  FlipHorizontal2,
  Image,
  Layers2,
  Maximize2,
  Paperclip,
  Play,
  RotateCw,
  SquarePen,
  Sparkles,
  Subtitles,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import {
  defaultImage,
  defaultVideo,
  canvasItemKey,
  displayRatio,
  type CanvasItem,
  type Crop,
  type Frame,
  type ImageEdit,
  type VideoEdit,
} from './media-canvas-state';
import {
  canvasItemFile,
  downloadCanvasBlob,
  drawCanvasImage,
  hasImageEdit,
  useCanvasMedia,
} from './media-canvas-io';
import { CanvasEffectDialog, effectLabels, type CanvasEffect } from './CanvasEffectDialog';
import { CanvasInlineEditor, type InlineTool } from './CanvasInlineEditor';
import type { CanvasGeneration } from './canvas-generation';

export type Corner = 'nw' | 'ne' | 'sw' | 'se';
type Box = { x: number; y: number; w: number; h: number };
const formatSeconds = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
function ImageView({
  url,
  name,
  edit,
  source,
  onSize,
  onError,
}: {
  url: string;
  name: string;
  edit: ImageEdit;
  source?: Ref<HTMLImageElement>;
  onSize?: (w: number, h: number) => void;
  onError?: () => void;
}) {
  const original = useRef<HTMLImageElement | null>(null);
  const output = useRef<HTMLCanvasElement>(null);
  const [loaded, setLoaded] = useState(false);
  const edited = hasImageEdit(edit);
  useEffect(() => {
    if (loaded && edited && original.current && output.current)
      drawCanvasImage(output.current, original.current, edit, 1600);
  }, [edit, loaded, edited]);
  return (
    <>
      <img
        ref={(element) => {
          original.current = element;
          if (typeof source === 'function') source(element);
          else if (source) source.current = element;
        }}
        className={edited ? 'canvas-image-source' : undefined}
        src={url}
        alt={edited ? '' : name}
        draggable={false}
        onError={onError}
        onLoad={(event) => {
          setLoaded(true);
          onSize?.(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight);
        }}
      />
      {edited && <canvas ref={output} role="img" aria-label={name} />}
    </>
  );
}

function VideoView({
  url,
  name,
  edit,
  player,
}: {
  url: string;
  name: string;
  edit?: VideoEdit;
  player: Ref<HTMLVideoElement>;
}) {
  const enforce = (element: HTMLVideoElement, starting: boolean) => {
    if (!edit) return;
    const end = Math.min(edit.end ?? element.duration, element.duration);
    if (element.currentTime < edit.start || (starting && element.currentTime >= end))
      element.currentTime = edit.start;
    else if (element.currentTime >= end && !element.paused) {
      element.pause();
      if (element.currentTime > end) element.currentTime = end;
    }
  };
  return (
    <video
      ref={player}
      aria-label={name}
      src={url}
      controls
      playsInline
      preload="metadata"
      muted={edit?.muted}
      onLoadedMetadata={(event) => enforce(event.currentTarget, true)}
      onPlay={(event) => enforce(event.currentTarget, true)}
      onTimeUpdate={(event) => enforce(event.currentTarget, false)}
    />
  );
}

function MediaDialog({
  item,
  url,
  mode,
  processed,
  duration,
  close,
  apply,
}: {
  item: CanvasItem;
  url: string;
  mode: 'preview' | 'edit';
  processed?: boolean;
  duration: number;
  close: () => void;
  apply: (patch: Partial<CanvasItem>) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const titleId = useId();
  const [image, setImage] = useState(item.image ?? defaultImage);
  const video = item.video ?? defaultVideo;
  const [trim, setTrim] = useState({
    start: String(video.start),
    end: video.end === null ? '' : String(video.end),
    muted: video.muted,
  });
  const [error, setError] = useState('');
  const editing = mode === 'edit';
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (item.kind === 'image') {
      if (image.crop.left + image.crop.right > 95 || image.crop.top + image.crop.bottom > 95) {
        setError('每个方向合计最多裁去 95%，请保留至少 5% 的画面。');
        return;
      }
      apply({ image });
    } else {
      const start = Number(trim.start),
        end = trim.end === '' ? duration : Number(trim.end);
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end > duration ||
        end - start < 0.0999
      ) {
        setError('请在视频时长内选择起止时间，至少保留 0.1 秒。');
        return;
      }
      apply({ video: { ...video, start, end: trim.end === '' ? null : end, muted: trim.muted } });
    }
    close();
  };
  const setCrop = (key: keyof Crop, value: number) =>
    setImage((old) => ({ ...old, crop: { ...old.crop, [key]: value } }));
  const cropValid =
    image.crop.left + image.crop.right <= 95 && image.crop.top + image.crop.bottom <= 95;
  return (
    <dialog
      ref={dialog}
      className="canvas-dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <form onSubmit={submit}>
        <header>
          <div>
            <small>
              {editing ? (item.kind === 'image' ? '图片编辑' : '视频编辑') : '素材预览'}
            </small>
            <h2 id={titleId} data-tooltip={item.name}>
              {item.name}
            </h2>
          </div>
          <button type="button" className="canvas-icon" aria-label="关闭素材窗口" onClick={close}>
            <X size={17} />
          </button>
        </header>
        <div className="canvas-dialog-media">
          {item.kind === 'image' ? (
            <ImageView
              url={url}
              name={item.name}
              edit={cropValid ? image : { ...image, crop: defaultImage.crop }}
            />
          ) : (
            <VideoView
              url={url}
              name={item.name}
              edit={editing || processed ? undefined : video}
              player={player}
            />
          )}
        </div>
        {editing && (
          <>
            {item.kind === 'image' ? (
              <div className="canvas-inspector">
                <div className="canvas-inspector-actions">
                  <button
                    type="button"
                    onClick={() => setImage((old) => ({ ...old, turns: (old.turns + 1) % 4 }))}
                  >
                    <RotateCw size={15} /> 顺时针旋转
                  </button>
                  <button
                    type="button"
                    aria-pressed={image.flip}
                    onClick={() => setImage((old) => ({ ...old, flip: !old.flip }))}
                  >
                    <FlipHorizontal2 size={15} /> 水平翻转
                  </button>
                  <button type="button" onClick={() => setImage(defaultImage)}>
                    重置
                  </button>
                </div>
                <fieldset>
                  <legend>裁剪 · 按原图边缘的百分比</legend>
                  <div className="canvas-crop-fields">
                    {(
                      [
                        ['left', '左'],
                        ['top', '上'],
                        ['right', '右'],
                        ['bottom', '下'],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key}>
                        {label}{' '}
                        <input
                          type="number"
                          min="0"
                          max="95"
                          value={image.crop[key]}
                          onChange={(event) =>
                            setCrop(key, Math.max(0, Math.min(95, Number(event.target.value))))
                          }
                        />{' '}
                        %
                      </label>
                    ))}
                  </div>
                </fieldset>
              </div>
            ) : (
              <div className="canvas-inspector">
                <fieldset>
                  <legend>片段范围（秒） · 原片 {duration.toFixed(2)} 秒</legend>
                  <div className="canvas-trim-fields">
                    {(['start', 'end'] as const).map((key) => (
                      <div key={key}>
                        <label>
                          {key === 'start' ? '起点' : '终点'}
                          <input
                            type="number"
                            min={0}
                            max={duration}
                            step="any"
                            value={trim[key]}
                            placeholder={key === 'end' ? '视频末尾' : '0'}
                            onChange={(event) =>
                              setTrim((old) => ({ ...old, [key]: event.target.value }))
                            }
                          />
                        </label>
                        <button
                          type="button"
                          aria-label={
                            key === 'start' ? '用当前播放位置作为起点' : '用当前播放位置作为终点'
                          }
                          onClick={() => {
                            if (player.current)
                              setTrim((old) => ({
                                ...old,
                                [key]: String(
                                  Math.min(
                                    duration,
                                    Math.round(player.current!.currentTime * 100) / 100,
                                  ),
                                ),
                              }));
                          }}
                        >
                          当前
                        </button>
                      </div>
                    ))}
                  </div>
                </fieldset>
                <label className="canvas-mute">
                  <input
                    type="checkbox"
                    checked={trim.muted}
                    onChange={(event) =>
                      setTrim((old) => ({ ...old, muted: event.target.checked }))
                    }
                  />{' '}
                  静音
                </label>
              </div>
            )}
            {error && (
              <p className="canvas-dialog-error" role="alert">
                {error}
              </p>
            )}
            <footer>
              <span>应用到画布，保留原文件</span>
              <button type="submit" className="canvas-primary">
                应用编辑
              </button>
            </footer>
          </>
        )}
        {!editing && item.kind === 'video' && video.end !== null && (
          <footer>
            <span>
              片段：{video.start.toFixed(2)}–{video.end.toFixed(2)} 秒
              {video.muted ? ' · 已静音' : ''}
            </span>
          </footer>
        )}
      </form>
    </dialog>
  );
}

export function MediaCanvasItem({
  item,
  projectId,
  sessionId,
  box,
  viewport,
  active,
  readOnly,
  selected,
  single,
  moving,
  busy,
  focus,
  pointerDown,
  resize,
  update,
  measure,
  split,
  reference,
  remove,
  openOriginal,
  notice,
  ungroup,
  startGeneration,
  aiEnabled,
  multipleReferences,
}: {
  item: CanvasItem;
  projectId: string;
  sessionId: string;
  box: Box;
  viewport: { w: number; h: number };
  active: boolean;
  readOnly?: boolean;
  selected: boolean;
  single: boolean;
  moving: boolean;
  busy: boolean;
  focus: (id: string) => void;
  pointerDown: (event: PointerEvent, item: CanvasItem) => void;
  resize: (event: PointerEvent, frame: Frame, id: string, corner: Corner) => void;
  update: (patch: Partial<CanvasItem>) => void;
  measure: (w: number, h: number) => void;
  split: (image: ImageEdit) => void;
  reference: () => void;
  remove: () => void;
  openOriginal?: () => void;
  notice: (message: string) => void;
  ungroup?: () => void;
  startGeneration: (job: CanvasGeneration) => boolean;
  aiEnabled: boolean;
  multipleReferences: boolean;
}) {
  const near =
    viewport.w > 0 &&
    box.x + box.w > -100 &&
    box.x < viewport.w + 100 &&
    box.y + box.h > -100 &&
    box.y < viewport.h + 100;
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (active && near) setSeen(true);
  }, [active, near]);
  const media = useCanvasMedia(item, sessionId, projectId, seen || (active && selected));
  const id = canvasItemKey(item);
  const [mode, setMode] = useState<'preview' | 'edit'>();
  const [effect, setEffect] = useState<CanvasEffect>();
  const [inline, setInline] = useState<InlineTool>();
  const [playingInline, setPlayingInline] = useState(false);
  const [processed, setProcessed] = useState<{ key: string; url: string; file: File }>();
  const [size, setSize] = useState<{ w: number; h: number; duration: number }>();
  const [decodeError, setDecodeError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [rendering, setRendering] = useState(false);
  const imageSource = useRef<HTMLImageElement | null>(null);
  const videoSource = useRef<HTMLVideoElement>(null);
  const inlineAllowed = useRef(false);
  inlineAllowed.current = active && selected && single;
  const exportRequest = useRef<AbortController | null>(null);
  const videoEdit = item.video ?? defaultVideo;
  const effectsEnabled = !!(videoEdit.sharpen || videoEdit.subtitles);
  const videoKey = JSON.stringify([media.url, videoEdit]);
  const output = processed?.key === videoKey ? processed : undefined;
  const videoUrl = output?.url ?? media.url;
  const playbackEdit = output ? defaultVideo : videoEdit;
  useEffect(() => {
    if (!active) { setMode(undefined); setEffect(undefined); }
    if (!active || !selected || !single) {
      videoSource.current?.pause();
      setPlayingInline(false);
    }
  }, [active, selected, single]);
  useEffect(() => {
    if (!active || !selected || !single || moving || readOnly) setInline(undefined);
  }, [active, selected, single, moving, readOnly]);
  useEffect(() => () => exportRequest.current?.abort(), []);
  useEffect(() => () => { if (processed) URL.revokeObjectURL(processed.url); }, [processed]);
  useEffect(() => {
    if (playingInline && output) void videoSource.current?.play().catch(() => {});
  }, [playingInline, output?.url]);
  useEffect(() => {
    const source = videoSource.current;
    if (source && !output && source.readyState >= 1)
      source.currentTime = Math.min(videoEdit.start, source.duration || 0);
    if (effectsEnabled && !output) {
      source?.pause();
      setPlayingInline(false);
    }
  }, [videoKey, output?.url]);
  const mediaError = media.error || decodeError;
  const ready = !!media.url && !!size && !mediaError;
  const canEdit =
    ready && (item.kind === 'image' || (Number.isFinite(size.duration) && size.duration >= 0.1));
  const enforce = (player: HTMLVideoElement, start: boolean) => {
    const end = Math.min(playbackEdit.end ?? player.duration, player.duration);
    if (player.currentTime < playbackEdit.start || (start && player.currentTime >= end))
      player.currentTime = playbackEdit.start;
    else if (player.currentTime >= end && !player.paused) {
      player.pause();
      if (player.currentTime > end) player.currentTime = end;
    }
  };
  const playInline = async () => {
    if (!size || !media.blob || !videoSource.current || exportRequest.current) return;
    if (!effectsEnabled || output) {
      setPlayingInline(true);
      videoSource.current.muted = playbackEdit.muted;
      void videoSource.current.play().catch(() => {});
      return;
    }
    const controller = new AbortController();
    exportRequest.current = controller;
    setRendering(true);
    try {
      const file = await canvasItemFile(item, sessionId, projectId, controller.signal, media.blob, size.duration);
      controller.signal.throwIfAborted();
      setProcessed({ key: videoKey, url: URL.createObjectURL(file), file });
      if (inlineAllowed.current) setPlayingInline(true);
    } catch (error) {
      if (!controller.signal.aborted)
        notice(error instanceof Error ? error.message : '无法处理视频。');
    } finally {
      exportRequest.current = null;
      if (!controller.signal.aborted) setRendering(false);
    }
  };
  const exportMedia = async () => {
    if (!media.blob || !size || exportRequest.current) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(true);
    try {
      const file = output?.file ?? await canvasItemFile(
        item, sessionId, projectId, controller.signal, media.blob, size.duration, imageSource.current ?? undefined,
      );
      if (controller.signal.aborted) return;
      downloadCanvasBlob(file, file.name);
      notice('已开始下载素材。');
    } catch (error) {
      if (!controller.signal.aborted)
        notice(error instanceof Error ? error.message : '无法导出素材。');
    } finally {
      exportRequest.current = null;
      if (!controller.signal.aborted) setExporting(false);
    }
  };
  const dimensions = size && `${size.w} × ${size.h}`;
  return (
    <>
      <div
        className={`canvas-object${selected ? ' is-selected' : ''}`}
        data-canvas-item={id}
        style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
      >
        {box.w > 50 && (
          <div className="canvas-object-label" aria-hidden="true" onPointerDown={(event) => pointerDown(event, item)}>
            {item.kind === 'image' ? <Image size={12} /> : <Film size={12} />}
            <span>{item.name}</span>
            {box.w > 125 && dimensions && <small>{dimensions}</small>}
          </div>
        )}
        <div className={`canvas-object-media is-${item.kind}${playingInline && single && selected && !moving ? ' has-player' : ''}`}>
        <button
          type="button"
          className="canvas-object-target"
          aria-label={`选择 ${item.name}`}
          aria-pressed={selected}
          data-tooltip={item.name}
          onPointerDown={(event) => pointerDown(event, item)}
          onClick={(event) => { if (event.detail === 0) focus(id); }}
          onDoubleClick={() => {
            if (ready && !moving) setMode('preview');
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && selected && ready) {
              event.preventDefault();
              setMode('preview');
            }
          }}
        />
          {media.url &&
            !mediaError &&
            (item.kind === 'image' ? (
              <ImageView
                key={media.url}
                url={media.url}
                name={item.name}
                source={imageSource}
                edit={item.image ?? defaultImage}
                onSize={(w, h) => { setSize({ w, h, duration: 0 }); measure(w, h); }}
                onError={() => setDecodeError('无法解码此图片')}
              />
            ) : (
              <video
                ref={videoSource}
                src={videoUrl}
                muted={!playingInline || playbackEdit.muted}
                controls={playingInline && selected && single && !moving}
                playsInline
                preload="auto"
                aria-label={`画布视频 ${item.name}`}
                aria-hidden={!(playingInline && single && selected)}
                onLoadedMetadata={(event) => {
                  const el = event.currentTarget;
                  if (!output) {
                    setSize({ w: el.videoWidth, h: el.videoHeight, duration: el.duration });
                    measure(el.videoWidth, el.videoHeight);
                  }
                  enforce(el, true);
                }}
                onPlay={(event) => enforce(event.currentTarget, true)}
                onTimeUpdate={(event) => enforce(event.currentTarget, false)}
                onError={() => setDecodeError('当前编码无法预览，请试用 MP4 或 WebM')}
              />
            ))}
          {mediaError ? (
            <span className="canvas-media-status" data-tooltip={mediaError}>
              <AlertCircle size={16} /> 素材无法预览
            </span>
          ) : !media.url ? (
            <span className="canvas-media-status">
              {item.kind === 'image' ? <Image size={22} /> : <Film size={22} />}
              {active && near && box.w > 100 && <small>载入中…</small>}
            </span>
          ) : (
            item.kind === 'video' &&
            !playingInline && box.w > 40 && (
              single && selected && !moving ? (
                <button type="button" className="canvas-play-mark can-play"
                  aria-label={effectsEnabled ? '播放处理后视频' : '在画布播放'}
                  data-tooltip={effectsEnabled ? '播放处理后视频' : '在画布播放'} disabled={!canEdit || rendering}
                  onClick={() => void playInline()}>
                  {rendering ? <span className="canvas-progress" /> : <Play size={15} fill="currentColor" />}
                </button>
              ) : <span className="canvas-play-mark" aria-hidden="true"><Play size={15} fill="currentColor" /></span>
            )
          )}
          {item.kind === 'video' && !playingInline && !!size && Number.isFinite(size.duration) && box.w > 70 &&
            <small className="canvas-video-duration">{formatSeconds(size.duration)}</small>}
        </div>
        {!readOnly && selected && single &&
          (['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
            <span
              key={corner}
              className={`canvas-handle ${corner}`}
              aria-hidden="true"
              onPointerDown={(event) => resize(event, item.frame, id, corner)}
            />
          ))}
      </div>
      {active && inline && selected && single && !moving && ready && !readOnly &&
        <CanvasInlineEditor key={inline} item={item} tool={inline} box={box} viewport={viewport}
          close={() => setInline(undefined)} applyCrop={(crop) => update({ image: { ...(item.image ?? defaultImage), crop } })}
          generate={startGeneration} enabled={aiEnabled} multipleReferences={multipleReferences} />}
      {active && !inline &&
        selected &&
        single &&
        !moving &&
        near &&
        box.x + box.w > 0 &&
        box.x < viewport.w &&
        box.y + box.h > 0 &&
        box.y < viewport.h && (
          <div
            className="canvas-selection-tools"
            role="toolbar"
            aria-label="已选素材工具"
            style={
              {
                '--canvas-anchor-x': `${box.x + box.w / 2}px`,
                '--canvas-anchor-y': `${box.y}px`,
                '--canvas-anchor-bottom': `${box.y + box.h}px`,
              } as React.CSSProperties
            }
            data-below={box.y < 78 && box.y + box.h < viewport.h - 102}
          >
            {!readOnly && item.kind === 'image' && !mediaError && (
              <button className="canvas-edit-button" disabled={!canEdit || busy}
                onClick={() => setInline('edit')}><SquarePen size={15} /> 快速编辑</button>
            )}
            {!readOnly && item.kind === 'image' && (
              ([['layers', Layers2], ['background', Image], ['erase', Eraser],
                ['expand', Maximize2], ['sharpen', Sparkles]] as const).map(([name, Icon]) =>
                <button key={name} className="canvas-effect-action" disabled={!canEdit || busy}
                  onClick={() => setEffect(name)}><Icon size={14} /> {effectLabels[name]}</button>)
            )}
            {!readOnly && item.kind === 'image' && <>
              <button className="canvas-effect-action" disabled={!canEdit || busy} onClick={() => setInline('crop')}>
                <CropIcon size={14} /> 裁剪</button>
              <button className="canvas-effect-action" disabled={!canEdit || busy} onClick={() => setInline('expand')}
                data-tooltip="在画布框出范围，由图片模型补绘边缘">
                <Maximize2 size={14} /> 智能扩图</button>
            </>}
            {!readOnly && item.kind === 'video' && <>
              <button className="canvas-effect-action" disabled={!canEdit || busy || rendering}
                data-tooltip="本机放大与锐化"
                aria-pressed={!!videoEdit.sharpen} onClick={() => {
                  update({ video: { ...videoEdit, sharpen: !videoEdit.sharpen } });
                  notice(videoEdit.sharpen ? '已取消视频锐化。' : '已应用视频锐化，播放可查看处理结果。');
                }}><Sparkles size={14} /> 变清晰</button>
              <button className="canvas-effect-action" disabled={!canEdit || busy || rendering}
                data-tooltip="框选字幕位置并擦除，复杂背景可能留下痕迹"
                aria-pressed={!!videoEdit.subtitles} onClick={() => { videoSource.current?.pause(); setEffect('subtitles'); }}>
                <Subtitles size={14} /> 去字幕</button>
              <button className="canvas-effect-action" disabled={!canEdit || busy || rendering}
                onClick={() => { videoSource.current?.pause(); setInline('extend'); }}
                data-tooltip="以原视频末帧为首帧生成续片，并与原片合并">
                <Video size={14} /> 视频延长</button>
            </>}
            {!readOnly && <button className="canvas-effect-action" disabled={!ready || busy || rendering} onClick={reference}>
              <Paperclip size={14} /> 引用</button>}
            {mediaError ? (
              <button
                data-tooltip={mediaError}
                onClick={() => {
                  setSize(undefined);
                  setDecodeError('');
                  media.retry();
                }}
              >
                重新载入
              </button>
            ) : !readOnly && (
              <>{item.kind === 'video' && <button
                className="canvas-edit-button"
                disabled={!canEdit || busy || rendering}
                onClick={() => {
                  videoSource.current?.pause();
                  setMode('edit');
                }}
              >
                <SquarePen size={15} /> 剪辑
              </button>}
              {item.kind === 'image' && <button className="canvas-icon" data-tooltip="旋转、翻转和精确裁边"
                aria-label="变换图片" onClick={() => setMode('edit')} disabled={!canEdit || busy}>
                <RotateCw size={14} /></button>}</>
            )}
            <button className="canvas-icon" aria-label="预览素材" data-tooltip="预览素材" disabled={!ready}
              onClick={() => { videoSource.current?.pause(); setMode('preview'); }}><Expand size={15} /></button>
            {openOriginal && (
              <button
                className="canvas-original"
                data-tooltip="在文件标签中打开原文件"
                onClick={openOriginal}
              >
                原文件
              </button>
            )}
            {!readOnly && ungroup && <button className="canvas-icon" onClick={ungroup}>取消编组</button>}
            {!readOnly && <><button
              className="canvas-icon"
              aria-label="导出素材"
              data-tooltip={exporting ? '正在导出…' : '导出素材'}
              disabled={!canEdit || exporting || rendering || busy}
              onClick={() => void exportMedia()}
            >
              {exporting ? <span className="canvas-progress" /> : <Download size={15} />}
            </button>
            <button
              className="canvas-icon canvas-remove"
              aria-label="从画布移除"
              data-tooltip="从画布移除"
              onClick={remove}
            >
              <Trash2 size={15} />
            </button></>}
          </div>
        )}
      {active && mode && media.url && size && (
        <MediaDialog
          item={item}
          url={mode === 'preview' ? videoUrl ?? media.url : media.url}
          processed={mode === 'preview' && !!output}
          mode={mode}
          duration={size.duration}
          close={() => setMode(undefined)}
          apply={update}
        />
      )}
      {active && effect && media.url && size &&
        <CanvasEffectDialog key={effect} item={item} effect={effect} url={media.url} ratio={displayRatio(item)}
          close={() => setEffect(undefined)} apply={update} split={split} />}
    </>
  );
}
