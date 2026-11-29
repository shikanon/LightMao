import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { X } from 'lucide-react';
import { drawCanvasImage } from './media-canvas-io';
import { defaultImage, defaultVideo, normalizeRegion, type CanvasItem, type ImageEdit, type MediaRegion } from './media-canvas-state';

export type CanvasEffect = 'layers' | 'background' | 'erase' | 'expand' | 'sharpen' | 'subtitles';
export const effectLabels: Record<CanvasEffect, string> = {
  layers: '分图层', background: '去背景', erase: '消除', expand: '扩图', sharpen: '变清晰', subtitles: '去字幕',
};

const defaultRegion: MediaRegion = { x: 0.28, y: 0.35, w: 0.44, h: 0.28 };
const subtitleBand: MediaRegion = { x: 0.08, y: 0.74, w: 0.84, h: 0.18 };

export function CanvasEffectDialog({ item, effect, url, close, apply, split, ratio }: {
  item: CanvasItem; effect: CanvasEffect; url: string; close: () => void;
  apply: (patch: Partial<CanvasItem>) => void; split: (image: ImageEdit) => void; ratio: number;
}) {
  const dialog = useRef<HTMLDialogElement>(null), id = useId();
  const source = useRef<HTMLImageElement>(null), target = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; id: number }>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [showResult, setShowResult] = useState(effect !== 'erase' && effect !== 'subtitles');
  const [layer, setLayer] = useState<'subject' | 'background'>('subject');
  const original = item.image ?? defaultImage;
  const [tolerance, setTolerance] = useState(original.background?.tolerance ?? 45);
  const [expansion, setExpansion] = useState(Math.round((original.expand ?? 0.2) * 100));
  const [region, setRegion] = useState<MediaRegion>(
    effect === 'subtitles' ? item.video?.subtitles ?? subtitleBand : original.erase ?? defaultRegion,
  );
  const marking = effect === 'erase' || effect === 'subtitles';
  const edit: ImageEdit = {
    ...original,
    ...(effect === 'layers' || effect === 'background'
      ? { background: { tolerance, layer: effect === 'layers' ? layer : 'subject' } } : {}),
    ...(effect === 'erase' ? { erase: region } : {}),
    ...(effect === 'expand' ? { expand: expansion / 100 } : {}),
    ...(effect === 'sharpen' ? { sharpen: true } : {}),
  };
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  useEffect(() => {
    if (!loaded || !source.current || !target.current) return;
    const preview = showResult ? edit : effect === 'erase'
      ? { ...original, erase: undefined, expand: undefined }
      : original;
    drawCanvasImage(target.current, source.current, preview, 900);
  }, [loaded, effect, original, tolerance, expansion, region, showResult, layer]);
  const changeRegion = (patch: Partial<MediaRegion>) =>
    setRegion((current) => normalizeRegion({ ...current, ...patch }) ?? current);
  const point = (event: PointerEvent) => {
    const bounds = overlay.current!.getBoundingClientRect();
    return { x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height };
  };
  const hint = {
    layers: '按边缘的颜色分出主体和背景，应用后两层可以分别移动。适合背景颜色较均匀的图片。',
    background: '把与边缘颜色相近的区域变成透明。调整容差可保留更多细节。',
    erase: '框选要消除的区域，使用四周像素补齐。适合小物件和平坦背景。',
    expand: '用画面的边缘补出四周，扩大图片尺寸，并保持宽高比。',
    sharpen: '锐化边缘并提高像素尺寸，适合轻微模糊的图片。',
    subtitles: '框选烧录字幕所在的区域。应用后用该区域附近的画面覆盖字幕，画面复杂时可能留下痕迹。',
  }[effect];
  return <dialog ref={dialog} className="canvas-dialog canvas-effect-dialog" aria-labelledby={id}
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (effect === 'layers') split(edit);
      else if (effect === 'subtitles') apply({ video: { ...(item.video ?? defaultVideo), subtitles: region } });
      else apply({ image: edit });
      close();
    }}>
      <header>
        <div><small>{item.name}</small><h2 id={id}>{effectLabels[effect]}</h2></div>
        <button className="canvas-icon" type="button" aria-label="关闭" onClick={close}><X size={17} /></button>
      </header>
      <div className="canvas-effect-media">
        <div className="canvas-effect-picture" style={effect === 'subtitles' ? { aspectRatio: ratio } : undefined}>
          {effect === 'subtitles'
            ? <video src={url} muted playsInline preload="auto"
                onLoadedMetadata={(event) => { event.currentTarget.currentTime = Math.min(item.video?.start || 0, event.currentTarget.duration); }} />
            : <><img src={url} ref={source} className="canvas-image-source" alt="" onLoad={() => setLoaded(true)} />
                <canvas ref={target} role="img" aria-label={showResult ? '处理预览' : '选区预览'} /></>}
          {marking && !showResult && (
            <div className="canvas-region-overlay" ref={overlay}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { ...point(event), id: event.pointerId };
              }}
              onPointerMove={(event) => {
                const start = drag.current;
                if (!start || start.id !== event.pointerId) return;
                const end = point(event);
                changeRegion({ x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
                  w: Math.abs(end.x - start.x), h: Math.abs(end.y - start.y) });
              }}
              onPointerUp={() => { drag.current = undefined; }} onPointerCancel={() => { drag.current = undefined; }}>
              <div className="canvas-region-box" style={{
                left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.w * 100}%`, height: `${region.h * 100}%`,
              }} />
            </div>
          )}
        </div>
      </div>
      <div className="canvas-inspector canvas-effect-options">
        <p>{hint}</p>
        {(effect === 'layers' || effect === 'background') &&
          <label>边缘颜色容差 <input type="range" min="5" max="150" value={tolerance}
            onChange={(event) => setTolerance(Number(event.target.value))} /><output>{tolerance}</output></label>}
        {effect === 'layers' && <div className="canvas-inspector-actions">
          <button type="button" aria-pressed={layer === 'subject'} onClick={() => setLayer('subject')}>主体预览</button>
          <button type="button" aria-pressed={layer === 'background'} onClick={() => setLayer('background')}>背景预览</button>
        </div>}
        {effect === 'expand' &&
          <label>每侧扩展 <input type="range" min="5" max="50" value={expansion}
            onChange={(event) => setExpansion(Number(event.target.value))} /><output>{expansion}%</output></label>}
        {marking && <div className="canvas-crop-fields">
          {([['x', '左边距'], ['y', '上边距'], ['w', '宽度'], ['h', '高度']] as const).map(([key, label]) =>
            <label key={key}>{label} <input type="number" min="1" max="98" value={Math.round(region[key] * 100)}
              onChange={(event) => changeRegion({ [key]: Number(event.target.value) / 100 })} /> %</label>)}
        </div>}
      </div>
      <footer>
        {effect !== 'subtitles'
          ? <button type="button" className="canvas-secondary" onClick={() => setShowResult((value) => !value)}>
            {showResult ? (marking ? '重新框选' : '查看原画面') : '预览效果'}
          </button> : item.video?.subtitles
            ? <button type="button" className="canvas-secondary" onClick={() => {
              apply({ video: { ...(item.video ?? defaultVideo), subtitles: undefined } });
              close();
            }}>清除去字幕</button>
            : <span>应用后可在画布播放处理结果</span>}
        <button type="submit" className="canvas-primary">{effect === 'layers' ? '拆分为两层' : '应用编辑'}</button>
      </footer>
    </form>
  </dialog>;
}
