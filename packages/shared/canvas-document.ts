import { MAX_CANVAS_ITEMS, MAX_CANVAS_MARKS, normalizeCanvas, type CanvasState } from './media-canvas-state.ts';

export type CanvasDocumentScope = { projectId: string; sessionId: string };
export type CanvasDocument = CanvasDocumentScope & {
  format: 'lightmao-canvas';
  version: 1;
  items: CanvasState['items'];
  marks?: CanvasState['marks'];
};

const id = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function canvasDocument({ projectId, sessionId }: CanvasDocumentScope, board: CanvasState): CanvasDocument {
  const { items, marks } = normalizeCanvas(board);
  return { format: 'lightmao-canvas', version: 1, projectId, sessionId, items, ...(marks?.length ? { marks } : {}) };
}

export function parseCanvasDocument(value: unknown, projectId: string) {
  if (!value || typeof value !== 'object' || (value as CanvasDocument).format !== 'lightmao-canvas')
    throw Error('这不是 LightMao 画布文件。');
  const doc = value as CanvasDocument;
  if (doc.version !== 1) throw Error('当前版本无法读取此画布格式。');
  if (doc.projectId !== projectId) throw Error('请在原项目中打开此画布，以读取引用的素材。');
  if (typeof doc.sessionId !== 'string' || !id.test(doc.sessionId) || !Array.isArray(doc.items) ||
    doc.items.length > MAX_CANVAS_ITEMS ||
    (doc.marks !== undefined && (!Array.isArray(doc.marks) || doc.marks.length > MAX_CANVAS_MARKS)))
    throw Error('画布文件内容不完整。');
  // V1 exports made before per-item scopes used the document's session.
  const next = canvasDocument({ projectId, sessionId: doc.sessionId }, {
    items: doc.items.map((item) => item?.source?.type === 'local' && !item.source.sessionId
      ? { ...item, source: { ...item.source, sessionId: doc.sessionId } } : item),
    marks: doc.marks,
  });
  if (next.items.length !== doc.items.length || (next.marks?.length ?? 0) !== (doc.marks?.length ?? 0))
    throw Error('画布文件中有无效或重复的内容。');
  return next;
}
