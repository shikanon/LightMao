import { CANVAS_DOCUMENT_MIME, MAX_CANVAS_DOCUMENT_BYTES } from '../../../../packages/shared/artifacts';
import { canvasDocument, parseCanvasDocument, type CanvasDocumentScope } from '../../../../packages/shared/canvas-document';
import type { CanvasState } from './media-canvas-state';

export function createCanvasDocument(scope: CanvasDocumentScope, board: CanvasState) {
  return new Blob([JSON.stringify(canvasDocument(scope, board)) + '\n'], { type: CANVAS_DOCUMENT_MIME });
}

export async function readCanvasDocument(url: string, projectId: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  const blob = await response.blob();
  if (!response.ok || blob.size > MAX_CANVAS_DOCUMENT_BYTES) throw Error('无法读取此画布文件。');
  let value: unknown;
  try { value = JSON.parse(await blob.text()); } catch { throw Error('画布文件内容损坏。'); }
  return parseCanvasDocument(value, projectId);
}
