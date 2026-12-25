import { useEffect, useState } from 'react';
import { api, authenticatedFetch, currentAuthUser } from '../api';
import { applyImageEffects } from './media-image-effects';
import {
  MAX_CANVAS_FILE_BYTES,
  MAX_VIDEO_EXPORT_SECONDS,
  type ProjectArtifact,
} from '../../../../packages/shared/artifacts';
import {
  itemKey,
  defaultImage,
  defaultVideo,
  type CanvasInput,
  type CanvasItem,
  type CanvasSource,
  type ImageEdit,
  type VideoEdit,
} from './media-canvas-state';

export const forestImageUrl = '/assets/forest.png';
export const forestImage: CanvasInput = {
  source: { type: 'builtin', id: 'forest' }, kind: 'image', name: '森林入口.png',
};

const localMediaPath = (session: string, id: string) =>
  `/local/sessions/${encodeURIComponent(session)}/canvas/media/${encodeURIComponent(id)}`;
export async function saveCanvasFile(
  session: string,
  id: string,
  file: File,
  kind: CanvasItem['kind'],
) {
  const mime = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    svg: 'image/svg+xml',
    mov: 'video/quicktime',
    qt: 'video/quicktime',
  } as Record<string, string>;
  const ext = file.name.toLowerCase().split('.').at(-1) ?? '';
  const content = file.type.startsWith(`${kind}/`)
    ? file
    : file.slice(0, file.size, mime[ext] || `${kind}/${ext}`);
  const form = new FormData();
  form.append('media', content, file.name);
  await api(localMediaPath(session, id), { method: 'POST', body: form });
}

export async function readMedia(
  source: CanvasSource,
  sessionId: string,
  projectId: string,
  signal: AbortSignal,
  original = false,
): Promise<Blob> {
  if (source.type === 'builtin') {
    const response = await fetch(forestImageUrl, { signal });
    if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/'))
      throw Error('无法加载森林入口概念图');
    return response.blob();
  }
  let path: string;
  if (source.type === 'project') {
    const snapshot = await api<ProjectArtifact>(
      `/local/projects/${encodeURIComponent(projectId)}/artifacts`,
      {
        method: 'POST',
        body: JSON.stringify({ path: source.path, sessionId: sessionId || undefined }),
        signal,
      },
    );
    path = `/local/artifacts/${encodeURIComponent(snapshot.id)}/content`;
  } else if (source.type === 'local') path = `${localMediaPath(source.sessionId || sessionId, source.id)}?projectId=${encodeURIComponent(projectId)}`;
  else if (source.type === 'reference')
    path = `/local/references/${encodeURIComponent(source.id)}/${original ? 'canvas-original' : 'preview'}`;
  else if (source.localAttachment)
    path = `/local/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(source.id)}/content`;
  else path = `/api/assets/${encodeURIComponent(source.id)}/content`;
  const response = await authenticatedFetch(path, { signal });
  if (!response.ok)
    throw Error((await response.json().catch(() => ({}))).error || '无法读取素材，请重试。');
  return response.blob();
}

type MediaLease = { task: Promise<{ blob: Blob; url: string }>; abort: AbortController; users: number; url?: string };
const leases = new Map<string, MediaLease>();

export function useCanvasMedia(
  item: CanvasInput,
  sessionId: string,
  projectId: string,
  enabled: boolean,
) {
  const [attempt, retry] = useState(0);
  const key = JSON.stringify([currentAuthUser(), sessionId, projectId, itemKey(item.source), attempt]);
  const [state, setState] = useState<{ key: string; blob?: Blob; url?: string; error?: string }>();
  useEffect(() => {
    if (!enabled) return;
    let lease = leases.get(key);
    if (!lease) {
      const abort = new AbortController();
      const entry: MediaLease = { abort, users: 0, task: readMedia(item.source, sessionId, projectId, abort.signal)
        .then((blob) => {
          abort.signal.throwIfAborted();
          entry.url = URL.createObjectURL(blob);
          return { blob, url: entry.url };
        }) };
      leases.set(key, entry);
      lease = entry;
    }
    const entry = lease;
    entry.users++;
    let mounted = true;
    void entry.task.then((value) => {
      if (mounted) setState({ key, ...value });
    }, (error) => {
      if (mounted) setState({ key, error: error?.message || '无法读取素材。' });
    });
    return () => {
      mounted = false;
      if (--entry.users) return;
      leases.delete(key);
      entry.abort.abort();
      if (entry.url) URL.revokeObjectURL(entry.url);
    };
  }, [key, enabled]);
  const media = enabled && state?.key === key ? state : undefined;
  return { ...media, retry: () => retry((n) => n + 1) };
}

export const hasImageEdit = (image?: ImageEdit) => !!image && Boolean(
  image.turns || image.flip || Object.values(image.crop).some(Boolean) ||
  image.background || image.erase || image.expand || image.sharpen,
);
export const hasVideoEdit = (video?: VideoEdit) => !!video && Boolean(
  video.start || video.end !== null || video.muted || video.sharpen || video.subtitles,
);

export function drawCanvasImage(
  target: HTMLCanvasElement,
  source: HTMLImageElement,
  edit: ImageEdit,
  limit = 4096,
) {
  const { left, right, top, bottom } = edit.crop;
  const x = Math.round((source.naturalWidth * left) / 100);
  const y = Math.round((source.naturalHeight * top) / 100);
  const width = Math.max(1, Math.round((source.naturalWidth * (100 - right)) / 100) - x);
  const height = Math.max(1, Math.round((source.naturalHeight * (100 - bottom)) / 100) - y);
  const scale = Math.min(1, limit / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)),
    h = Math.max(1, Math.round(height * scale));
  target.width = edit.turns % 2 ? h : w;
  target.height = edit.turns % 2 ? w : h;
  const ctx = target.getContext('2d');
  if (!ctx) throw Error('当前浏览器无法处理图片。');
  ctx.translate(target.width / 2, target.height / 2);
  if (edit.flip) ctx.scale(-1, 1);
  ctx.rotate((edit.turns * Math.PI) / 2);
  ctx.drawImage(source, x, y, width, height, -w / 2, -h / 2, w, h);
  ctx.resetTransform();
  applyImageEffects(target, edit, limit);
}

export const editedImageBlob = (source: HTMLImageElement, edit: ImageEdit) => {
  const canvas = document.createElement('canvas');
  const processing = edit.background || edit.erase || edit.expand || edit.sharpen;
  drawCanvasImage(canvas, source, edit, processing ? 4096 : 8192);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(Error('无法导出图片。'))), 'image/png'),
  );
};

export async function editedVideoBlob(
  sessionId: string,
  blob: Blob,
  edit: VideoEdit,
  duration: number,
  signal: AbortSignal,
) {
  if (blob.size > MAX_CANVAS_FILE_BYTES) throw Error('导出源视频最大为 256 MiB。');
  const end = Math.min(edit.end ?? duration, duration);
  if (
    !Number.isFinite(end) ||
    end - edit.start < 0.0999 ||
    end - edit.start > MAX_VIDEO_EXPORT_SECONDS + 0.000001
  )
    throw Error('请先将视频截取为 0.1 秒至 5 分钟的片段。');
  const form = new FormData();
  form.append('video', blob, 'source');
  const query = new URLSearchParams({
    start: String(edit.start),
    end: String(end),
    muted: String(edit.muted),
    ...(edit.sharpen ? { sharpen: 'true' } : {}),
    ...(edit.subtitles ? { subtitles: [edit.subtitles.x, edit.subtitles.y, edit.subtitles.w, edit.subtitles.h]
      .map((value) => value.toFixed(5)).join(',') } : {}),
  });
  const response = await authenticatedFetch(
    `/local/sessions/${encodeURIComponent(sessionId)}/canvas/export-video?${query}`,
    {
      method: 'POST',
      body: form,
      signal,
    },
  );
  if (!response.ok)
    throw Error((await response.json().catch(() => ({}))).error || '视频导出失败。');
  return response.blob();
}

async function decode<T extends HTMLImageElement | HTMLVideoElement>(
  blob: Blob, element: T, signal: AbortSignal, use: (element: T) => Promise<Blob>,
) {
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      const ready = element instanceof HTMLImageElement ? 'load' : 'loadedmetadata';
      const detach = () => {
        signal.removeEventListener('abort', abort);
        element.removeEventListener(ready, load);
        element.removeEventListener('error', error);
      };
      const load = () => { detach(); resolve(); };
      const error = () => { detach(); reject(Error('无法解码此素材。')); };
      const abort = () => { detach(); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      element.addEventListener(ready, load, { once: true });
      element.addEventListener('error', error, { once: true });
      element.src = url;
    });
    return await use(element);
  } finally {
    element.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
}

export async function canvasItemFile(
  item: CanvasItem, sessionId: string, projectId: string, signal: AbortSignal,
  source?: Blob, videoDuration?: number, imageSource?: HTMLImageElement,
): Promise<File> {
  const imageEdit = item.image ?? defaultImage, videoEdit = item.video ?? defaultVideo;
  const edited = item.kind === 'image' ? hasImageEdit(imageEdit) : hasVideoEdit(videoEdit);
  const original = item.source.type === 'reference'
    ? await readMedia(item.source, sessionId, projectId, signal, true)
    : source ?? await readMedia(item.source, sessionId, projectId, signal);
  if (!edited) return new File([original], item.name, {
    type: item.source.type === 'reference' ? 'video/mp4' : original.type,
  });
  let blob: Blob;
  if (item.kind === 'image') {
    blob = imageSource
      ? await editedImageBlob(imageSource, imageEdit)
      : await decode(original, new Image(), signal, (image) => editedImageBlob(image, imageEdit));
  } else {
    const transcode = (duration: number) => editedVideoBlob(sessionId, original, videoEdit, duration, signal);
    if (typeof videoDuration === 'number' && Number.isFinite(videoDuration)) blob = await transcode(videoDuration);
    else {
      const preview = item.source.type === 'reference'
        ? await readMedia(item.source, sessionId, projectId, signal) : original;
      const player = document.createElement('video');
      player.preload = 'metadata';
      blob = await decode(preview, player, signal, (video) => transcode(video.duration));
    }
  }
  signal.throwIfAborted();
  const name = item.name.replace(/\.[^.]+$/, '') || '素材';
  return new File([blob], `${name}-编辑.${item.kind === 'image' ? 'png' : 'mp4'}`, { type: blob.type });
}

export function downloadCanvasBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
