export const MAX_CANVAS_ITEMS = 72;
export const MAX_CANVAS_MARKS = 28;
export type MediaKind = 'image' | 'video';
export type CanvasSource =
  { type: 'project'; path: string } | { type: 'asset' | 'reference'; id: string; localAttachment?: boolean } |
  { type: 'builtin'; id: 'forest' } |
  { type: 'local'; id: string; sessionId?: string };
export type Frame = { x: number; y: number; w: number; h: number };
export type Camera = { x: number; y: number; zoom: number };
export type Crop = { left: number; top: number; right: number; bottom: number };
export type MediaRegion = { x: number; y: number; w: number; h: number };
export type ImageEdit = {
  turns: number; flip: boolean; crop: Crop;
  background?: { tolerance: number; layer: 'subject' | 'background' };
  erase?: MediaRegion;
  expand?: number;
  sharpen?: boolean;
};
export type VideoEdit = {
  start: number; end: number | null; muted: boolean;
  sharpen?: boolean; subtitles?: MediaRegion;
};
export type CanvasItem = {
  source: CanvasSource;
  name: string;
  kind: MediaKind;
  frame: Frame;
  /** Source aspect before any edits. */
  ratio?: number;
  group?: string;
  arranged?: boolean;
  layer?: string;
  image?: ImageEdit;
  video?: VideoEdit;
};
export type CanvasMark = { id: string; path: string };
export type CanvasState = { items: CanvasItem[]; selected?: string; camera?: Camera; hidden?: string[]; marks?: CanvasMark[] };
export type CanvasInput = Pick<CanvasItem, 'source' | 'name' | 'kind' | 'group' | 'ratio'>;
export const emptyCanvas = (): CanvasState => ({ items: [] });
export const defaultCrop: Crop = { left: 0, top: 0, right: 0, bottom: 0 };
export const defaultImage: ImageEdit = { turns: 0, flip: false, crop: defaultCrop };
export const defaultVideo: VideoEdit = { start: 0, end: null, muted: false };
export const itemKey = (source: CanvasSource) =>
  source.type === 'project' ? `project:${source.path}` : `${source.type}:${source.id}`;
export const canvasItemKey = (item: CanvasItem) =>
  itemKey(item.source) + (item.layer ? `#layer:${item.layer}` : '');
export const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));
const valueIn = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? clamp(value, min, max) : fallback;
export const validProjectPath = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length > 0 &&
  path.length <= 1024 &&
  !path.startsWith('/') &&
  !/[\\\u0000-\u001f]/.test(path) &&
  !path.split('/').some((part) => !part || part === '.' || part === '..');
export const projectMediaKind = (path: string): MediaKind | undefined =>
  /\.(png|jpe?g|webp|gif|svg)$/i.test(path)
    ? 'image'
    : /\.(mp4|mov|qt|webm)$/i.test(path)
      ? 'video'
      : undefined;
export const localMediaKind = (file: File): MediaKind | undefined =>
  file.type.startsWith('image/')
    ? 'image'
    : file.type.startsWith('video/')
      ? 'video'
      : projectMediaKind(file.name);
export function projectMedia(path: string): CanvasInput | undefined {
  const kind = projectMediaKind(path);
  return kind && validProjectPath(path)
    ? { kind, name: path.split('/').at(-1)!, source: { type: 'project', path } }
    : undefined;
}

export const normalizeRegion = (value?: MediaRegion): MediaRegion | undefined => {
  if (!value || ![value.x, value.y, value.w, value.h].every(Number.isFinite)) return;
  const x = clamp(value.x, 0.01, 0.96), y = clamp(value.y, 0.01, 0.96);
  return { x, y, w: clamp(value.w, 0.02, 0.99 - x), h: clamp(value.h, 0.02, 0.99 - y) };
};
export function normalizeCanvasInput(input: CanvasInput): CanvasInput | undefined {
  const source = input?.source;
  if (!source || !['image', 'video'].includes(input.kind) || typeof input.name !== 'string') return;
  if (source.type === 'project') {
    if (!validProjectPath(source.path) || projectMediaKind(source.path) !== input.kind) return;
  } else if (source.type === 'builtin') {
    if (source.id !== 'forest' || input.kind !== 'image') return;
  } else if (
    !['asset', 'local', 'reference'].includes(source.type) ||
    typeof source.id !== 'string' || !/^[\w-]{1,128}$/.test(source.id)
  ) return;
  return {
    source: source.type === 'project' ? { type: 'project', path: source.path } :
      source.type === 'builtin' ? { type: 'builtin', id: source.id } :
      source.type === 'local' ? { type: 'local', id: source.id,
        ...(typeof source.sessionId === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(source.sessionId)
          ? { sessionId: source.sessionId } : {}) } : { type: source.type, id: source.id, ...(source.type==='asset' && source.localAttachment === true ? {localAttachment:true} : {}) },
    kind: input.kind,
    name: input.name.slice(0, 240) || '未命名素材',
    ...(typeof input.group === 'string' && /^[\w-]{1,150}$/.test(input.group) ? { group: input.group } : {}),
    ...(typeof input.ratio === 'number' && Number.isFinite(input.ratio)
      ? { ratio: clamp(input.ratio, 0.01, 100) } : {}),
  };
}

export function normalizeCanvas(raw: unknown): CanvasState {
  if (!raw || typeof raw !== 'object') return emptyCanvas();
  const v = raw as CanvasState;
  const items: CanvasItem[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(v.items) ? v.items.slice(0, MAX_CANVAS_ITEMS) : []) {
    const input = normalizeCanvasInput(item);
    if (!input) continue;
    const layer = typeof item.layer === 'string' && /^[a-f0-9-]{36}$/i.test(item.layer) ? item.layer : undefined;
    const key = canvasItemKey({ ...item, layer });
    if (seen.has(key)) continue;
    seen.add(key);
    const frame = item.frame;
    const normalized: CanvasItem = {
      ...input,
      ...(item.arranged === true ? { arranged: true } : {}),
      ...(layer ? { layer } : {}),
      frame: {
        x: valueIn(frame?.x, -50000, 50000, 0),
        y: valueIn(frame?.y, -50000, 50000, 0),
        w: valueIn(frame?.w, 1, 1800, 252),
        h: valueIn(frame?.h, 1, 1800, 164),
      },
    };
    if (item.kind === 'image' && item.image) {
      const crop = item.image.crop;
      const left = valueIn(crop?.left, 0, 95, 0),
        top = valueIn(crop?.top, 0, 95, 0);
      normalized.image = {
        turns: Math.round(valueIn(item.image.turns, 0, 3, 0)),
        flip: item.image.flip === true,
        crop: {
          left,
          top,
          right: valueIn(crop?.right, 0, 95 - left, 0),
          bottom: valueIn(crop?.bottom, 0, 95 - top, 0),
        },
        ...(item.image.background?.layer === 'subject' || item.image.background?.layer === 'background'
          ? { background: {
              layer: item.image.background.layer,
              tolerance: valueIn(item.image.background.tolerance, 1, 160, 48),
            } } : {}),
        ...(normalizeRegion(item.image.erase) ? { erase: normalizeRegion(item.image.erase) } : {}),
        ...(item.image.expand ? { expand: valueIn(item.image.expand, 0, 0.5, 0) } : {}),
        ...(item.image.sharpen === true ? { sharpen: true } : {}),
      };
    }
    if (item.kind === 'video' && item.video) {
      const start = valueIn(item.video.start, 0, 86399.9, 0);
      normalized.video = {
        start,
        end:
          typeof item.video.end === 'number' && Number.isFinite(item.video.end)
            ? valueIn(item.video.end, start + 0.1, 86400, start + 0.1)
            : null,
        muted: item.video.muted === true,
        ...(item.video.sharpen === true ? { sharpen: true } : {}),
        ...(normalizeRegion(item.video.subtitles) ? { subtitles: normalizeRegion(item.video.subtitles) } : {}),
      };
    }
    items.push(normalized);
  }
  return {
    items,
    ...(Array.isArray(v.marks) ? { marks: v.marks.slice(0, MAX_CANVAS_MARKS).filter((mark) =>
      typeof mark?.id === 'string' && /^[\w-]{1,64}$/.test(mark.id) &&
      typeof mark.path === 'string' && mark.path.length <= 2400 &&
      /^M-?\d{1,6},-?\d{1,6}(?:L-?\d{1,6},-?\d{1,6})+$/.test(mark.path)) } : {}),
    ...(Array.isArray(v.hidden)
      ? { hidden: v.hidden.filter((key) => typeof key === 'string' && key.length <= 1100).slice(-48) }
      : {}),
    ...(typeof v.selected === 'string' && seen.has(v.selected) ? { selected: v.selected } : {}),
    ...(v.camera && typeof v.camera === 'object'
      ? {
          camera: {
            x: valueIn(v.camera.x, -400000, 400000, 0),
            y: valueIn(v.camera.y, -400000, 400000, 0),
            zoom: valueIn(v.camera.zoom, 0.05, 4, 1),
          },
        }
      : {}),
  };
}

export function addCanvasItems(
  board: CanvasState,
  inputs: CanvasInput[],
  select = true,
  automatic = false,
): CanvasState {
  const items = [...board.items];
  let selected = board.selected;
  let hidden = board.hidden;
  let changed = false;
  for (const input of inputs) {
    const key = itemKey(input.source);
    if (automatic && hidden?.includes(key)) continue;
    const existing = items.findIndex((item) => canvasItemKey(item) === key);
    if (existing >= 0) {
      const item = items[existing];
      if (input.group && !item.group && item.arranged) {
        items[existing] = { ...item, group: input.group };
        changed = true;
      }
      if (select) selected = key;
      continue;
    }
    if (items.length >= MAX_CANVAS_ITEMS) break;
    hidden = hidden?.filter((id) => id !== key);
    items.push({ ...input, name: input.name.slice(0, 240), arranged: true, frame: { x: 0, y: 0, w: 252, h: 164 } });
    changed = true;
    if (select) selected = key;
  }
  if (automatic && changed) {
    const groups = [...new Set(inputs.map((input) => input.group))];
    const order = new Map(inputs.map((item, index) => [itemKey(item.source), index]));
    const rank = (item: CanvasItem) => item.group && groups.includes(item.group) ? groups.indexOf(item.group) : groups.length;
    items.sort((a, b) => rank(a) - rank(b) ||
      (order.get(canvasItemKey(a)) ?? Infinity) - (order.get(canvasItemKey(b)) ?? Infinity));
  }
  return changed ? { ...board, items: layoutAutomatic(items), selected, ...(hidden ? { hidden } : {}) }
    : selected === board.selected ? board : { ...board, selected };
}

export function displayRatio(item: CanvasItem): number {
  if (!item.ratio) return item.frame.w / item.frame.h;
  const image = item.image;
  if (!image) return item.ratio;
  let ratio = item.ratio * (100 - image.crop.left - image.crop.right) /
    (100 - image.crop.top - image.crop.bottom);
  if (image.turns % 2) ratio = 1 / ratio;
  return clamp(ratio, 0.02, 100);
}

/** Pack each turn into separate image and video rows without distorting any media. */
export function packRows(items: CanvasItem[], x: number, top: number, separateImports = true): Map<string, Frame> {
  const rows = new Map<string, CanvasItem[]>();
  const groups = new Set(items.map((item) => item.group || ''));
  for (const group of groups) {
    const entries = items.filter((item) => (item.group || '') === group);
    if (!group && !separateImports) rows.set('imports', entries);
    else for (const kind of ['image', 'video'] as const) {
      const matching = entries.filter((item) => item.kind === kind);
      if (matching.length) rows.set(`${group}:${kind}`, matching);
    }
  }
  const positions = new Map<string, Frame>();
  let y = top;
  for (const row of rows.values()) {
    for (let i = 0; i < row.length; i += 4) {
      let left = x;
      const entries = row.slice(i, i + 4);
      const h = Math.min(172, ...entries.map((item) => 300 / displayRatio(item)));
      for (const item of entries) {
        const ratio = displayRatio(item);
        const w = h * ratio;
        positions.set(canvasItemKey(item), { x: left, y, w, h });
        left += w + 12;
      }
      y += h + 36;
    }
  }
  return positions;
}

export function layoutAutomatic(items: CanvasItem[]) {
  const manual = items.filter((item) => !item.arranged);
  const positions = packRows(items.filter((item) => item.arranged), 0, 0, false);
  const rows = new Map<number, Frame[]>();
  for (const frame of positions.values()) {
    const row = rows.get(frame.y) ?? [];
    row.push(frame);
    rows.set(frame.y, row);
  }
  let offset = 0;
  for (const [y, row] of rows) {
    const endX = row.at(-1)!.x + row.at(-1)!.w;
    const height = row[0].h;
    while (true) {
      const obstacles = manual.filter(({ frame }) => frame.x + frame.w > -8 && frame.x < endX + 8 &&
        frame.y + frame.h + 24 > y + offset && frame.y - 24 < y + offset + height);
      if (!obstacles.length) break;
      offset = Math.max(...obstacles.map(({ frame }) => frame.y + frame.h + 26 - y));
    }
    for (const frame of row) frame.y += offset;
  }
  return items.map((item) => {
    const frame = positions.get(canvasItemKey(item));
    return frame ? { ...item, frame } : item;
  });
}
