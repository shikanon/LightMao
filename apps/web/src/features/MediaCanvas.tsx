import { contentCreationTeam } from '../../../../packages/shared/content-creation';
import { capabilityPaused } from '../../../../packages/shared/expert-teams';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  Download,
  Hand,
  Maximize,
  Minus,
  MousePointer2,
  LayoutGrid,
  Paperclip,
  Pencil,
  Plus,
  Redo2,
  Save,
  Undo2,
  Upload,
} from 'lucide-react';
import { zipSync } from 'fflate';
import { CANVAS_DOCUMENT_EXTENSION, MAX_CANVAS_FILE_BYTES } from '../../../../packages/shared/artifacts';
import { MediaCanvasItem, type Corner } from './MediaCanvasItem';
import { useWorkspace } from '../context';
import { generateCanvasItem, type CanvasGeneration } from './canvas-generation';
import {
  addCanvasItems,
  canvasItemKey,
  clamp,
  displayRatio,
  layoutAutomatic,
  localMediaKind,
  MAX_CANVAS_ITEMS,
  MAX_CANVAS_MARKS,
  packRows,
  type Camera,
  type CanvasInput,
  type CanvasItem,
  type CanvasMark,
  type CanvasState,
  type Frame,
} from './media-canvas-state';
import { canvasItemFile, downloadCanvasBlob, saveCanvasFile } from './media-canvas-io';
import { createCanvasDocument } from './canvas-document';

type Size = { w: number; h: number };
function fit(items: CanvasItem[], { w, h }: Size): Camera {
  if (!items.length || !w || !h) return { x: w / 2, y: h / 2, zoom: 1 };
  const left = Math.min(...items.map(({ frame }) => frame.x));
  const top = Math.min(...items.map(({ frame }) => frame.y));
  const right = Math.max(...items.map(({ frame }) => frame.x + frame.w));
  const bottom = Math.max(...items.map(({ frame }) => frame.y + frame.h));
  const singleConcept = items.length === 1 && items[0].source.type === 'builtin';
  const zoom = clamp(Math.min((w - 48) / (right - left), (h - 158) / (bottom - top)), 0.05, singleConcept ? 4 : 1.35);
  const insetY = singleConcept ? (h - (bottom - top) * zoom) / 2 :
    Math.min(104, Math.max(22, (h - (bottom - top) * zoom - 42) / 2));
  return { zoom, x: (w - (right + left) * zoom) / 2, y: insetY - top * zoom };
}
type Gesture =
  | { type: 'pan'; camera: Camera; pointer: number; x: number; y: number }
  | { type: 'mark'; camera: Camera; pointer: number; path: string; lastX: number; lastY: number }
  | { type: 'marquee'; camera: Camera; pointer: number; x: number; y: number; left: number; top: number; additive: boolean }
  | {
      type: 'move' | Corner;
      id: string;
      frame: Frame;
      camera: Camera;
      pointer: number;
      x: number;
      y: number;
    };
type ItemChange = { before?: CanvasItem; after?: CanvasItem; index: number };
type HistoryStep = { changes: ItemChange[]; before?: string; after?: string;
  marks?: { before?: CanvasMark[]; after?: CanvasMark[] } };
function applyChanges(board: CanvasState, step: HistoryStep, undo = false): CanvasState {
  const items = [...board.items];
  const hidden = new Set(board.hidden);
  for (const change of step.changes) {
    const item = undo ? change.before : change.after;
    const key = canvasItemKey((change.before ?? change.after)!);
    const existing = items.findIndex((candidate) => canvasItemKey(candidate) === key);
    if (existing !== -1) {
      if (item) items[existing] = item;
      else items.splice(existing, 1);
    } else if (item && items.length < MAX_CANVAS_ITEMS) items.splice(change.index, 0, item);
    if (item) hidden.delete(key);
    else if (!key.includes('#layer:')) hidden.add(key);
  }
  const selected = undo ? step.before : step.after;
  return {
    ...board,
    items,
    ...(step.marks ? { marks: undo ? step.marks.before : step.marks.after } : {}),
    hidden: [...hidden].slice(-48),
    selected: items.some((item) => canvasItemKey(item) === selected) ? selected : undefined,
  };
}
const withAspect = (item: CanvasItem) => {
  const ratio = displayRatio(item);
  const longer = Math.max(item.frame.w, item.frame.h);
  return { ...item, frame: { ...item.frame, w: longer * Math.min(1, ratio), h: longer * Math.min(1, 1 / ratio) } };
};
const overlaps = (a: Frame, b: Frame, gap = 0) =>
  a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

export function MediaCanvas({
  contentCreation,
  state,
  projectId,
  sessionId,
  active,
  disabled,
  readOnly = false,
  change,
  openOriginal,
  reference,
}: {
  contentCreation?: boolean;
  state: CanvasState;
  projectId: string;
  sessionId: string;
  active: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  change: (update: (previous: CanvasState) => CanvasState) => void;
  openOriginal?: (item: CanvasInput) => void;
  reference?: (items: CanvasItem[], signal: AbortSignal) => Promise<void>;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const { cloud, local } = useWorkspace();
  const pauses = local.projects.find(p => p.id === projectId)?.capabilityPauses;
  const canGenerate = (kind: 'image' | 'video') => !!(
    (contentCreation ? cloud.features?.contentGeneration?.[kind] :
      cloud.features?.generationConfigured?.[kind] ?? cloud.arkConfigured) && cloud.features?.generations &&
    !capabilityPaused(pauses, 'plugins', kind + '-generation') &&
    cloud.plugins.some((plugin) => plugin.id === `${kind}-generation` && plugin.installed && plugin.enabled)
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const latest = useRef(state);
  latest.current = state;
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  const [tool, setTool] = useState<'select' | 'pan' | 'pen'>('select');
  const [markPreview, setMarkPreview] = useState('');
  const [importing, setImporting] = useState(false);
  const importInProgress = useRef(false);
  const [dragOver, setDragOver] = useState(false);
  const [status, setStatus] = useState('');
  const [multi, setMulti] = useState<string[]>([]);
  const [area, setArea] = useState<Frame>();
  const areaRef = useRef<Frame | undefined>(undefined);
  const [operation, setOperation] = useState<'download' | 'reference'>();
  type Pending = { id: string; source: string; frame: Frame; kind: CanvasItem['kind']; label: string; error?: boolean };
  const pending = useRef<Pending[]>([]);
  const [jobs, setJobs] = useState<Pending[]>([]);
  const generationRequests = useRef(new Map<string, AbortController>());
  const request = useRef<AbortController | null>(null);
  const selection = multi.length > 1
    ? state.items.filter((item) => multi.includes(canvasItemKey(item)))
    : state.items.filter((item) => canvasItemKey(item) === state.selected);
  const [live, setLive] = useState<{ camera?: Camera; id?: string; frame?: Frame }>();
  const draft = useRef<typeof live>(undefined);
  const gesture = useRef<Gesture | undefined>(undefined);
  const previous = useRef<HistoryStep[]>([]);
  const next = useRef<HistoryStep[]>([]);
  const [, refreshHistory] = useState(0);
  const camera = live?.camera ?? state.camera ?? fit(state.items, size);
  const selectionTop = selection.length ? camera.y + Math.min(...selection.map(({ frame }) => frame.y)) * camera.zoom : 0;
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => () => generationRequests.current.forEach((controller) => controller.abort()), []);
  useEffect(() => {
    const surface = stage.current;
    if (!surface) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) setSize({ w: width, h: height });
    });
    observer.observe(surface);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!status) return;
    const timeout = setTimeout(() => setStatus(''), 5500);
    return () => clearTimeout(timeout);
  }, [status]);
  const record = (step: HistoryStep, stableCamera?: Camera) => {
    previous.current = [...previous.current.slice(-39), step];
    next.current = [];
    change((board) => ({
      ...applyChanges(board, step),
      ...(stableCamera ? { camera: stableCamera } : {}),
    }));
    refreshHistory((n) => n + 1);
  };
  const restore = (undo: boolean) => {
    const source = undo ? previous : next;
    const target = undo ? next : previous;
    const step = source.current.pop();
    if (!step) return;
    target.current.push(step);
    change((board) => applyChanges(board, step, undo));
    refreshHistory((n) => n + 1);
  };
  const focus = (id?: string) => {
    setMulti([]);
    if (!disabled && id !== latest.current.selected)
      change((board) => ({ ...board, selected: id }));
  };
  const selectItems = (ids: string[]) => {
    setMulti(ids.length > 1 ? ids : []);
    change((board) => ({ ...board, selected: ids.at(-1) }));
  };
  const recordItems = (items: CanvasItem[], selected?: string, lock?: Camera) => {
    const board = latest.current;
    const current = new Map(items.map((item, index) => [canvasItemKey(item), { item, index }]));
    const existing = new Set(board.items.map(canvasItemKey));
    const changes: ItemChange[] = board.items.flatMap((before, index) => {
      const after = current.get(canvasItemKey(before))?.item;
      return after && JSON.stringify(before) === JSON.stringify(after) ? [] : [{ before, after, index }];
    });
    for (const [id, { item, index }] of current) if (!existing.has(id)) changes.push({ before: undefined, after: item, index });
    if (changes.length) record({ changes, before: board.selected, after: selected }, lock);
  };
  const edit = (id: string, patch?: Partial<CanvasItem>, lock?: Camera) => {
    const board = latest.current;
    const index = board.items.findIndex((item) => canvasItemKey(item) === id);
    if (index < 0 || disabled || readOnly) return;
    const before = board.items[index];
    let items = [...board.items];
    if (!patch) items.splice(index, 1);
    else {
      const after = { ...before, ...patch, ...(patch.frame ? { arranged: false } : {}) };
      const aspectChanged = Math.abs(displayRatio(after) - displayRatio(before)) > 0.001;
      items[index] = aspectChanged ? withAspect(after) : after;
      if (patch.frame && before.group?.startsWith('manual-') &&
        patch.frame.w === before.frame.w && patch.frame.h === before.frame.h) {
        const dx = patch.frame.x - before.frame.x;
        const dy = patch.frame.y - before.frame.y;
        items = items.map((entry, i) => i === index || entry.group !== before.group ? entry : {
          ...entry, frame: { ...entry.frame, x: clamp(entry.frame.x + dx, -50000, 50000),
            y: clamp(entry.frame.y + dy, -50000, 50000) },
        });
      }
      if (aspectChanged && after.arranged) items = layoutAutomatic(items);
    }
    recordItems(items, patch ? id : undefined, lock);
  };
  const measure = (id: string, width: number, height: number) => {
    if (readOnly || !width || !height) return;
    const ratio = clamp(width / height, 0.01, 100);
    change((board) => {
      const item = board.items.find((candidate) => canvasItemKey(candidate) === id);
      if (!item || Math.abs((item.ratio || 0) - ratio) < 0.0001) return board;
      const items = board.items.map((entry) => entry === item ? withAspect({ ...item, ratio }) : entry);
      return { ...board, items: item.arranged ? layoutAutomatic(items) : items };
    });
  };
  const splitLayers = (item: CanvasItem, image: NonNullable<CanvasItem['image']>) => {
    const board = latest.current;
    if (board.items.length >= MAX_CANVAS_ITEMS) {
      setStatus(`画布最多可放 ${MAX_CANVAS_ITEMS} 个素材，请先移除一个。`);
      return;
    }
    const id = canvasItemKey(item);
    const names = item.name.replace(/\.[^.]+$/, '');
    const subject = { ...item, name: `${names}-主体.png`, image: { ...image,
      background: { tolerance: image.background?.tolerance ?? 48, layer: 'subject' as const } } };
    const background = { ...subject, layer: crypto.randomUUID(), name: `${names}-背景.png`, arranged: false,
      frame: { ...subject.frame, x: subject.frame.x + subject.frame.w + 20 },
      image: { ...subject.image, background: { ...subject.image.background, layer: 'background' as const } } };
    const items = board.items.map((entry) => canvasItemKey(entry) === id ? subject : entry);
    // Place the new layer alongside its counterpart when space is available.
    const other = items.filter((entry) => canvasItemKey(entry) !== id);
    if (other.some((entry) => overlaps(background.frame, entry.frame, 18))) {
      background.frame.x = 0;
      background.frame.y = Math.max(...items.map(({ frame }) => frame.y + frame.h)) + 42;
    }
    recordItems([...items, background], id);
    change((current) => ({ ...current, camera: undefined }));
    setStatus('已分出主体与背景，可分别选中编辑。');
  };
  const arrange = () => {
    const x = Math.min(...selection.map(({ frame }) => frame.x));
    const y = Math.min(...selection.map(({ frame }) => frame.y));
    const board = latest.current;
    const keys = new Set(selection.map(canvasItemKey));
    if (selection[0]?.group && selection.every((item) => item.group === selection[0].group)) {
      // Put a moved item back with the rest of the same turn instead of starting another row.
      recordItems(layoutAutomatic(board.items.map((item) =>
        keys.has(canvasItemKey(item)) ? { ...item, arranged: true } : item)), board.selected);
      change((current) => ({ ...current, camera: undefined }));
      return;
    }
    const others = board.items.filter((item) => !keys.has(canvasItemKey(item)));
    let positions = packRows(selection, x, y);
    if (others.some((item) => [...positions.values()].some((frame) => overlaps(item.frame, frame, 8))))
      positions = packRows(selection, x, Math.max(...others.map(({ frame }) => frame.y + frame.h)) + 42);
    recordItems(board.items.map((item) => {
      const frame = positions.get(canvasItemKey(item));
      return frame ? { ...item, frame, arranged: false } : item;
    }), board.selected);
    change((current) => ({ ...current, camera: undefined }));
  };
  const groupSelected = () => {
    const ids = new Set(selection.map(canvasItemKey));
    const group = `manual-${crypto.randomUUID()}`;
    const prior = new Set(selection.map((item) => item.group).filter((key) => key?.startsWith('manual-')));
    recordItems(state.items.map((item) => ids.has(canvasItemKey(item)) || prior.has(item.group)
      ? { ...item, group, arranged: false } : item), state.selected);
    setStatus('已编组，拖动其中一个素材可移动整组。');
  };
  const ungroup = (group: string) =>
    recordItems(state.items.map((item) => item.group === group ? { ...item, group: undefined } : item), state.selected);
  const updateJobs = (update: (items: Pending[]) => Pending[]) => {
    pending.current = update(pending.current);
    setJobs(pending.current);
  };
  const startGeneration = (item: CanvasItem, job: CanvasGeneration) => {
    const kind = job.type === 'extend' ? 'video' : 'image';
    const source = canvasItemKey(item);
    if (readOnly || disabled || !canGenerate(kind)) return false;
    const running = pending.current.filter((entry) => !entry.error);
    if (running.some((entry) => entry.source === source) || running.length >= 2) {
      setStatus('画布中已有生成任务，请稍后再试。');
      return false;
    }
    if (latest.current.items.length + running.length >= MAX_CANVAS_ITEMS) {
      setStatus('画布已满，请先移除一个素材。');
      return false;
    }
    const label = job.type === 'edit' ? '指令改图' : job.type === 'expand' ? '智能扩图' : '视频续片';
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const occupied = [...latest.current.items, ...pending.current].map((entry) => entry.frame);
    const frame = { ...item.frame, x: item.frame.x + item.frame.w + 30 };
    if (occupied.some((entry) => overlaps(entry, frame, 24))) {
      frame.x = item.frame.x;
      frame.y = Math.max(...occupied.map((entry) => entry.y + entry.h)) + 40;
    }
    frame.x = clamp(frame.x, -50000, 50000);
    frame.y = clamp(frame.y, -50000, 50000);
    generationRequests.current.set(id, controller);
    updateJobs((items) => [...items.filter((entry) => !entry.error || entry.source !== source).slice(-7),
      { id, source, kind, frame, label: `正在准备${label}…` }]);
    const { signal } = controller;
    void generateCanvasItem(item, job, { projectId, sessionId, ...(contentCreation && { profile: contentCreationTeam.id }) }, signal, (next) => {
      if (!signal.aborted) updateJobs((items) => items.map((entry) => entry.id === id ? { ...entry, label: next } : entry));
    }, async (file, mediaKind) => {
      const mediaId = crypto.randomUUID();
      await saveCanvasFile(sessionId, mediaId, file, mediaKind);
      return { source: { type: 'local', id: mediaId, sessionId }, name: file.name, kind: mediaKind };
    }).then((output) => {
      if (signal.aborted) return;
      const board = latest.current;
      if (board.items.length >= MAX_CANVAS_ITEMS) throw Error('画布已满，可在媒体任务中查看生成结果。');
      const next: CanvasItem = { ...output, frame };
      recordItems([...board.items, output.ratio ? withAspect(next) : next], board.selected);
      updateJobs((items) => items.filter((entry) => entry.id !== id));
      setStatus(job.type === 'extend' && output.source.type === 'asset'
        ? '续片已放在画布中；原片与续片暂未能合并。' : `${label}完成，结果已放在画布中。`);
    }).catch((error) => {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : `${label}未完成。`;
      updateJobs((items) => items.map((entry) => entry.id === id ? { ...entry, label: message, error: true } : entry));
      setStatus(message);
    }).finally(() => { generationRequests.current.delete(id); });
    return true;
  };
  const runSelectionAction = async (items: CanvasItem[], action: 'reference' | 'download') => {
    if (!items.length || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setOperation(action);
    const { signal } = controller;
    try {
      if (action === 'reference') {
        if (!reference) return;
        await reference(items, signal);
        if (!signal.aborted) setStatus('素材已加入当前对话输入框。');
      } else {
        const contents: Record<string, Uint8Array> = Object.create(null);
        let bytes = 0;
        for (const item of items) {
          const file = await canvasItemFile(item, sessionId, projectId, signal);
          signal.throwIfAborted();
          if (items.length === 1) { downloadCanvasBlob(file, file.name); break; }
          bytes += file.size;
          if (bytes > 512 * 1024 * 1024) throw Error('批量下载最多 512 MiB，请分批下载。');
          const base = file.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '') || '素材';
          let name = base, suffix = 1;
          while (Object.hasOwn(contents, name)) name = `${++suffix}-${base}`;
          contents[name] = new Uint8Array(await file.arrayBuffer());
        }
        signal.throwIfAborted();
        if (items.length > 1) {
          const archive = zipSync(contents, { level: 0 });
          downloadCanvasBlob(new Blob([archive], { type: 'application/zip' }), '画布素材.zip');
        }
        setStatus('已开始下载素材。');
      }
    } catch (error) {
      if (!signal.aborted) setStatus(error instanceof Error ? error.message : '未能处理素材。');
    } finally {
      if (request.current === controller) request.current = null;
      if (!signal.aborted) setOperation(undefined);
    }
  };
  const zoomAt = (zoom: number, x = size.w / 2, y = size.h / 2) => {
    if (disabled) return;
    const scale = clamp(zoom, 0.05, 4);
    const ratio = scale / camera.zoom;
    change((board) => ({
      ...board,
      camera: { zoom: scale, x: x + (camera.x - x) * ratio, y: y + (camera.y - y) * ratio },
    }));
  };
  const wheelAction = useRef<(event: WheelEvent) => void>(() => {});
  wheelAction.current = (event) => {
    if (!active || disabled || gesture.current || !stage.current) return;
    const bounds = stage.current.getBoundingClientRect();
    if (event.ctrlKey || event.metaKey) {
      zoomAt(
        camera.zoom * Math.exp(-event.deltaY * 0.012),
        event.clientX - bounds.left,
        event.clientY - bounds.top,
      );
    } else {
      const delta = event.deltaMode === 1 ? 16 : 1;
      change((board) => {
        const current = board.camera ?? camera;
        return {
          ...board,
          camera: {
            ...current,
            x: current.x - event.deltaX * delta,
            y: current.y - event.deltaY * delta,
          },
        };
      });
    }
  };
  useEffect(() => {
    const element = stage.current;
    const wheel = (event: WheelEvent) => {
      if (event.target instanceof Element && event.target.closest('dialog')) return;
      event.preventDefault();
      wheelAction.current(event);
    };
    element?.addEventListener('wheel', wheel, { passive: false });
    return () => element?.removeEventListener('wheel', wheel);
  }, []);
  const start = (
    event: PointerEvent,
    details: { type: 'pan' } | { type: 'move' | Corner; id: string; frame: Frame } |
      { type: 'marquee'; left: number; top: number; additive: boolean },
  ) => {
    if (disabled || gesture.current) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = {
      ...details,
      camera,
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  };
  const startItem = (event: PointerEvent, item: CanvasItem) => {
    if (event.button !== 0 && event.button !== 1) return;
    if (tool === 'pan' || event.button === 1) {
      event.preventDefault();
      start(event, { type: 'pan' });
    } else {
      const id = canvasItemKey(item);
      if (readOnly) {
        event.stopPropagation();
        focus(id);
        return;
      }
      if (event.shiftKey || event.metaKey || event.ctrlKey) {
        event.stopPropagation();
        const keys = selection.map(canvasItemKey);
        selectItems(keys.includes(id) ? keys.filter((key) => key !== id) : [...keys, id]);
        return;
      }
      focus(id);
      start(event, { type: 'move', id, frame: item.frame });
    }
  };
  const move = (event: PointerEvent) => {
    const g = gesture.current;
    if (!g || g.pointer !== event.pointerId) return;
    if (g.type === 'mark') {
      if (!stage.current || g.path.length > 2376) return;
      const rect = stage.current.getBoundingClientRect();
      const x = Math.round(clamp((event.clientX - rect.left - g.camera.x) / g.camera.zoom, -50000, 50000));
      const y = Math.round(clamp((event.clientY - rect.top - g.camera.y) / g.camera.zoom, -50000, 50000));
      if (Math.hypot(g.lastX - x, g.lastY - y) * g.camera.zoom < 4) return;
      g.path += `L${x},${y}`;
      g.lastX = x;
      g.lastY = y;
      setMarkPreview(g.path);
      return;
    }
    let dx = event.clientX - g.x,
      dy = event.clientY - g.y;
    if (!draft.current && !areaRef.current && Math.hypot(dx, dy) < 4) return;
    if (g.type === 'marquee') {
      const area = { x: g.left + Math.min(dx, 0), y: g.top + Math.min(dy, 0), w: Math.abs(dx), h: Math.abs(dy) };
      areaRef.current = area;
      setArea(area);
      return;
    }
    if (g.type === 'pan') {
      draft.current = { camera: { ...g.camera, x: g.camera.x + dx, y: g.camera.y + dy } };
    } else {
      dx /= g.camera.zoom;
      dy /= g.camera.zoom;
      const frame = { ...g.frame };
      if (g.type === 'move') {
        frame.x = clamp(frame.x + dx, -50000, 50000);
        frame.y = clamp(frame.y + dy, -50000, 50000);
      } else {
        const west = g.type.endsWith('w'),
          north = g.type.startsWith('n');
        const ratio = g.frame.w / g.frame.h;
        const width =
          g.frame.w + ((west ? -dx : dx) + (north ? -dy : dy) / ratio) / (1 + 1 / (ratio * ratio));
        const maximum = Math.min(1800, 1800 * ratio);
        frame.w = clamp(width, Math.min(maximum, Math.max(32, 24 * ratio)), maximum);
        frame.h = frame.w / ratio;
        if (west) frame.x += g.frame.w - frame.w;
        if (north) frame.y += g.frame.h - frame.h;
      }
      draft.current = { id: g.id, frame };
    }
    setLive(draft.current);
  };
  const finish = (event: PointerEvent, cancelled = false) => {
    const g = gesture.current;
    if (!g || g.pointer !== event.pointerId) return;
    const update = draft.current;
    gesture.current = undefined;
    draft.current = undefined;
    setLive(undefined);
    if (g.type === 'mark') {
      setMarkPreview('');
      if (!cancelled && g.path.includes('L')) {
        const board = latest.current;
        record({ changes: [], before: board.selected, after: board.selected,
          marks: { before: board.marks, after: [...(board.marks || []), { id: crypto.randomUUID(), path: g.path }] } });
      }
      return;
    }
    if (g.type === 'marquee') {
      const area = areaRef.current;
      areaRef.current = undefined;
      setArea(undefined);
      if (cancelled) return;
      if (!area) { if (!g.additive) focus(); return; }
      const world = { x: (area.x - g.camera.x) / g.camera.zoom, y: (area.y - g.camera.y) / g.camera.zoom,
        w: area.w / g.camera.zoom, h: area.h / g.camera.zoom };
      const keys = state.items.filter((item) => overlaps(world, item.frame)).map(canvasItemKey);
      selectItems(g.additive ? [...new Set([...selection.map(canvasItemKey), ...keys])] : keys);
      return;
    }
    if (cancelled || !update) return;
    if (update.camera) change((board) => ({ ...board, camera: update.camera }));
    else if (update.id && update.frame) edit(update.id, { frame: update.frame }, g.camera);
  };
  const importFiles = async (files: File[]) => {
    if (readOnly || disabled || importInProgress.current) return;
    if (latest.current.items.length >= MAX_CANVAS_ITEMS) {
      setStatus(`画布最多可放 ${MAX_CANVAS_ITEMS} 个素材，请先移除一些素材。`);
      return;
    }
    const allowed = files
      .flatMap((file) => {
        const kind = localMediaKind(file);
        return kind && file.size > 0 && file.size <= MAX_CANVAS_FILE_BYTES ? [{ file, kind }] : [];
      })
      .slice(0, MAX_CANVAS_ITEMS - latest.current.items.length);
    if (!allowed.length) {
      setStatus('请选择不超过 256 MiB 的图片或视频文件。');
      return;
    }
    importInProgress.current = true;
    setImporting(true);
    const added: CanvasInput[] = [];
    try {
      for (const { file, kind } of allowed) {
        const id = crypto.randomUUID();
        await saveCanvasFile(sessionId, id, file, kind);
        added.push({ source: { type: 'local', id, sessionId }, name: file.name, kind });
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '未能添加全部素材。');
    } finally {
      if (added.length) {
        const board = latest.current;
        const result = addCanvasItems(board, added);
        if (result.items.length > board.items.length) {
          setMulti([]);
          recordItems(result.items, result.selected);
          change((current) => ({ ...current, camera: undefined }));
        }
        if (added.length === allowed.length)
          setStatus(
            added.length < files.length
              ? `已导入 ${added.length} 个素材，其余超出画布或文件大小限制，或格式不受支持。`
              : `已导入 ${added.length} 个素材，仅保存在此设备。`,
          );
      }
      importInProgress.current = false;
      setImporting(false);
    }
  };
  const shortcuts = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || (event.target as HTMLElement).closest('dialog, input, video')) return;
    if (readOnly && event.key !== 'Escape') return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      restore(!event.shiftKey);
    } else if (event.key === 'Escape' && state.selected) {
      event.stopPropagation();
      focus();
      stage.current?.focus();
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && state.selected) {
      event.preventDefault();
      setMulti([]);
      const ids = new Set(selection.map(canvasItemKey));
      recordItems(state.items.filter((item) => !ids.has(canvasItemKey(item))));
      stage.current?.focus();
    } else if (
      state.selected &&
      (event.target === stage.current ||
        (event.target as HTMLElement).closest('.canvas-object-media')) &&
      ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
    ) {
      const selected = state.items.find((item) => canvasItemKey(item) === state.selected);
      if (!selected) return;
      event.preventDefault();
      const step = event.shiftKey ? 1 : 12;
      edit(
        state.selected,
        {
          frame: {
            ...selected.frame,
            x: clamp(
              selected.frame.x +
                (event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0),
              -50000,
              50000,
            ),
            y: clamp(
              selected.frame.y +
                (event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0),
              -50000,
              50000,
            ),
          },
        },
        camera,
      );
    }
  };
  const showEmpty = !state.items.length && tool !== 'pen' && !state.marks?.length;
  return (
    <section className="media-canvas" hidden={!active} aria-label={readOnly ? '画布文件预览' : '媒体画布'} onKeyDown={shortcuts}>
      <div
        ref={stage}
        tabIndex={0}
        aria-label="画布工作区"
        className={`canvas-stage tool-${tool}${live ? ' is-moving' : ''}`}
        data-drop={dragOver}
        style={{ backgroundPosition: `${camera.x % 20}px ${camera.y % 20}px` }}
        onPointerDownCapture={(event) => {
          if (tool !== 'pen' || readOnly || disabled || event.button !== 0 || gesture.current ||
            (event.target as Element).closest('.canvas-dock, .canvas-selection-tools, .canvas-inline-prompt, dialog')) return;
          event.stopPropagation();
          if ((state.marks?.length ?? 0) >= MAX_CANVAS_MARKS) {
            setStatus('批注已满，可撤销或清除后再画。');
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const x = Math.round(clamp((event.clientX - rect.left - camera.x) / camera.zoom, -50000, 50000));
          const y = Math.round(clamp((event.clientY - rect.top - camera.y) / camera.zoom, -50000, 50000));
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          gesture.current = { type: 'mark', pointer: event.pointerId, camera, path: `M${x},${y}`, lastX: x, lastY: y };
        }}
        onPointerDown={(event) => {
          if (event.target !== event.currentTarget || (event.button !== 0 && event.button !== 1))
            return;
          stage.current?.focus({ preventScroll: true });
          if (readOnly) {
            focus();
            start(event, { type: 'pan' });
          } else if (event.button === 0 && tool === 'select') {
            const bounds = event.currentTarget.getBoundingClientRect();
            start(event, { type: 'marquee', left: event.clientX - bounds.left, top: event.clientY - bounds.top,
              additive: event.shiftKey || event.metaKey || event.ctrlKey });
          } else start(event, { type: 'pan' });
        }}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={(event) => finish(event, true)}
        onLostPointerCapture={(event) => finish(event, true)}
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.stopPropagation();
          event.preventDefault();
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.stopPropagation();
          event.preventDefault();
          event.dataTransfer.dropEffect = disabled || readOnly ? 'none' : 'copy';
          if (!disabled && !readOnly) setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.stopPropagation();
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          )
            setDragOver(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.stopPropagation();
          event.preventDefault();
          setDragOver(false);
          void importFiles(Array.from(event.dataTransfer.files));
        }}
      >
        {state.items.length > 0 && <small className="canvas-count">{state.items.length} 个素材</small>}
        {showEmpty && (
          <div className="canvas-empty">
            <h3>{readOnly ? '暂无素材' : '拖入图片或视频'}</h3>
            {!readOnly && (
              <button
                className="canvas-primary"
                disabled={disabled || importing}
                onClick={() => fileInput.current?.click()}
              >
                <Plus size={16} /> {importing ? '正在导入…' : '导入素材'}
              </button>
            )}
          </div>
        )}
        {state.items.map((item) => {
          const id = canvasItemKey(item),
            frame = live?.id === id && live.frame ? live.frame : item.frame;
          return (
            <MediaCanvasItem
              key={id}
              item={item}
              projectId={projectId}
              sessionId={sessionId}
              box={{
                x: camera.x + frame.x * camera.zoom,
                y: camera.y + frame.y * camera.zoom,
                w: frame.w * camera.zoom,
                h: frame.h * camera.zoom,
              }}
              active={active}
              readOnly={readOnly}
              selected={selection.includes(item)}
              single={selection.length === 1}
              busy={!!operation}
              viewport={size}
              moving={!!live || tool !== 'select' || !!disabled}
              focus={(key) => {
                if (tool === 'select') focus(key);
              }}
              pointerDown={startItem}
              resize={(event, frame, id, corner) => {
                if (event.button === 0 && tool === 'select')
                  start(event, { type: corner, frame, id });
              }}
              update={(patch) => edit(id, patch)}
              measure={(w, h) => measure(id, w, h)}
              split={(image) => splitLayers(item, image)}
              reference={() => void runSelectionAction([item], 'reference')}
              remove={() => {
                edit(id);
                stage.current?.focus();
              }}
              openOriginal={openOriginal && (() => openOriginal(item))}
              notice={setStatus}
              ungroup={item.group?.startsWith('manual-') ? () => ungroup(item.group!) : undefined}
              startGeneration={(job) => startGeneration(item, job)}
              aiEnabled={canGenerate(item.kind)}
              multipleReferences={!!cloud.features?.imageMultipleReferences}
            />
          );
        })}
        {jobs.map(({ id, frame, label, error }) => <div className="canvas-pending-card" data-error={!!error}
          key={id} style={{ left: camera.x + frame.x * camera.zoom, top: camera.y + frame.y * camera.zoom,
            width: frame.w * camera.zoom, height: frame.h * camera.zoom }} role="status">
          {!error && <span className="canvas-progress" />}
          <span data-tooltip={label}>{label}</span>
          {error && <button className="canvas-icon" type="button" aria-label="关闭生成提示"
            onClick={() => updateJobs((items) => items.filter((item) => item.id !== id))}>×</button>}
        </div>)}
        {!!(state.marks?.length || markPreview) && <svg className="canvas-annotations" aria-hidden="true">
          <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.zoom})`}>
            {state.marks?.map((mark) => <path key={mark.id} d={mark.path} vectorEffect="non-scaling-stroke" />)}
            {markPreview && <path d={markPreview} vectorEffect="non-scaling-stroke" />}
          </g>
        </svg>}
        {area && <div className="canvas-marquee" aria-hidden="true"
          style={{ left: area.x, top: area.y, width: area.w, height: area.h }} />}
        {!readOnly && selection.length > 1 && !area && !live && tool === 'select' &&
          <div className="canvas-batch-tools canvas-dock" role="toolbar" aria-label="多选素材工具"
            style={{ top: clamp(selectionTop - 62, 8, Math.max(8, size.h - 124)) }}>
            <small>已选 {selection.length} 项</small>
            <button className="canvas-icon" disabled={!!operation} onClick={arrange}><LayoutGrid size={14} /> 自动整理</button>
            <button className="canvas-icon" onClick={groupSelected}>编组</button>
            {reference && <button className="canvas-icon" disabled={!!operation} onClick={() => void runSelectionAction(selection, 'reference')}>
              <Paperclip size={14} /> {operation === 'reference' ? '正在引用…' : '引用'}</button>}
            <button className="canvas-icon" disabled={!!operation} onClick={() => void runSelectionAction(selection, 'download')}>
              <Download size={14} /> {operation === 'download' ? '正在下载…' : '下载'}</button>
          </div>}
        <div className="canvas-footer">
          <div className="canvas-dock" role="toolbar" aria-label="画布工具">
            <button
              className="canvas-icon"
              aria-label="选择工具"
              data-tooltip="选择素材"
              aria-pressed={tool === 'select'}
              onClick={() => setTool('select')}
            >
              <MousePointer2 size={16} />
            </button>
            <button
              className="canvas-icon"
              aria-label="平移工具"
              data-tooltip="拖动平移画布"
              aria-pressed={tool === 'pan'}
              onClick={() => setTool('pan')}
            >
              <Hand size={16} />
            </button>
            {!readOnly && <><span className="canvas-divider" />
            {!showEmpty && (
              <button
                className="canvas-icon"
                aria-label="从本机导入素材"
                data-tooltip="从本机导入素材"
                disabled={disabled || importing}
                onClick={() => fileInput.current?.click()}
              >
                <Upload size={16} />
              </button>
            )}
            <button className="canvas-icon" aria-label="画布批注" data-tooltip="在画布上手绘批注"
              aria-pressed={tool === 'pen'} disabled={disabled} onClick={() => setTool(tool === 'pen' ? 'select' : 'pen')}>
              <Pencil size={16} />
            </button>
            {tool === 'pen' && !!state.marks?.length && <button className="canvas-icon" onClick={() => {
              record({ changes: [], before: state.selected, after: state.selected, marks: { before: state.marks, after: [] } });
            }}>清除批注</button>}
            <button className="canvas-icon" aria-label="保存画布文件" data-tooltip="保存画布文件"
              disabled={disabled || importing} onClick={() => {
                downloadCanvasBlob(createCanvasDocument({ projectId, sessionId }, latest.current),
                  `画布-${new Date().toISOString().slice(0, 10)}${CANVAS_DOCUMENT_EXTENSION}`);
                setStatus('已下载画布文件。可将它放回此项目，在「文件」中打开。');
              }}>
              <Save size={16} />
            </button></>}
          </div>
          <div className="canvas-dock canvas-zoom" role="group" aria-label="画布缩放">
            {!readOnly && <><button className="canvas-icon" aria-label="撤销" data-tooltip="撤销"
              disabled={disabled || !previous.current.length} onClick={() => restore(true)}><Undo2 size={15} /></button>
            <button className="canvas-icon" aria-label="重做" data-tooltip="重做"
              disabled={disabled || !next.current.length} onClick={() => restore(false)}><Redo2 size={15} /></button>
            <span className="canvas-divider" /></>}
            <button
              className="canvas-icon"
              aria-label="缩小画布"
              data-tooltip="缩小"
              disabled={camera.zoom <= 0.05}
              onClick={() => zoomAt(camera.zoom / 1.25)}
            >
              <Minus size={15} />
            </button>
            <button className="canvas-zoom-level" data-tooltip="设置为实际大小" onClick={() => zoomAt(1)}>
              {Math.round(camera.zoom * 100)}%
            </button>
            <button
              className="canvas-icon"
              aria-label="放大画布"
              data-tooltip="放大"
              disabled={camera.zoom >= 4}
              onClick={() => zoomAt(camera.zoom * 1.25)}
            >
              <Plus size={15} />
            </button>
            <button
              className="canvas-icon"
              aria-label="适应视图"
              data-tooltip="适应视图"
              onClick={() => change((board) => ({ ...board, camera: undefined }))}
            >
              <Maximize size={15} />
            </button>
          </div>
        </div>
        <div className={`canvas-status${status ? ' has-message' : ''}`} role="status">
          {status}
        </div>
      </div>
      <input
        ref={fileInput}
        type="file"
        accept="image/*,video/*,.mov,.qt"
        multiple
        hidden
        onChange={(event) => {
          void importFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }}
      />
    </section>
  );
}
