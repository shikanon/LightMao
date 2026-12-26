import type { Asset, GenerationJob } from '../../../../packages/shared/types';
import { api, authenticatedFetch } from '../api';
import { canvasItemFile, readMedia } from './media-canvas-io';
import type { CanvasInput, CanvasItem, MediaRegion } from './media-canvas-state';

export type CanvasPoint = { x: number; y: number };
export type PictureMask = { region?: MediaRegion; strokes: CanvasPoint[][] };
export type CanvasGeneration =
  | { type: 'edit'; prompt: string; mask: PictureMask; references: File[] }
  | { type: 'expand'; margin: number }
  | { type: 'extend'; prompt: string; duration: number };

const canvas = (w: number, h: number) => {
  const element = document.createElement('canvas');
  element.width = Math.max(1, Math.round(w));
  element.height = Math.max(1, Math.round(h));
  return element;
};
const png = (element: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) => element.toBlob((blob) =>
    blob ? resolve(blob) : reject(Error('无法准备参考图片。')), 'image/png'));
const paintMask = (context: CanvasRenderingContext2D, mask: PictureMask, w: number, h: number) => {
  if (mask.region) {
    const { x, y, w: width, h: height } = mask.region;
    context.fillRect(x * w, y * h, width * w, height * h);
  }
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = Math.max(6, Math.min(w, h) * 0.065);
  for (const stroke of mask.strokes) {
    context.beginPath();
    stroke.forEach((point, index) => index
      ? context.lineTo(point.x * w, point.y * h)
      : context.moveTo(point.x * w, point.y * h));
    context.stroke();
  }
};
const loadImage = async (blob: Blob, signal: AbortSignal) => {
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    signal.throwIfAborted();
    return image;
  } finally { URL.revokeObjectURL(url); }
};
async function upload(file: File, signal: AbortSignal): Promise<Asset> {
  const form = new FormData();
  form.append('file', file);
  return api<Asset>('/api/assets', {
    method: 'POST', body: form, signal, headers: { 'x-lightmao-upload-intent': crypto.randomUUID() },
  });
}

function waitEvent(target: HTMLVideoElement, type: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cleanup = () => {
      target.removeEventListener(type, done);
      target.removeEventListener('error', error);
      signal.removeEventListener('abort', abort);
    };
    const done = () => { cleanup(); resolve(); };
    const error = () => { cleanup(); reject(Error('无法解码参考视频。')); };
    const abort = () => { cleanup(); reject(signal.reason); };
    target.addEventListener(type, done);
    target.addEventListener('error', error);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function tailFrame(item: CanvasItem, scope: Scope, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const source = await readMedia(item.source, scope.sessionId, scope.projectId, deadline);
  const url = URL.createObjectURL(source);
  const player = document.createElement('video');
  player.preload = 'auto';
  player.muted = true;
  try {
    const metadata = waitEvent(player, 'loadedmetadata', deadline);
    player.src = url;
    await metadata;
    const end = Math.min(item.video?.end ?? player.duration, player.duration);
    if (!Number.isFinite(end) || !player.videoWidth || !player.videoHeight)
      throw Error('无法确定原视频的末帧。');
    const time = Math.max(0, end - 0.045);
    if (time > 0.01) {
      const seek = waitEvent(player, 'seeked', deadline);
      player.currentTime = time;
      await seek;
    } else if (player.readyState < 2) await waitEvent(player, 'loadeddata', deadline);
    const scale = Math.min(1, 1440 / Math.max(player.videoWidth, player.videoHeight));
    const image = canvas(player.videoWidth * scale, player.videoHeight * scale);
    image.getContext('2d')!.drawImage(player, 0, 0, image.width, image.height);
    return new File([await png(image)], '原视频末帧.png', { type: 'image/png' });
  } finally {
    player.removeAttribute('src');
    player.load();
    URL.revokeObjectURL(url);
  }
}

type Scope = { projectId: string; sessionId: string; profile?: 'content-creation' };

async function pictureGuide(item: CanvasItem, job: Exclude<CanvasGeneration, { type: 'extend' }>, scope: Scope, signal: AbortSignal) {
  const image = await loadImage(await canvasItemFile(item, scope.sessionId, scope.projectId, signal), signal);
  const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
  const margin = job.type === 'expand' ? job.margin : 0;
  const guide = canvas(image.naturalWidth * scale * (1 + margin * 2), image.naturalHeight * scale * (1 + margin * 2));
  const { width: w, height: h } = guide;
  const offset = margin / (1 + margin * 2);
  const cx = w * offset, cy = h * offset;
  const context = guide.getContext('2d')!;
  if (margin) { context.fillStyle = '#d5d5d5'; context.fillRect(0, 0, w, h); }
  context.drawImage(image, cx, cy, w - 2 * cx, h - 2 * cy);
  const mask = job.type === 'edit' ? job.mask : undefined;
  const limited = mask && (mask.region || mask.strokes.length);
  if (limited) {
    context.fillStyle = '#2980ff55';
    context.strokeStyle = '#2980ff99';
    paintMask(context, mask, w, h);
  }
  const prompt = job.type === 'expand'
    ? `以输入图为准进行扩图。中央原始画面位置、物体与透视保持不变，四周浅灰色边带是要自然补绘的区域，延展场景和光照。每侧约为原图尺寸的 ${Math.round(margin * 100)}%。输出整幅完成的画面，不留灰边、不添加文字。`
    : `${job.prompt}${limited ? '\n蓝色标记指明唯一要修改的范围；擦掉标记，只编辑蓝色覆盖区域，保持画幅、镜头与其他位置不变。' : ''}`;
  return {
    file: new File([await png(guide)], '画布编辑参考.png', { type: 'image/png' }),
    ratio: w / h,
    prompt,
    // The provider accepts reference images, not a mask. Use the selected mask
    // locally to keep unselected pixels intact in the final result.
    compose: limited || margin ? async (asset: Asset) => {
      const generated = await loadImage(await readMedia({ type: 'asset', id: asset.id }, scope.sessionId, scope.projectId, signal), signal);
      const result = canvas(w, h), output = result.getContext('2d')!;
      if (margin) {
        output.drawImage(generated, 0, 0, w, h);
        output.drawImage(image, cx, cy, w - 2 * cx, h - 2 * cy);
      } else if (mask) {
        const patch = canvas(w, h), layer = patch.getContext('2d')!;
        paintMask(layer, mask, w, h);
        layer.globalCompositeOperation = 'source-in';
        layer.drawImage(generated, 0, 0, w, h);
        output.drawImage(image, 0, 0, w, h);
        output.drawImage(patch, 0, 0);
      }
      return png(result);
    } : undefined,
  };
}

async function lookup(requestId: string, signal: AbortSignal) {
  try { return await api<GenerationJob>(`/api/generations/by-request/${encodeURIComponent(requestId)}`, { signal }); }
  catch { return undefined; }
}

export async function generateCanvasItem(
  item: CanvasItem, job: CanvasGeneration, scope: Scope, signal: AbortSignal,
  status: (label: string) => void, saveLocal: (file: File, kind: CanvasInput['kind']) => Promise<CanvasInput>,
): Promise<CanvasInput> {
  const isVideo = job.type === 'extend';
  const guide = isVideo ? undefined : await pictureGuide(item, job, scope, signal);
  const file = guide?.file ?? await tailFrame(item, scope, signal);
  const reference = await upload(file, signal);
  const extra: string[] = [];
  if (job.type === 'edit') for (const image of job.references) extra.push((await upload(image, signal)).id);
  const label = job.type === 'edit' ? '改图' : job.type === 'expand' ? '扩图' : '续片';
  const name = `${item.name.replace(/\.[^.]+$/, '').slice(0, 86)} · ${label}.${isVideo ? 'mp4' : 'png'}`;
  const requestId = `canvas:${crypto.randomUUID()}`;
  const prompt = isVideo
    ? `以参考图为视频的首帧，保持同一机位或自然衔接、角色外观和场景风格，连续向后推进。${job.prompt || '延续原画面动作与运镜，不重放、不切黑。'}`
    : guide!.prompt;
  status('正在提交生成…');
  let receipt: GenerationJob;
  try {
    receipt = await api<GenerationJob>('/api/generations', {
      method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      body: JSON.stringify({ ...scope, requestId, name, prompt, kind: isVideo ? 'video' : 'image',
        referenceAssetId: reference.id, ...(extra.length ? { additionalReferenceAssetIds: extra } : {}),
        ...(isVideo ? { duration: job.duration } : {}) }),
    });
  } catch (reason) {
    // Check the original submission after an interrupted response. Never issue a second POST.
    if ((reason as { status?: number }).status && (reason as { status: number }).status < 500) throw reason;
    const found = await lookup(requestId, signal);
    if (!found) throw Error('未能确认生成请求。请到「媒体任务」核对原任务。');
    receipt = found;
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8 * 60 * 1000)]);
  while (!['failed', 'unknown', 'completed'].includes(receipt.status)) {
    status(receipt.status === 'queued' ? '排队等待生成…' : '正在生成…');
    receipt = await api<GenerationJob>(`/api/generations/${encodeURIComponent(receipt.id)}?wait=15000`, { signal: deadline });
  }
  if (receipt.status !== 'completed' || !receipt.asset)
    throw Error(receipt.error || (receipt.status === 'unknown' ? '结果待确认，请到「媒体任务」查看。' : '生成未完成。'));
  if (isVideo) {
    status('正在拼接原片与续片…');
    try {
      const form = new FormData();
      const [original, tail] = await Promise.all([
        canvasItemFile(item, scope.sessionId, scope.projectId, signal),
        readMedia({ type: 'asset', id: receipt.asset.id }, scope.sessionId, scope.projectId, signal),
      ]);
      form.append('original', original, original.name);
      form.append('tail', tail, '续片.mp4');
      const result = await authenticatedFetch(`/local/sessions/${encodeURIComponent(scope.sessionId)}/canvas/join-video`, {
        method: 'POST', body: form, signal: AbortSignal.any([signal, AbortSignal.timeout(195_000)]),
      });
      if (!result.ok) throw Error('本机未能拼接视频。');
      const combined = `${name.replace(/ · 续片\.mp4$/, '')} · 延长版.mp4`;
      return { ...await saveLocal(new File([await result.blob()], combined, { type: 'video/mp4' }), 'video'), ratio: item.ratio };
    } catch {
      signal.throwIfAborted();
      // The generated clip is already saved and usable even when local transcoding fails.
    }
  }
  if (guide?.compose) {
    status('正在合成选区…');
    const composed = await guide.compose(receipt.asset);
    return { ...await saveLocal(new File([composed], name, { type: 'image/png' }), 'image'), ratio: guide.ratio };
  }
  return { source: { type: 'asset', id: receipt.asset.id }, name, kind: isVideo ? 'video' : 'image', ratio: guide?.ratio ?? item.ratio };
}
