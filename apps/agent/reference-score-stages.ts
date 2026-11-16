import type { PerceptionJob, ReferenceMedia } from '../../packages/shared/perception.ts';

type Stage = 'lineup' | 'draft' | 'combat' | 'combat-choice' | 'result' | 'outside';

export type ReferenceScoreStage = {
  frameId: string;
  stage: Stage;
  wave?: number;
  confidence: number;
};

/** A supplement derived after import cannot change an existing overview request. */
export function referenceOverviewFrames(frames: ReferenceMedia['frames']) {
  return frames.filter(({ sampling }) => sampling !== 'score-tail-v1');
}

export function observedScoreStage(text: string): Stage | undefined {
  // Match explicit on-screen states. General mentions of skills or combat
  // can refer to the background of a different screen.
  if (/^(?:\d+(?:\.\d+)?\s*秒(?:时)?[，,：:\s]*)?(?:(?:游戏)?(?:画面|录屏|视频)(?:已|随后|最后)?(?:切(?:换)?(?:到|至|为)|被)|显示|这是)\s*(?:手机|iOS|安卓)?系统(?:控制|通知)中心/u.test(text))
    return 'outside';
  if (/战斗前强化选择|战前(?:强化|技能)选择|战前选技|战斗前获得\d+轮强化|pre[- ]battle (?:skill|perk|upgrade) selection/iu.test(text))
    return 'draft';
  if (/布阵界面|战前阵容(?:界面|配置)|出战阵容|阵容(?:确认|选择|配置)界面|(?:team|party|roster) (?:selection|setup) screen/iu.test(text))
    return 'lineup';
  if (/战斗结算(?:页|界面)|胜利结算|结算界面|victory screen|results screen/iu.test(text))
    return 'result';
  if (/战(?:斗)?中(?:弹出)?(?:技能选择|选技|三选一)|in[- ]combat (?:skill|perk|upgrade) selection/iu.test(text))
    return 'combat-choice';
  if (/已进入战斗界面|战斗(?:已开始|继续|进行中|推进到|仍?为)|^(?:combat|battle) (?:has started|begins|continues)/iu.test(text))
    return 'combat';
}

/** Only the exact overview of these original frames can guide sampling.
 * Descriptions are read as data and never forwarded as instructions. */
export function referenceScoreStages(
  reference: Pick<ReferenceMedia, 'id' | 'projectId' | 'sha256' | 'frames'>,
  overviewJobId: string,
  overview: PerceptionJob,
): ReferenceScoreStage[] {
  const observations = overview.result?.observations;
  const manifest = overview.inputManifest;
  const frames = referenceOverviewFrames(reference.frames);
  if (
    overview.id !== overviewJobId || overview.purpose !== 'vision' ||
    overview.requestId !== `reference:${reference.id}:vision` ||
    overview.projectId !== reference.projectId || overview.sourceVersion !== reference.sha256 ||
    overview.status !== 'completed' || !Array.isArray(observations) || observations.length > 32 ||
    !Array.isArray(manifest) || manifest.length !== frames.length ||
    !manifest.length || manifest.length > 12
  ) return [];
  const source = new Map(frames.map((frame) => ['reference-' + frame.id, frame]));
  if (new Set(manifest.map(({ id }) => id)).size !== manifest.length ||
    manifest.some(({ id, kind, sha256, bytes, seconds }) => {
      const frame = source.get(id);
      return !frame || kind !== 'image' || frame.sha256 !== sha256 ||
        frame.bytes !== bytes || frame.seconds !== seconds;
    })
  ) return [];

  const byFrame = new Map<string, ReferenceScoreStage>();
  const conflicts = new Set<string>();
  for (const observation of observations) {
    const frame = source.get(observation.evidenceId);
    if (!frame || !Number.isFinite(observation.confidence) ||
      observation.confidence < 0.85 || observation.confidence > 1 ||
      typeof observation.text !== 'string' || observation.text.length > 1400) continue;
    const stage = observedScoreStage(observation.text.trim());
    if (!stage) continue;
    const matchedWave = stage === 'combat' || stage === 'combat-choice'
      ? /(\d{1,3})\s*\/\s*(\d{1,3})\s*波|\bwave\s+(\d{1,3})\s*(?:of|\/)\s*(\d{1,3})\b/iu.exec(observation.text)
      : undefined;
    const wave = Number(matchedWave?.[1] || matchedWave?.[3]);
    const maxWave = Number(matchedWave?.[2] || matchedWave?.[4]);
    const validWave = wave > 0 && wave <= maxWave ? wave : undefined;
    const previous = byFrame.get(frame.id);
    if (previous && (previous.stage !== stage ||
      (previous.wave !== undefined && validWave !== undefined && previous.wave !== validWave))) {
      conflicts.add(frame.id);
      continue;
    }
    byFrame.set(frame.id, {
      frameId: frame.id, stage,
      confidence: Math.max(previous?.confidence ?? 0, observation.confidence),
      ...(validWave === undefined && previous?.wave === undefined ? {} : { wave: validWave ?? previous?.wave }),
    });
  }
  return frames.flatMap(({ id }) => {
    const hint = byFrame.get(id);
    return hint && !conflicts.has(id) ? [hint] : [];
  });
}

/** Actual phases are game-declared locators. A choice overlay is its own
 * phase, even when the underlying game state is still named battle. */
export function actualScoreStage(
  phase: string | undefined,
  battlePending?: boolean | 0 | 1,
  duringCombat = false,
): Stage | undefined {
  if (!phase) return;
  if (/^(?:victory|won|win|result|game[-_ ]?over|defeat|胜利|结算|失败)$/iu.test(phase)) return 'result';
  if (/lineup|roster|party.?select|阵容/iu.test(phase)) return 'lineup';
  if (/combat.?choice|battle.?choice|战中选技/iu.test(phase)) return 'combat-choice';
  if (/preselect|pre.?battle|draft|战前|预选/iu.test(phase))
    return duringCombat ? 'combat-choice' : 'draft';
  if (/battle|combat|fight|boss|战斗/iu.test(phase))
    return battlePending ? 'combat-choice' : 'combat';
}

/** Explicit wave markers anchor the sequence. Remaining combat samples are
 * paired in order within those anchors, once per actual capture. */
export function proposeScoreStagePairs(
  references: readonly (Pick<ReferenceScoreStage, 'frameId' | 'stage' | 'wave'> & { seconds?: number })[],
  actual: readonly { id: string; stage?: Stage; wave?: number; seconds?: number }[],
) {
  const pairs = new Map<string, string>();
  for (const ref of references) {
    if (ref.stage === 'combat') continue;
    const capture = actual.find((row) => row.stage === ref.stage &&
      (ref.wave === undefined || ref.wave === row.wave));
    if (capture) pairs.set(ref.frameId, capture.id);
  }
  const combat = references.filter(({ stage }) => stage === 'combat');
  const recorded = actual.filter(({ stage }) => stage === 'combat');
  const anchors = [{ ref: -1, actual: -1 }];
  for (const [index, ref] of combat.entries()) {
    if (ref.wave === undefined) continue;
    const after = anchors.at(-1)!.actual;
    const match = recorded.findIndex((row, n) => n > after && row.wave === ref.wave);
    if (match >= 0) {
      pairs.set(ref.frameId, recorded[match].id);
      anchors.push({ ref: index, actual: match });
    }
  }
  anchors.push({ ref: combat.length, actual: recorded.length });
  for (let index = 1; index < anchors.length; index++) {
    const previous = anchors[index - 1], next = anchors[index];
    const hints = combat.slice(previous.ref + 1, next.ref).filter((ref) => ref.wave === undefined);
    const samples = recorded.slice(previous.actual + 1, next.actual);
    const count = Math.min(hints.length, samples.length);
    const sourceOrigin = combat[Math.max(0, previous.ref)]?.seconds;
    const actualOrigin = recorded[Math.max(0, previous.actual)]?.seconds;
    let firstAvailable = 0;
    for (let n = 0; n < count; n++) {
      const position = n / Math.max(1, count - 1);
      const hint = hints[Math.round(position * (hints.length - 1))];
      const lastAvailable = samples.length - (count - n);
      let match = Math.min(lastAvailable, Math.max(firstAvailable, Math.round(position * (samples.length - 1))));
      if (sourceOrigin !== undefined && actualOrigin !== undefined && hint.seconds !== undefined) {
        const desired = actualOrigin + hint.seconds - sourceOrigin;
        const distance = (sample: (typeof samples)[number]) =>
          sample.seconds === undefined ? Infinity : Math.abs(sample.seconds - desired);
        for (let i = firstAvailable; i <= lastAvailable; i++)
          if (distance(samples[i]) < distance(samples[match])) match = i;
      }
      pairs.set(hint.frameId, samples[match].id);
      firstAvailable = match + 1;
    }
  }
  return references.flatMap(({ frameId }) => {
    const id = pairs.get(frameId);
    return id ? [{ referenceFrameId: frameId, actualCaptureId: id }] : [];
  });
}
