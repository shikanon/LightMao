const issueKeys = ['emptyFrames', 'edgeTouchFrames', 'clippedFrames', 'opaqueFrames'] as const;
export type GameAssetQaCounts = { frameCount: number } & Record<
  (typeof issueKeys)[number],
  number | 'unknown'
>;

/** Only independent static cells can be used separately from the bundle. */
export function isStaticTileSheet({ kind, usage }: { kind?: unknown; usage?: unknown }) {
  return (
    (kind === 'icon_sheet' && usage !== 'animation') ||
    (kind === 'sprite_sheet' && usage === 'tiles')
  );
}

/** Summarize an original prepare receipt. Missing/malformed evidence is never
 * interpreted as zero, and these historical counts grant no visual acceptance. */
export function gameAssetQaCounts(value: unknown): GameAssetQaCounts | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { frameCount, qaSummary } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(frameCount) || Number(frameCount) < 1 || Number(frameCount) > 128)
    return;
  const qa =
    qaSummary && typeof qaSummary === 'object' && !Array.isArray(qaSummary)
      ? (qaSummary as Record<string, unknown>)
      : {};
  return {
    frameCount: Number(frameCount),
    ...Object.fromEntries(
      issueKeys.map((key) => {
        const indices = qa[key];
        const valid =
          Array.isArray(indices) &&
          indices.length <= Number(frameCount) &&
          indices.every(
            (index) => Number.isSafeInteger(index) && index >= 0 && index < Number(frameCount),
          ) &&
          new Set(indices).size === indices.length;
        return [key, valid ? indices.length : 'unknown'];
      }),
    ),
  } as GameAssetQaCounts;
}

/** A one-shot effect may fade through low alpha into entirely blank final
 * frames. The same allowance cannot cover an empty middle or clipped motion. */
export function terminalEffectFade(frames: readonly {
  alphaMax: number;
  alphaWeightedCoverage: number;
  empty: boolean;
  edgeTouchPixels: number;
  clippedPixels: number;
  resize?: { sourceQa: { edgeTouchPixels: number } };
}[]) {
  const lastStrong = frames.findLastIndex((frame) => frame.alphaMax >= 128);
  if (lastStrong < 0 || !frames.at(-1)?.empty) return;
  const first = frames[lastStrong + 1];
  if (!first || first.empty || first.alphaMax === 0) return;
  const firstFrame = lastStrong + 1;
  const tail = frames.slice(firstFrame);
  let previousCoverage = frames[lastStrong].alphaWeightedCoverage;
  let becameEmpty = false;
  const faintFrames: number[] = [], emptyFrames: number[] = [];
  for (const [offset, frame] of tail.entries()) {
    if (
      frame.edgeTouchPixels || frame.resize?.sourceQa.edgeTouchPixels || frame.clippedPixels ||
      (becameEmpty && !frame.empty) ||
      frame.alphaWeightedCoverage > previousCoverage * 1.06
    ) return;
    previousCoverage = frame.alphaWeightedCoverage;
    if (frame.empty) {
      becameEmpty = true;
      emptyFrames.push(firstFrame + offset);
    } else faintFrames.push(firstFrame + offset);
  }
  return { firstFrame, lastFrame: frames.length - 1, faintFrames, emptyFrames };
}

/** Point dense review at the strongest real pixel defect of each contiguous span.
 * CFR output indices locate the source window approximately; the review decodes
 * the source again and records actual PTS. */
export function motionEdgeReviewWindows(
  frames: readonly {
    edgeTouchPixels: number;
    clippedPixels: number;
    resize?: { sourceQa: { edgeTouchPixels: number } };
  }[],
  fps: number,
  durationSeconds: number,
) {
  const runs: { firstFrame: number; lastFrame: number; peakFrame: number; affectedPixels: number }[] = [];
  for (const [index, frame] of frames.entries()) {
    const affectedPixels = Math.max(
      frame.edgeTouchPixels,
      frame.resize?.sourceQa.edgeTouchPixels ?? 0,
      frame.clippedPixels,
    );
    if (!affectedPixels) continue;
    const current = runs.at(-1);
    if (!current || current.lastFrame !== index - 1) {
      runs.push({ firstFrame: index, lastFrame: index, peakFrame: index, affectedPixels });
      continue;
    }
    current.lastFrame = index;
    if (affectedPixels > current.affectedPixels) {
      current.peakFrame = index;
      current.affectedPixels = affectedPixels;
    }
  }
  return runs
    .sort((a, b) => b.affectedPixels - a.affectedPixels || a.firstFrame - b.firstFrame)
    .slice(0, 3)
    .flatMap((run) => {
      const peak = Math.min(run.peakFrame / fps, Math.max(0, durationSeconds - 0.04));
      const start = Math.max(0, Math.floor((peak - 0.24) * 1000));
      const end = Math.min(Math.floor(durationSeconds * 1000), Math.ceil((peak + 0.24) * 1000));
      if (end - start < 100) return [];
      return [{
        ...run,
        candidateWindow: { startSeconds: start / 1000, durationSeconds: (end - start) / 1000, frameCount: 8 },
      }];
    });
}
