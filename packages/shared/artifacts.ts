export const MAX_CANVAS_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_VIDEO_EXPORT_SECONDS = 300;
export const CANVAS_DOCUMENT_EXTENSION = '.lightmao-canvas';
export const CANVAS_DOCUMENT_MIME = 'application/vnd.lightmao.canvas+json';
export const isCanvasDocument = (path: string) => /\.lightmao-canvas(?:\.json)?$/i.test(path);
export const isWebDocument = (path: string) => /\.html$/i.test(path);
export const MAX_CANVAS_DOCUMENT_BYTES = 256 * 1024;
export const MAX_PDF_PREVIEW_BYTES = 64 * 1024 * 1024;
export const MAX_DOCX_PREVIEW_BYTES = 24 * 1024 * 1024;

export interface ProjectArtifact {
  id: string;
  projectId: string;
  path: string;
  name: string;
  kind: 'image' | 'video' | 'audio' | 'model' | 'text' | 'canvas' | 'pdf' | 'docx';
  mime: string;
  bytes: number;
  sha256: string;
  createdAt: string;
  expiresAt: string;
}
