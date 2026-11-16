import type { Store } from '../../packages/shared/store.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { readReferenceWindowFrame, referenceWindowIntentSchema } from './reference-window-contract.ts';

export type ReferenceVisualWindowBinding = {
  referenceId: string;
  windowIntentId: string;
  sourceSha256: string;
  sampleSha256: string;
  decoderSha256: string;
  sourceDimensions: { width: number; height: number };
  window: {
    startSeconds: number;
    durationSeconds: number;
    crop: { x: number; y: number; width: number; height: number } | null;
  };
  frames: { frameId: string; requestedSeconds: number; seconds: number; sha256: string; bytes: number }[];
};

/** An explicit saved still-image namespace. Neither a continuous-video
 * intent nor a model's timestamp can select or substitute these pixels. */
export function selectReferenceVisualWindowFrames(
  store: Pick<Store, 'get'>,
  owner: string,
  reference: ReferenceMedia,
  windowIntentId: string,
  frameIds: readonly string[],
) {
  const missing = (): never => {
    throw Object.assign(Error(
      '参考静帧窗口或所选帧不存在、不属于当前原片或已变化。请使用已保存静帧的frameSelection；' +
      '连续videoWindow不是静帧窗口，未回退到概览或邻近时间。',
    ), { statusCode: 409, code: 'REFERENCE_WINDOW_FRAME_MISSING', submission: 'not_started' });
  };
  const saved = referenceWindowIntentSchema.safeParse(
    store.get('reference-window-observation-intent', windowIntentId, owner),
  );
  if (!saved.success || !frameIds.length || frameIds.length > 5 ||
    new Set(frameIds).size !== frameIds.length) missing();
  const intent = saved.data!;
  const selected = frameIds.map(frameId => {
    const frame = readReferenceWindowFrame(store, owner, reference, windowIntentId, frameId);
    if (!frame) missing();
    return frame!;
  }).sort((a, b) => a.frame.seconds - b.frame.seconds || a.frame.id.localeCompare(b.frame.id));
  const { sample } = intent;
  const binding: ReferenceVisualWindowBinding = {
    referenceId: reference.id, windowIntentId, sourceSha256: reference.sha256,
    sampleSha256: selected[0].window.sampleSha256, decoderSha256: sample.decoderSha256,
    sourceDimensions: { width: sample.width, height: sample.height },
    window: {
      startSeconds: sample.window.startSeconds, durationSeconds: sample.window.durationSeconds,
      crop: sample.window.crop || null,
    },
    frames: selected.map(({ frame }) => ({
      frameId: frame.id, requestedSeconds: sample.frames[Number(frame.id.slice(6))].requestedSeconds,
      seconds: frame.seconds, sha256: frame.sha256, bytes: frame.bytes,
    })),
  };
  return { frames: selected.map(({ frame }) => frame), binding };
}
