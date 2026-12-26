import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { ArrowUp, Mic, Pencil, Plus, Scan, X } from 'lucide-react';
import type { CanvasGeneration, CanvasPoint } from './canvas-generation';
import { clamp, defaultImage, type CanvasItem, type Crop, type Frame, type MediaRegion } from './media-canvas-state';

export type InlineTool = 'edit' | 'crop' | 'expand' | 'extend';
const full = { x: 0, y: 0, w: 1, h: 1 };
const ratios = [['自由', 0], ['原比例', -1], ['1:1', 1], ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3]] as const;
const toolName = { crop: '裁剪', edit: '快速编辑', expand: '扩图', extend: '视频延长' } as const;

function cropPatch(item: CanvasItem, region: MediaRegion): Crop | undefined {
  const current = item.image ?? defaultImage;
  const points = [[region.x, region.y], [region.x + region.w, region.y + region.h]].map(([x, y]) => {
    if (current.flip) x = 1 - x;
    switch (current.turns % 4) {
      case 1: [x, y] = [y, 1 - x]; break;
      case 2: [x, y] = [1 - x, 1 - y]; break;
      case 3: [x, y] = [1 - y, x]; break;
    }
    return [x, y];
  });
  const [a, b] = points;
  const horizontal = 100 - current.crop.left - current.crop.right;
  const vertical = 100 - current.crop.top - current.crop.bottom;
  const crop = {
    left: current.crop.left + horizontal * Math.min(a[0], b[0]),
    right: current.crop.right + horizontal * (1 - Math.max(a[0], b[0])),
    top: current.crop.top + vertical * Math.min(a[1], b[1]),
    bottom: current.crop.bottom + vertical * (1 - Math.max(a[1], b[1])),
  };
  return crop.left + crop.right <= 95 && crop.top + crop.bottom <= 95 ? crop : undefined;
}

type Recognition = {
  lang: string;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
};
const speech = () => {
  const scope = window as Window & { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return scope.SpeechRecognition || scope.webkitSpeechRecognition;
};
export function CanvasInlineEditor({ item, tool, box, viewport, close, applyCrop, generate,
  multipleReferences, enabled }: {
  item: CanvasItem; tool: InlineTool; box: Frame; viewport: { w: number; h: number };
  close: () => void; applyCrop: (crop: Crop) => void; generate: (job: CanvasGeneration) => boolean;
  multipleReferences: boolean; enabled: boolean;
}) {
  const [prompt, setPrompt] = useState('');
  const [references, setReferences] = useState<File[]>([]);
  const [method, setMethod] = useState<'box' | 'brush'>('box');
  const [region, setRegion] = useState<MediaRegion>(full);
  const [hasBox, setHasBox] = useState(false);
  const [strokes, setStrokes] = useState<CanvasPoint[][]>([]);
  const [ratio, setRatio] = useState(0);
  const [margin, setMargin] = useState(0.2);
  const [duration, setDuration] = useState(4);
  const [error, setError] = useState('');
  const [listening, setListening] = useState(false);
  const [recognition] = useState(speech);
  const mic = useRef<Recognition>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const drag = useRef<{ pointer: number; from: CanvasPoint }>(undefined);
  const id = useId();
  useEffect(() => () => {
    if (mic.current) {
      mic.current.onresult = null;
      mic.current.onend = null;
      mic.current.onerror = null;
      mic.current.abort();
    }
  }, []);
  const startVoice = () => {
    if (!recognition) return;
    if (listening) { mic.current?.stop(); return; }
    try {
      const instance = new recognition();
      mic.current = instance;
      instance.lang = 'zh-CN';
      instance.onresult = ({ results }) => {
        const text = results[0]?.[0]?.transcript;
        if (text) setPrompt((value) => `${value}${value ? ' ' : ''}${text}`.slice(0, 5000));
      };
      instance.onerror = () => setError('无法使用语音输入，请检查麦克风权限或直接输入文字。');
      instance.onend = () => setListening(false);
      instance.start();
      setListening(true);
    } catch { setError('无法启动语音输入。'); }
  };
  const ratioValue = ratio < 0 ? 1 : ratio * box.h / box.w;
  const rectWithin = (x: number, y: number, w: number, h: number): MediaRegion => {
    if (!ratioValue) return { x, y, w, h };
    const width = Math.min(w, h * ratioValue);
    const height = width / ratioValue;
    return { x: x + (w - width) / 2, y: y + (h - height) / 2, w: width, h: height };
  };
  const point = (event: PointerEvent<HTMLElement>): CanvasPoint => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((event.clientY - rect.top) / rect.height, 0, 1) };
  };
  const visible = { left: box.x, top: box.y, width: box.w, height: box.h };
  const bounds = { left: box.x - box.w * margin, top: box.y - box.h * margin,
    width: box.w * (1 + 2 * margin), height: box.h * (1 + 2 * margin) };
  const anchor = {
    '--canvas-anchor-x': `${clamp(box.x + box.w / 2, 0, viewport.w)}px`,
    '--canvas-anchor-y': `${box.y}px`,
    '--canvas-anchor-bottom': `${box.y + box.h}px`,
  } as CSSProperties;
  const submit = () => {
    setError('');
    if (tool === 'crop') {
      const crop = cropPatch(item, region);
      if (!crop) { setError('选区过小，请保留至少 5% 的原始画幅。'); return; }
      applyCrop(crop);
      close();
      return;
    }
    if (!enabled) { setError('请先配置并启用对应的图片或视频生成模型。'); return; }
    if (tool === 'edit' && !prompt.trim()) { setError('请描述你要修改的内容。'); return; }
    const job: CanvasGeneration = tool === 'extend' ? { type: tool, prompt: prompt.trim(), duration }
      : tool === 'expand' ? { type: tool, margin }
      : { type: tool, prompt: prompt.trim(), references, mask: { region: hasBox ? region : undefined, strokes } };
    if (generate(job)) close();
  };
  return <>
    {(tool === 'edit' || tool === 'crop') && <div className={`canvas-inline-surface is-${tool}`} style={visible}
      aria-hidden="true"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const from = point(event);
        drag.current = { from, pointer: event.pointerId };
        if (tool === 'edit' && method === 'brush') setStrokes((old) => [...old.slice(-23), [from]]);
      }}
      onPointerMove={(event) => {
        if (!drag.current || drag.current.pointer !== event.pointerId) return;
        const to = point(event), from = drag.current.from;
        if (tool === 'edit' && method === 'brush') {
          setStrokes((old) => {
            const last = old.at(-1);
            if (!last || last.length >= 220 || Math.hypot(last.at(-1)!.x - to.x, last.at(-1)!.y - to.y) < 0.004) return old;
            return [...old.slice(0, -1), [...last, to]];
          });
          return;
        }
        const w = Math.abs(to.x - from.x), h = Math.abs(to.y - from.y);
        if (w < 0.04 || h < 0.04) return;
        setRegion(rectWithin(Math.min(from.x, to.x), Math.min(from.y, to.y), w, h));
        setHasBox(true);
      }}
      onPointerUp={() => { drag.current = undefined; }} onPointerCancel={() => { drag.current = undefined; }}>
      {(tool === 'crop' || hasBox) && <div className="canvas-inline-selection" style={{
        left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.w * 100}%`, height: `${region.h * 100}%`,
      }} />}
      {!!strokes.length && <svg viewBox="0 0 1000 1000" preserveAspectRatio="none">
        {strokes.map((line, index) => <polyline key={index} points={line.map(({ x, y }) => `${x * 1000},${y * 1000}`).join(' ')} />)}
      </svg>}
    </div>}
    {tool === 'expand' && <div className="canvas-expansion-frame" style={bounds}>
      <button type="button" aria-label="拖动扩图边框" onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, from: { x: event.clientX, y: event.clientY } };
        event.currentTarget.dataset.margin = String(margin);
      }} onPointerMove={(event) => {
        if (drag.current?.pointer !== event.pointerId) return;
        const start = Number(event.currentTarget.dataset.margin);
        setMargin(clamp(start + ((event.clientX - drag.current.from.x) / box.w +
          (event.clientY - drag.current.from.y) / box.h) / 2, 0.05, 0.5));
      }} onPointerUp={() => { drag.current = undefined; }} onPointerCancel={() => { drag.current = undefined; }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            setMargin((value) => clamp(value + (event.key === 'ArrowRight' ? 0.05 : -0.05), 0.05, 0.5));
          }
        }} />
    </div>}
    <div className="canvas-selection-tools canvas-inline-tools" role="toolbar" aria-label={toolName[tool]} style={anchor}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
      <button className="canvas-icon" type="button" aria-label="退出原位编辑" onClick={close}><X size={15} /></button>
      <strong>{toolName[tool]}</strong>
      {tool === 'crop' && <label>比例 <select aria-label="裁剪比例" value={ratio} onChange={(event) => {
        const next = Number(event.target.value);
        setRatio(next);
        const relative = next < 0 ? 1 : next * box.h / box.w;
        const w = relative ? Math.min(0.92, relative * 0.92) : 1;
        const h = relative ? w / relative : 1;
        setRegion({ x: (1 - w) / 2, y: (1 - h) / 2, w, h });
      }}>{ratios.map(([label, value]) => <option key={label} value={value}>{label}</option>)}</select></label>}
      {tool === 'expand' && <label>每侧 <input type="range" min="5" max="50" value={Math.round(margin * 100)}
        aria-label="扩图范围" onChange={(event) => setMargin(Number(event.target.value) / 100)} />
        <output>{Math.round(margin * 100)}%</output></label>}
      {tool === 'extend' && <label>时长 <select aria-label="续片时长" value={duration}
        onChange={(event) => setDuration(Number(event.target.value))}>
        {[4, 6, 8, 10, 12].map((seconds) => <option key={seconds} value={seconds}>{seconds} 秒</option>)}
      </select></label>}
      {tool === 'edit' && <>
        <button type="button" className="canvas-icon" aria-label="框选局部" data-tooltip="框选局部"
          aria-pressed={method === 'box'} onClick={() => setMethod('box')}><Scan size={15} /></button>
        <button type="button" className="canvas-icon" aria-label="涂抹局部" data-tooltip="涂抹局部"
          aria-pressed={method === 'brush'} onClick={() => setMethod('brush')}><Pencil size={15} /></button>
        {(hasBox || !!strokes.length) && <button className="canvas-icon" onClick={() => { setHasBox(false); setStrokes([]); }}>清除标记</button>}
      </>}
      {(tool === 'expand' || tool === 'crop') && <button type="button" className="canvas-icon canvas-inline-confirm"
        onClick={submit}>确认</button>}
      {error && tool !== 'edit' && tool !== 'extend' && <small className="canvas-inline-error" role="alert">{error}</small>}
    </div>
    {(tool === 'edit' || tool === 'extend') && <form className="canvas-inline-prompt" style={anchor} aria-label={`${toolName[tool]}指令`}
      onSubmit={(event) => { event.preventDefault(); submit(); }}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
      <div className="canvas-inline-prompt-row">
        {tool === 'edit' && <button className="canvas-icon" type="button" aria-label="添加参考图"
          data-tooltip={multipleReferences ? '添加参考图' : '当前模型未开启多图参考'} disabled={!multipleReferences || references.length >= 3}
          onClick={() => input.current?.click()}><Plus size={18} /></button>}
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden multiple
          onChange={(event) => {
            const chosen = Array.from(event.target.files ?? []).filter((file) => file.size > 0 && file.size <= 10 * 1024 * 1024);
            setReferences((old) => [...old, ...chosen].slice(0, 3));
            if (!chosen.length) setError('参考图需为不超过 10 MiB 的图片。');
            event.target.value = '';
          }} />
        <label className="canvas-inline-input" htmlFor={id}>
          <input id={id} value={prompt} maxLength={5000} aria-label="编辑指令"
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={tool === 'edit' ? '描述希望怎样修改图片' : '描述后续动作或镜头（选填）'} />
        </label>
        <button type="button" className="canvas-icon" aria-label={listening ? '停止语音输入' : '语音输入'}
          data-tooltip={recognition ? '语音输入' : '当前浏览器不支持语音输入'} disabled={!recognition}
          aria-pressed={listening} onClick={startVoice}><Mic size={15} /></button>
        <button type="submit" className="canvas-icon canvas-inline-confirm"
          aria-label={tool === 'edit' ? '发送编辑指令' : '生成续片'}><ArrowUp size={17} /></button>
      </div>
      {references.length > 0 && <div className="canvas-inline-references">{references.map((file, index) =>
        <button type="button" key={`${file.name}:${index}`} className="text-button" onClick={() => {
          setReferences((old) => old.filter((_, i) => i !== index));
        }} data-tooltip={`移除 ${file.name}`}>{file.name} <X size={12} /></button>)}</div>}
      {error && <small className="canvas-inline-error" role="alert">{error}</small>}
      {!enabled && !error && <small>启用生成模型后可发送。</small>}
    </form>}
  </>;
}
