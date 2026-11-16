import type { Store } from '../../packages/shared/store.ts';
import type { AgentPlan, GenerationJob, PlaytestJob, Run } from '../../packages/shared/types.ts';
import { basename } from 'node:path';
import { dirname, relative } from 'node:path/posix';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { GameAssetHandoffIndex } from './game-asset-handoff-format.ts';
import type { gameMediaInventory } from './game-media-inventory.ts';
import type { readNativeReferenceCrop } from './reference-frame-tools.ts';
import type { playtestReuseObservation } from './playtest-rendering-context.ts';
import type { SubagentSourceDeliveryContext } from './subagent-source-delivery-context.ts';
import { nativeLayerPlacement } from './generation-layer-layout.ts';
import { goalDigest } from './long-horizon.ts';
import { preferredAssetImportExtension } from './sandbox.ts';
import { plannedAssetAssemblyStep } from './goal-execution-focus.ts';
import { activePlanStep, planStepIntent, type PlanCompletionBinding } from './structured-plan.ts';
import { actualScoreStage } from './reference-score-stages.ts';
import { preparedMotionProtocol } from './playtest-motion.ts';
import { canvasAnimationInput, canvasAnimationOutput, type CanvasAnimationInput } from './game-animation-runtime.ts';
import { threeMediaInput, threeMediaOutput, type ThreeMediaInput } from './game-three-media-runtime.ts';
import type { GoalRecoveryAction } from '../../packages/shared/long-horizon.ts';
import { godotMotionAssemblyEntry, type GodotMotionEntryInspection } from './game-godot-motion-assembly.ts';

/** Validation debt requests runtime evidence. It does not revoke separately
 * guarded imports of already completed, scoped media. Source identities,
 * leases, failure quarantine and plan refresh still gate every effect. */
export function gameAssetHandoffExecutionAction(action: GoalRecoveryAction | undefined) {
  return action === 'continue' || action === 'verify' || action === 'change_strategy';
}

const kind = 'game-asset-handoff-focus';
const motionPlanKind = 'game-asset-motion-plan';
const staticPlanKind = 'game-asset-static-plan';
const staticPlanStepId = (key: string) => 'asset-assembly-' + key.slice(0, 24);
const protocol = 'LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4';
const importTool = 'import_generated_asset';
const mergeTool = 'apply_subagent_changes';
const verifyTool = 'verify_subagent_result';
const prepareTool = 'prepare_game_asset';
const tools = [importTool];
const motionOptions = ['keyColor', 'fps', 'pivot', 'effectFadeOut'] as const;
const exactKeyColor = /^#[a-fA-F0-9]{6}$/u;

export interface GameAssetHandoffImport {
  jobId: string;
  layerZIndex?: number;
  path: string;
  expectedSha256: string;
}

type MotionPreparation = {
  sourcePath: string;
  expectedSourceSha256: string;
  outputDir: string;
  kind: 'ultimate_video';
  usage: 'animation';
  background: 'auto';
  replaces?: string;
  expectedReplacementManifestSha256?: string;
};

type Candidate = GameAssetHandoffIndex['candidates'][number];
type ReadReference = (assetId: string) => ReturnType<typeof readNativeReferenceCrop>;

/** Only the scoped generation receipt and native frame can establish a reference position. */
export function bindGameAssetHandoffCandidate(
  candidate: Candidate,
  job: GenerationJob | undefined,
  readReference: ReadReference,
) {
  const video = candidate.mediaKind === 'video';
  if (
    job?.id !== candidate.jobId ||
    job.status !== 'completed' ||
    job.kind !== (video ? 'video' : 'image') ||
    job.sourceReferenceAssetId !== candidate.referenceAssetId ||
    job.sourceReferenceSha256 !== candidate.referenceSha256
  )
    return;
  const { layerZIndex, placement: reportedPlacement } = candidate;
  const asset =
    layerZIndex === undefined
      ? job.asset
      : job.layers?.find((l) => l.zIndex === layerZIndex)?.asset;
  if (asset?.id !== candidate.assetId || asset.deletedAt || asset.sha256 !== candidate.sha256)
    return;
  if (
    video &&
    (layerZIndex !== undefined ||
      asset.mime !== 'video/mp4' ||
      job.lastFrameAssetId !== candidate.lastFrame?.assetId ||
      job.lastFrameSha256 !== candidate.lastFrame?.sha256)
  )
    return;
  const reference = candidate.frameId && readReference(candidate.referenceAssetId);
  if (
    (!video || candidate.frameId) &&
    (!reference ||
      reference.assetId !== candidate.referenceAssetId ||
      reference.sha256 !== candidate.referenceSha256 ||
      reference.frameId !== candidate.frameId)
  )
    return;
  const referencePlacement = reference
    ? nativeLayerPlacement(job, layerZIndex, reference)
    : undefined;
  return {
    asset,
    referencePlacement,
    placementMismatch:
      !!referencePlacement &&
      !!reportedPlacement &&
      JSON.stringify(referencePlacement) !== JSON.stringify(reportedPlacement),
  };
}

type HandoffInput = {
  store: Pick<Store, 'get'>;
  owner: string;
  goalId: string;
  contractHash: string;
  completionBinding?: PlanCompletionBinding;
  source: EngineSnapshot;
  inventory?: Pick<ReturnType<typeof gameMediaInventory>, 'sourceSha256' | 'scopedGeneration'> &
    Partial<Pick<ReturnType<typeof gameMediaInventory>, 'scopedImport'>>;
  deliveries: SubagentSourceDeliveryContext[];
  tools: string[];
  readReference: ReadReference;
  canImport: (args: GameAssetHandoffImport) => boolean;
};

function* sealedHandoffs(input: HandoffInput, purpose: 'delivery' | 'local-motion-qa' = 'delivery') {
  for (const delivery of input.deliveries) {
    if (
      delivery.status !== 'available' ||
      delivery.goalId !== input.goalId ||
      delivery.contractHash !== input.contractHash ||
      !delivery.taskSha256 ||
      delivery.relationCounts?.conflict !== 0 ||
      delivery.gameAssetHandoffIssues?.length ||
      (delivery.previousDisposition?.decision === 'defer' && purpose !== 'local-motion-qa')
    )
      continue;
    for (const handoff of delivery.gameAssetHandoffs ?? []) {
      const file = delivery.files?.find((f) => f.path === handoff.path);
      if (file?.afterSha256 !== handoff.sha256 || file.mainRelation !== 'matches_before') continue;
      yield { delivery, handoff };
    }
  }
}

/** Use a sibling's scoped image receipt only if it is exactly the image
 * that conditioned the completed video. The result is a single-frame anchor. */
function motionReferenceAnchor(input: HandoffInput, delivery: SubagentSourceDeliveryContext, candidate: Candidate) {
  const sourceImages = [...sealedHandoffs(input, 'local-motion-qa')]
    .filter((entry) => entry.delivery === delivery)
    .flatMap((entry) => entry.handoff.candidates)
    .filter((image) => image.mediaKind !== 'video' && image.assetId === candidate.referenceAssetId &&
      image.sha256 === candidate.referenceSha256);
  if (sourceImages.length !== 1) return;
  const image = sourceImages[0];
  const binding = bindGameAssetHandoffCandidate(image, input.inventory?.scopedGeneration(image.jobId), input.readReference);
  const placement = binding?.referencePlacement;
  const original = placement && input.readReference(image.referenceAssetId);
  if (original && placement) return {
    referenceId: original.referenceId, frameId: original.frameId, seconds: original.seconds,
    referenceAssetId: original.assetId, referenceSha256: original.sha256, placement,
  };
}

/** The candidate must exist in both the sealed delivery and the owned Goal
 * media inventory. Local presence is checked from the actual source snapshot. */
export function gameAssetHandoffFocus(input: HandoffInput) {
  const { inventory } = input;
  if (
    inventory?.sourceSha256 !== input.source.sha256 ||
    !tools.every((name) => input.tools.includes(name))
  )
    return;
  const present = new Set(input.source.files.map((file) => file.sha256));
  const paths = new Set(input.source.files.map((file) => file.path));
  const files = new Map(input.source.files.map(file => [file.path, file]));
  for (const { delivery, handoff } of sealedHandoffs(input)) {
    const initialKey = goalDigest([
      kind,
      input.goalId,
      input.contractHash,
      delivery.taskId,
      handoff.sha256,
      protocol,
      ...(handoff.candidates.some(({ mediaKind }) => mediaKind === 'video') ? ['host-bound-video-import-v1'] : []),
    ]);
    const verified = handoff.candidates.flatMap((candidate) => {
      const binding = bindGameAssetHandoffCandidate(
        candidate,
        inventory.scopedGeneration(candidate.jobId),
        input.readReference,
      );
      if (!binding) return [];
      const { asset, referencePlacement, placementMismatch } = binding;
      const extension = preferredAssetImportExtension(asset.mime);
      if (!extension) return [];
      const path = `assets/generated/handoff/${asset.sha256}${extension}`;
      const importArgs: GameAssetHandoffImport = {
        jobId: candidate.jobId,
        ...(candidate.layerZIndex === undefined ? {} : { layerZIndex: candidate.layerZIndex }),
        path,
        expectedSha256: asset.sha256,
      };
      const { placement: reportedPlacement, ...identity } = candidate;
      return [
        {
          ...identity,
          ...(referencePlacement ? { referencePlacement, placementMismatch } : {}),
          ...(reportedPlacement && (!referencePlacement || placementMismatch)
            ? { reportedPlacement }
            : {}),
          importArgs,
        },
      ];
    });
    let pending = verified.filter(
      ({ sha256, importArgs }) =>
        !present.has(sha256) && !paths.has(importArgs.path) && input.canImport(importArgs),
    );
    let key = initialKey;
    let layerContinuation: { generationJobId: string; presentLayerCount: number } | undefined;
    let batchContinuation: { presentCandidateCount: number; landed: {
      jobId: string; assetId: string; sha256: string; path: string; importRef: string;
    }[] } | undefined;
    if (input.store.get(kind, initialKey, input.owner)) {
      if (new Set(verified.map(item => item.jobId)).size > 1) {
        // Mixed batches can contain an image anchor and its video, or
        // independently produced subjects. Advance only from an owned
        // original candidate import whose exact bytes are still present.
        const landed = verified.flatMap(item => {
          const path = item.importArgs.path, file = files.get(path);
          const receipt = inventory.scopedImport?.(path);
          const asset = bindGameAssetHandoffCandidate(item,
            inventory.scopedGeneration(item.jobId), input.readReference)?.asset;
          return file?.sha256 === item.sha256 && file.bytes === asset?.size &&
            receipt?.path === path && receipt.sha256 === item.sha256 &&
            receipt.jobId === item.jobId && receipt.layerZIndex === item.layerZIndex
            ? [{ jobId: item.jobId, assetId: item.assetId, sha256: item.sha256,
              path, importRef: receipt.ref }] : [];
        }).toSorted((a, b) => a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0);
        if (!landed.length) continue;
        const nextKey = goalDigest([initialKey, 'mixed-generation-batch-import-v1',
          landed.map(({ jobId, assetId, sha256 }) => [jobId, assetId, sha256])]);
        if (input.store.get(kind, nextKey, input.owner)) continue;
        key = nextKey;
        batchContinuation = { presentCandidateCount: landed.length, landed };
      } else {
        // Preserve the existing single-generation layer protocol and claims.
        const jobs = new Set(
          pending.filter((item) => item.layerZIndex !== undefined).map((item) => item.jobId),
        );
        for (const jobId of jobs) {
          const landed = verified.filter(
            (item) =>
              item.jobId === jobId && item.layerZIndex !== undefined && present.has(item.sha256),
          );
          if (!landed.length) continue;
          const nextKey = goalDigest([
            initialKey,
            'linked-generation-layers-v1',
            jobId,
            [...new Set(landed.map((item) => item.sha256))].sort(),
          ]);
          if (input.store.get(kind, nextKey, input.owner)) continue;
          key = nextKey;
          pending = pending.filter((item) => item.jobId === jobId && item.layerZIndex !== undefined);
          layerContinuation = { generationJobId: jobId, presentLayerCount: landed.length };
          break;
        }
        if (!layerContinuation) continue;
      }
    }
    const candidates = pending.slice(0, 4);
    if (!candidates.length) continue;
    const anchor = {
      key,
      goalId: input.goalId,
      contractHash: input.contractHash,
      sourceVersion: input.source.sha256,
      taskId: delivery.taskId,
      taskSha256: delivery.taskSha256,
      manifestPath: handoff.path,
      manifestSha256: handoff.sha256,
    };
    const text = JSON.stringify({
      protocol,
      ...anchor,
      candidates,
      ...(layerContinuation ? { layerContinuation } : {}),
      ...(batchContinuation ? { batchContinuation } : {}),
      instruction:
        (layerContinuation ? '当前已核对同一生成任务部分图层在主工程，接续剩余图层。' : '') +
        (batchContinuation ? '已核对本批原候选的实际导入回执与当前字节，接续尚未导入的候选。' : '') +
        '本次只把一项已封存素材的字节放入主工程。只有一个候选时调用import_generated_asset传空对象；有多个时只传选中候选的assetId。宿主绑定实际任务、图层、路径和SHA。下次请求重新核对实际进展。referencePlacement是回执核对的原片坐标，优先于reportedPlacement。PNG的reportedLayout保留清单用途、grid和原始有序names，仍是待核对数据。omittedNames大于0时用read_subagent_changes按本taskId、manifestPath和view:after回读完整清单并续页，不能将名称前缀用于加工。导入后用inspect_game_asset_pixels按原grid、usage及完整names核对同字节PNG，再以本次Main的inspectionRef加工。候选视频导入后用prepare_game_asset抽帧，检查Alpha和中心轴，再对照原动作和实际试玩。',
      grantsPermissions: false,
      grantsAcceptance: false,
    }).replaceAll('<', '\\u003c');
    return { ...anchor, text, tools, candidates, layerContinuation, batchContinuation, mode: 'import' as const };
  }
}

/** The binary import and the local frame preparation are separate effects.
 * An owned, current import can advance once without buying media or touching
 * the source game. A proved alpha-only failure can receive one automatic
 * matte attempt in a new directory while the original receipt stays intact. */
export function gameAssetMotionPrepareFocus(input: HandoffInput & {
  readImport: ReturnType<typeof gameMediaInventory>['scopedImport'];
  readPreparation: ReturnType<typeof gameMediaInventory>['currentVideoPreparation'];
  canPrepare: (args: MotionPreparation) => boolean;
}) {
  const { inventory, source } = input;
  if (inventory?.sourceSha256 !== source.sha256 || !input.tools.includes(prepareTool)) return;
  const files = new Map(source.files.map((file) => [file.path, file]));
  const handoffs = [...sealedHandoffs(input, 'local-motion-qa')];
  for (const { delivery, handoff } of handoffs) {
    for (const candidate of handoff.candidates) {
      if (candidate.mediaKind !== 'video') continue;
      const binding = bindGameAssetHandoffCandidate(candidate, inventory.scopedGeneration(candidate.jobId), input.readReference);
      if (!binding) continue;
      const { asset } = binding;
      const sourcePath = `assets/generated/handoff/${asset.sha256}.mp4`;
      const initialOutputDir = `assets/generated/handoff/${asset.sha256}-frames`;
      const prior = input.readPreparation(sourcePath, asset.sha256);
      const recovery = prior?.opaqueAlpha?.outputDir === initialOutputDir ? prior.opaqueAlpha : undefined;
      if (prior && !recovery) continue;
      const outputDir = recovery ? initialOutputDir + '-auto-matte' : initialOutputDir;
      const file = files.get(sourcePath), imported = input.readImport(sourcePath);
      if (
        file?.sha256 !== asset.sha256 || file.bytes !== asset.size ||
        imported?.sha256 !== asset.sha256 || imported.jobId !== candidate.jobId ||
        imported.layerZIndex !== undefined ||
        source.files.some(({ path }) => path === outputDir || path.startsWith(outputDir + '/'))
      ) continue;
      const prepareArgs: MotionPreparation = {
        sourcePath, expectedSourceSha256: asset.sha256, outputDir,
        kind: 'ultimate_video', usage: 'animation', background: 'auto',
        ...(recovery ? {
          replaces: recovery.outputDir,
          expectedReplacementManifestSha256: recovery.manifestSha256,
        } : {}),
      };
      const key = goalDigest([kind, 'motion-prepare-bound-v2', input.goalId, input.contractHash,
        delivery.taskId, handoff.sha256, asset.sha256,
        ...(recovery ? ['auto-matte-replacement-v3', recovery.manifestSha256] : [])]);
      if (input.store.get(kind, key, input.owner) || !input.canPrepare(prepareArgs)) continue;
      const anchor = {
        key, goalId: input.goalId, contractHash: input.contractHash, sourceVersion: source.sha256,
        taskId: delivery.taskId, taskSha256: delivery.taskSha256, manifestPath: handoff.path,
        manifestSha256: handoff.sha256,
      };
      const referenceAnchor = motionReferenceAnchor(input, delivery, candidate);
      const deferredDisposition = delivery.previousDisposition?.decision === 'defer'
        ? delivery.previousDisposition
        : undefined;
      const motion = {
        candidate, importRef: imported.ref, prepareArgs,
        ...(recovery ? { opaqueAlphaFailure: recovery } : {}),
        ...(referenceAnchor ? { referenceAnchor } : {}),
        ...(deferredDisposition ? { deferredDisposition } : {}),
      };
      const text = JSON.stringify({
        ...anchor, protocol: 'LIGHTMAO_GAME_ASSET_MOTION_PREPARE_V2', candidate, importRef: imported.ref,
        ...(referenceAnchor ? { referenceAnchor } : {}),
        ...(deferredDisposition ? { deferredDisposition } : {}),
        instruction:
          (deferredDisposition ? '交接仍为defer。本次只为已导入的原视频补充本地透明帧与技术质检证据。' : '') +
          (recovery ? '上次仅保留Alpha，逐帧像素检查确认每帧均不透明。本次用同一视频自动检测背景，在独立目录复试一次，原失败清单保留。' : '') +
          '已核对本工程的MP4字节与生成、交接、导入回执。宿主绑定来源、SHA、输出目录和自动背景处理。已有Alpha时保留，仅在边界有匹配色幕时抠色。可选实测十六进制keyColor，默认#00ff00，另可指定fps、pivot和特效渐隐。仅已确认收尾消散的一次性特效可传effectFadeOut:true，工具会量测实际Alpha尾帧。referenceAnchor是原片单帧位置，继续观察相邻帧确定时序与轨迹。技术通过后以新源码试玩。失败保留本视频和报告。',
        grantsPermissions: false,
        grantsAcceptance: false,
      }).replaceAll('<', '\\u003c');
      return { ...anchor, text, tools: [prepareTool], mode: 'motion-prepare' as const, motion };
    }
  }
}

/** Plan a trial of an already prepared animation. An older real browser run
 * may locate the entry if its HTML bytes still match; only a same-source run
 * establishes current resource coverage. Godot needs its own native input
 * version and current static entry inspection. Neither proves motion fidelity. */
export function gameAssetMotionAssemblyPlanFocus(input: HandoffInput & {
  engine: string;
  /** Host-only authorisation to plan while execution tools are hidden for a
   * normal window refresh. This never authorises the later file operation. */
  planningForAuthorizedWriter?: boolean;
  plan: AgentPlan;
  readPlaytest: () => PlaytestJob | undefined;
  readPrepared: ReturnType<typeof gameMediaInventory>['scopedPreparedMotion'];
  readGodotPrepared?: ReturnType<typeof gameMediaInventory>['scopedGodotMotionByManifest'];
  readGodotEntry?: () => GodotMotionEntryInspection | undefined;
  canEdit: (path: string) => boolean;
}) {
  const { inventory, plan, source } = input;
  if (
    !['Web', 'Three.js', 'Godot'].includes(input.engine) ||
    inventory?.sourceSha256 !== source.sha256 || !input.tools.includes('update_plan') ||
    (!input.tools.includes('edit_file') && !input.planningForAuthorizedWriter) ||
    plan.goalId !== input.goalId ||
    plan.contractHash !== input.contractHash || plan.steps.length >= 12 ||
    plan.steps.some(({ id, status }) => id.startsWith('motion-assembly-') && status !== 'completed')
  ) return;
  const files = new Map(source.files.map((file) => [file.path, file.sha256]));
  for (const { delivery, handoff } of sealedHandoffs(input, 'local-motion-qa')) {
    for (const candidate of handoff.candidates) {
      if (candidate.mediaKind !== 'video') continue;
      const binding = bindGameAssetHandoffCandidate(candidate, inventory.scopedGeneration(candidate.jobId), input.readReference);
      if (!binding) continue;
      const motion = input.readPrepared(`assets/generated/handoff/${binding.asset.sha256}.mp4`);
      const referenceAnchor = motion && motionReferenceAnchor(input, delivery, candidate);
      if (!motion || !referenceAnchor || motion.jobId !== candidate.jobId ||
        motion.sourceSha256 !== candidate.sha256 || files.get(motion.manifestPath) !== motion.manifestSha256) continue;
      const three = input.engine === 'Three.js';
      const godot = input.engine === 'Godot';
      const nativePrepared = godot && input.readGodotPrepared?.(motion.manifestPath, source);
      if (godot && (!nativePrepared || !nativePrepared.eventClock)) continue;
      const key = goalDigest([kind, 'motion-assembly-v4', input.engine, input.goalId, input.contractHash,
        delivery.taskId, handoff.sha256, motion.manifestSha256]);
      const stepId = 'motion-assembly-' + key.slice(0, 24);
      if (input.store.get(motionPlanKind, stepId, input.owner)) continue;
      const playtest = input.readPlaytest();
      let targets: Set<string>;
      let sameSource: boolean;
      const nativeEntry = nativePrepared ? godotMotionAssemblyEntry({
        store: input.store, owner: input.owner, source,
        scope: { goalId: input.goalId, contractHash: input.contractHash, projectId: plan.projectId, sessionId: plan.sessionId },
        playtest, inspected: input.readGodotEntry?.(), manifestPath: motion.manifestPath,
        helperPath: nativePrepared.helper.path,
      }) : undefined;
      if (godot) {
        if (!nativeEntry) return;
        targets = new Set(nativeEntry.targets); sameSource = nativeEntry.sameSource;
      } else {
        const loads = playtest?.resourceLoads;
        const run = playtest?.runId && input.store.get<Run>('run', playtest.runId, input.owner);
        if (
          !playtest || !run || run.goalId !== input.goalId ||
          run.projectId !== plan.projectId || run.sessionId !== plan.sessionId ||
          playtest.projectId !== plan.projectId || playtest.sessionId !== plan.sessionId ||
          playtest.status !== 'passed' || playtest.rendering !== 'browser-window' || !playtest.endedAt ||
          !Number.isSafeInteger(playtest.inputActions) || playtest.inputActions < 1 ||
          !playtest.assertions.length || !playtest.assertions.every(({ passed }) => passed === true) ||
          loads?.sourceSha256 !== playtest.sourceSha256 || loads.coverage !== 'observed' ||
          loads.pendingRequests || loads.omittedRequests
        ) return;
        const requested = new Set(loads.entries.map(({ path }) => path));
        if (requested.has(motion.manifestPath) || motion.atlasPaths.some((path) => requested.has(path))) continue;
        const served = loads.entries.filter(({ path, httpStatus, sha256 }) =>
          httpStatus === 200 && sha256 && files.has(path));
        sameSource = playtest.sourceSha256 === source.sha256;
        if (!sameSource && !served.some(({ path, sha256 }) => /\.html?$/iu.test(path) && files.get(path) === sha256)) return;
        targets = new Set(served.flatMap(({ path, sha256 }) =>
          /\.(?:m?js|cjs|tsx?)$/iu.test(path) && (!sameSource || files.get(path) === sha256) ? [path] : [],
        ));
      }
      if (!playtest) return;
      const activeTarget = activePlanStep(plan, source.sha256, input.completionBinding)?.editTarget?.path;
      const target = (activeTarget && targets.has(activeTarget) ? activeTarget : undefined) ?? nativeEntry?.preferredTarget ??
        (targets.size === 1 ? targets.values().next().value : undefined);
      if (!target || !input.canEdit(target)) return;
      const { canvas, bounds } = motion.firstVisibleFrame;
      const [x, y, width, height] = referenceAnchor.placement.drawRect;
      const scale = Math.min(width / bounds.width, height / bounds.height);
      const fullFrameDrawRect = [x + (width - bounds.width * scale) / 2 - bounds.x * scale,
        y + (height - bounds.height * scale) / 2 - bounds.y * scale,
        canvas.width * scale, canvas.height * scale].map((n) => Math.round(n * 100) / 100);
      const stepText = `在 ${target} 接入 ${motion.manifestPath} 的一次性动画。按原片 ${referenceAnchor.seconds.toFixed(3)} 秒附近的触发与可见时长播放。${three || godot ? '按相机及父节点变换匹配原片像素参考矩形' : '按可见Alpha框放置整帧，参考画布矩形'} ${fullFrameDrawRect.join(',')}。用同阶段真实试玩核对帧号、位置和时长。`;
      if (stepText.length > 400) continue;
      const steps: AgentPlan['steps'] = [{
        id: stepId, text: stepText, status: 'in_progress',
        editTarget: { path: target, contextPaths: [motion.manifestPath] },
        acceptance: godot
          ? '当前源码的原生玩家输入触发动画，核对包内帧与helper字节、原生同阶段截图及MovieWriter连续画面的相位、位置和时长；静态引用和游戏自报状态不授予视觉验收。'
          : three
          ? '当前源码真实输入触发Three.js场景动画，核对图集响应字节、实际WebGL截图与连续录像的相位、投影位置和时长；Canvas调用诊断不授予验收。'
          : '当前源码实玩触发本动画，图集响应和实际绘制帧与清单一致，并保存原片同相位的截图或邻帧以核对位置和时长。',
      }, ...plan.steps.map((step) => step.status === 'in_progress' ? { ...step, status: 'pending' as const } : step)];
      const anchor = {
        key, goalId: input.goalId, contractHash: input.contractHash, sourceVersion: source.sha256,
        taskId: delivery.taskId, taskSha256: delivery.taskSha256, manifestPath: handoff.path, manifestSha256: handoff.sha256,
      };
      const assemblyPlan = {
        planRevision: plan.revision, playtestId: playtest.id, entryPaths: [target], steps,
        assets: [{ path: motion.manifestPath, sha256: motion.manifestSha256, jobId: motion.jobId, ref: motion.ref }],
        motion: { ...motion, referenceAnchor, fullFrameDrawRect, sameSource,
          ...(nativePrepared && nativeEntry ? { godot: { helper: nativePrepared.helper, ...nativeEntry } } : {}) },
      };
      const text = JSON.stringify({
        ...anchor, protocol: 'LIGHTMAO_GAME_ASSET_MOTION_ASSEMBLY_V2', engine: input.engine, ...assemblyPlan,
        instruction: (godot
          ? '本次原生输入试玩版本与当前工程一致。当前入口检查范围未发现本动画清单或helper的静态资源引用；实际消费仍未知。'
          : sameSource
          ? '本次同源试玩未请求这套图集。'
          : '入口来自历史试玩，当前版的播放情况待核对。') +
          '用update_plan传入assemblyPlanKey保存接线步骤。' +
          (godot
            ? 'Godot复用包内godot-import.gd及其回执，不生成JS模块。回读目标脚本与manifest，按真实游戏事件创建或复用同一角色root下的AnimatedSprite2D，预载load_animation(sprite,manifest_path,false)，在渲染循环按事件经过毫秒update_animation(sprite,elapsed_ms,duration_ms,false)。清单pivot和整帧尺寸保持共同锚点；fullFrameDrawRect是原片像素参考，须按Godot相机与父节点变换映射，不直接当世界坐标。结束恢复角色，再次触发从0开始。接线后重新inspect_godot_integration并以当前版run_godot_playtest真实输入、原生截图与MovieWriter连续录像核对；不使用HTTP请求或Canvas诊断验收Godot。'
            : three
            ? 'Three.js用prepare_game_asset的three-runtime模式生成分页图集模块。await loadThreeAtlas(THREE)，把createSprite返回的sprite加入实际场景，在游戏事件起点重置elapsedMs并在渲染循环调用update。fullFrameDrawRect是原片像素参考，须按当前相机投影映射到场景，不能直接当世界坐标。接线后以当前源码真实输入触发动作，核对HTTP图集字节、WebGL截图和连续录像。Three.js不能借Canvas绘制诊断验收，也不使用motionProbe或asset-motion作为WebGL证据。'
            : 'Web用prepare_game_asset的canvas-runtime模式生成分页图集播放模块；接线后用motionProbe绑定该清单，再用read_playtest_log的asset-motion视图核对帧和时序，并保存同阶段截图。') +
          '根据原片相邻帧确定游戏事件、时长和位置。单帧referenceAnchor不能证明动作轨迹。保持其它步骤及原交接处置，完整同步音频仍须独立核验。',
        grantsPermissions: false, grantsAcceptance: false,
      }).replaceAll('<', '\\u003c');
      return { ...anchor, text, tools: ['update_plan'], assemblyPlanKey: key, mode: 'assembly-plan' as const, assemblyPlan };
    }
  }
}

/** A real browser run and owned import receipts distinguish bytes on disk
 * from media the running game requested. Planning here does not edit the game. */
export function gameAssetAssemblyPlanFocus(
  input: HandoffInput & {
    plan: AgentPlan;
    playtest: PlaytestJob;
    readImport: ReturnType<typeof gameMediaInventory>['scopedImport'];
  },
) {
  const { inventory, plan, playtest, source } = input;
  const loads = playtest.resourceLoads;
  if (
    inventory?.sourceSha256 !== source.sha256 ||
    !input.tools.includes('update_plan') ||
    plan.goalId !== input.goalId ||
    plan.contractHash !== input.contractHash ||
    playtest.projectId !== plan.projectId ||
    playtest.sessionId !== plan.sessionId ||
    playtest.status !== 'passed' ||
    playtest.rendering !== 'browser-window' ||
    !playtest.endedAt ||
    !Number.isSafeInteger(playtest.inputActions) ||
    playtest.inputActions < 1 ||
    !playtest.assertions.length ||
    !playtest.assertions.every((assertion) => assertion.passed === true) ||
    playtest.sourceSha256 !== source.sha256 ||
    loads?.sourceSha256 !== source.sha256 ||
    loads.coverage !== 'observed' ||
    loads.pendingRequests ||
    loads.omittedRequests ||
    plannedAssetAssemblyStep(
      activePlanStep(plan, source.sha256, input.completionBinding),
      source,
      input.readImport,
    )
  )
    return;
  const byPath = new Map(source.files.map((file) => [file.path, file.sha256]));
  const requested = new Set(loads.entries.map((entry) => entry.path));
  const loadedHashes = new Set(
    loads.entries.flatMap((entry) =>
      entry.httpStatus === 200 && entry.sha256 && byPath.get(entry.path) === entry.sha256
        ? [entry.sha256]
        : [],
    ),
  );
  const entryPaths = loads.entries
    .filter(
      (entry) =>
        entry.httpStatus === 200 &&
        entry.sha256 &&
        byPath.get(entry.path) === entry.sha256 &&
        /\.(?:html?|m?js|cjs|tsx?|css|json)$/iu.test(entry.path),
    )
    .map((entry) => entry.path)
    .slice(0, 16);
  if (!entryPaths.length) return;
  for (const { delivery, handoff } of sealedHandoffs(input)) {
    const jobId = handoff.candidates[0]?.jobId;
    if (
      handoff.omitted ||
      !handoff.candidates.length ||
      handoff.candidates.length > 4 ||
      handoff.candidates.some(
        (candidate) =>
          candidate.jobId !== jobId ||
          candidate.mediaKind === 'video' ||
          candidate.animation ||
          (handoff.candidates.length > 1 && candidate.layerZIndex === undefined),
      )
    )
      continue;
    const job = jobId && inventory.scopedGeneration(jobId);
    const assets = handoff.candidates.flatMap((candidate) => {
      const binding = bindGameAssetHandoffCandidate(
        candidate,
        job || undefined,
        input.readReference,
      );
      if (!binding || binding.asset.mime !== 'image/png') return [];
      const path = `assets/generated/handoff/${candidate.sha256}.png`;
      const imported = input.readImport(path);
      if (
        byPath.get(path) !== candidate.sha256 ||
        imported?.sha256 !== candidate.sha256 ||
        imported.jobId !== jobId ||
        imported.layerZIndex !== candidate.layerZIndex
      )
        return [];
      const aliases = source.files
        .flatMap((file) => {
          if (file.path === path || file.sha256 !== candidate.sha256) return [];
          const alias = input.readImport(file.path);
          return alias?.sha256 === imported.sha256 &&
            alias.jobId === imported.jobId &&
            alias.layerZIndex === imported.layerZIndex
            ? [alias]
            : [];
        })
        .slice(0, 2);
      return [
        {
          ...imported,
          name: candidate.name,
          referencePlacement: binding.referencePlacement,
          aliases,
        },
      ];
    });
    if (
      assets.length !== handoff.candidates.length ||
      new Set(assets.map(({ sha256 }) => sha256)).size !== assets.length ||
      assets.some(
        ({ path, sha256, aliases }) =>
          loadedHashes.has(sha256) ||
          requested.has(path) ||
          aliases.some((alias) => requested.has(alias.path)),
      )
    )
      continue;
    const single = assets.length === 1;
    const key = goalDigest([
      kind,
      single ? 'single-assembly-plan-v3' : 'assembly-plan-v2',
      input.goalId,
      input.contractHash,
      delivery.taskId,
      handoff.sha256,
    ]);
    if (single
      ? input.store.get(staticPlanKind, staticPlanStepId(key), input.owner)
      : input.store.get(kind, key, input.owner)) continue;
    const anchor = {
      key,
      goalId: input.goalId,
      contractHash: input.contractHash,
      sourceVersion: source.sha256,
      taskId: delivery.taskId,
      taskSha256: delivery.taskSha256,
      manifestPath: handoff.path,
      manifestSha256: handoff.sha256,
    };
    const names = assets.map(({ path, aliases }) => {
      const preferred = aliases[0]?.path ?? path;
      const file = basename(preferred);
      return source.files.filter(({ path }) => basename(path) === file).length === 1
        ? file
        : preferred;
    });
    const assetRegistry = entryPaths.find((path) =>
      /^(?:assets|asset[-_.]?(?:manifest|registry)|sprites|textures|resources)\.(?:json|m?js|cjs|tsx?)$/iu.test(basename(path)),
    );
    const target = assetRegistry ?? entryPaths.find((path) => /\.(?:m?js|cjs|tsx?)$/iu.test(path)) ?? entryPaths[0];
    const manifest = entryPaths.find((path) => /(?:^|\/)manifest\.json$/iu.test(path));
    const targets = manifest && manifest !== target ? `${target}、${manifest}` : target;
    const textForStep = single
      ? `把 ${names[0]} 绑定到 ${targets} 的实际槽位渲染调用处；加载图片或只定义绘制函数不算接入。保留原素材和回退路径，用同阶段原片及真实试玩核对角色身份、用途、位置与比例，效果变差则回退接线。`
      : `把已核验素材接入 ${targets}。逐项绑定 ${names.join('、')}，用同阶段原片核对位置与比例。`;
    if (textForStep.length > 400) continue;
    const existing = single ? undefined : plan.steps.find(
      (step) =>
        step.status !== 'completed' &&
        !step.action &&
        /接入|注册|装配|绑定|加载|绘制|\b(?:wire|register|bind|load|draw)\b/iu.test(step.text) &&
        /素材|图标|图层|纹理|[一二三四五六七八九十\d]+张图|\b(?:sprites?|assets?|icons?|textures?)\b/iu.test(
          step.text,
        ) &&
        `${textForStep} ${step.text}`.length <= 400,
    );
    if (plan.steps.length >= 12 && !existing) continue;
    const step: AgentPlan['steps'][number] = {
      id: single ? staticPlanStepId(key) : existing?.id ?? `asset-assembly-${key.slice(0, 12)}`,
      text: existing ? `${textForStep} ${existing.text}` : textForStep,
      status: 'in_progress',
      acceptance: existing?.acceptance ?? '新源码以真实试玩验证逐项加载、绘制和同阶段截图。',
    };
    const receipts = new Map(
      assets.flatMap((asset) =>
        [asset, ...asset.aliases].map((entry) => [entry.path, entry] as const),
      ),
    );
    const binding = plannedAssetAssemblyStep(step, source, (path) => receipts.get(path));
    if (new Set(binding?.assets.map(({ sha256 }) => sha256)).size !== assets.length) continue;
    const steps = plan.steps.map((original) =>
      original.id === existing?.id
        ? step
        : original.status === 'in_progress'
          ? { ...original, status: 'pending' as const }
          : original,
    );
    if (!existing) steps.unshift(step);
    const assemblyPlan = {
      planRevision: plan.revision,
      playtestId: playtest.id,
      entryPaths,
      assets,
      steps,
    };
    const text = JSON.stringify({
      ...anchor,
      protocol: 'LIGHTMAO_GAME_ASSET_ASSEMBLY_PLAN_V2',
      ...assemblyPlan,
      instruction:
        '同源码已完成真实试玩。以上素材逐项核对了导入字节，浏览器未请求。用update_plan传入assemblyPlanKey保存宿主生成的步骤。保存后回读目标，核对实际加载器与对应槽位，按同阶段参考坐标接入，再用新源码核对HTTP、绘制和截图。坐标或用途仍不确定时保留待核对。',
      grantsPermissions: false,
      grantsAcceptance: false,
    }).replaceAll('<', '\\u003c');
    return {
      ...anchor,
      text,
      tools: ['update_plan'],
      assemblyPlanKey: key,
      mode: 'assembly-plan' as const,
      assemblyPlan,
    };
  }
}

function sameReferenceFootprint(first: readonly number[], second: readonly number[]) {
  if (first.length !== 4 || second.length !== 4 ||
      ![...first, ...second].every(Number.isFinite)) return false;
  const [x, y, width, height] = first;
  const [otherX, otherY, otherWidth, otherHeight] = second;
  if (Math.min(width, height, otherWidth, otherHeight) <= 0) return false;
  const overlap = Math.max(0, Math.min(x + width, otherX + otherWidth) - Math.max(x, otherX)) *
    Math.max(0, Math.min(y + height, otherY + otherHeight) - Math.max(y, otherY));
  return overlap / (width * height + otherWidth * otherHeight - overlap) >= 0.8;
}

/** Prepare one reversible swap for a sealed candidate that only preloaded.
 * Require a uniquely drawn peer at the same reference subject and stage. */
export function gameAssetConsumerWiringRepair(input: HandoffInput & {
  plan: AgentPlan;
  playtest: PlaytestJob;
  observation: Awaited<ReturnType<typeof playtestReuseObservation>>;
  readImport: ReturnType<typeof gameMediaInventory>['scopedImport'];
}) {
  const { inventory, plan, playtest, observation, source } = input;
  const drawings = observation?.drawings;
  const run = playtest.runId && input.store.get<Run>('run', playtest.runId, input.owner);
  const scope = { goalId: input.goalId, contractHash: input.contractHash,
    sessionId: playtest.sessionId, projectId: playtest.projectId };
  if (
    inventory?.sourceSha256 !== source.sha256 ||
    !input.tools.includes('edit_file') ||
    !scopedPlan(plan, scope) ||
    !run || run.goalId !== input.goalId ||
    run.projectId !== playtest.projectId || run.sessionId !== playtest.sessionId ||
    playtest.status !== 'passed' || playtest.rendering !== 'browser-window' ||
    !playtest.inputActions || !playtest.assertions.length ||
    !playtest.assertions.every((assertion) => assertion.passed) ||
    playtest.sourceSha256 !== source.sha256 || observation?.sourceSha256 !== source.sha256 ||
    observation.playtestId !== playtest.id || drawings?.resourceCoverage !== 'observed' ||
    drawings.unavailableSamples
  ) return;
  const checked = new Map(drawings.checked.map(({ captureId, phase }) => [captureId, phase]));
  const files = new Map(source.files.map((file) => [file.path, file.sha256]));
  for (const { delivery, handoff } of sealedHandoffs(input)) {
    if (handoff.omitted || handoff.candidates.length !== 1) continue;
    const [candidate] = handoff.candidates;
    if (candidate.animation || candidate.mediaKind === 'video') continue;
    const planKey = goalDigest([kind, 'single-assembly-plan-v3', input.goalId,
      input.contractHash, delivery.taskId, handoff.sha256]);
    const step = plan.steps.find((item) => item.id === staticPlanStepId(planKey) &&
      item.status !== 'completed' && hasAssemblyStepClaim(input.store, input.owner, scope, item));
    if (!step) continue;
    const assembly = plannedAssetAssemblyStep({ ...step, status: 'in_progress' }, source, input.readImport);
    const next = assembly?.assets[0];
    const target = assembly?.target;
    if (!assembly || !target || assembly.assets.length !== 1 || !next || next.sha256 !== candidate.sha256 ||
        next.jobId !== candidate.jobId || next.layerZIndex !== candidate.layerZIndex) continue;
    const binding = bindGameAssetHandoffCandidate(
      candidate, inventory.scopedGeneration(candidate.jobId), input.readReference,
    );
    const reference = input.readReference(candidate.referenceAssetId);
    if (!binding?.referencePlacement || !reference) continue;
    const copies = drawings.assets.filter((asset) => asset.sha256 === next.sha256);
    if (!copies.some((asset) => asset.path === next.path && asset.response === 'snapshot-byte-match') ||
        copies.some((asset) => asset.drawCaptures > 0)) continue;
    const peers = drawings.assets.filter((asset) => {
      const ref = asset.referencePlacement;
      if (asset.sha256 === next.sha256 || asset.response !== 'snapshot-byte-match' ||
          asset.drawCaptures < 1 || files.get(asset.path) !== asset.sha256 ||
          input.readImport(asset.path)?.sha256 !== asset.sha256 ||
          !ref?.referenceStage || ref.referenceId !== reference.referenceId ||
          ref.frameId !== reference.frameId || ref.seconds !== reference.seconds ||
          checked.get(ref.captureId) !== ref.phase ||
          actualScoreStage(checked.get(ref.captureId)) !== ref.referenceStage) return false;
      return sameReferenceFootprint(ref.expected, binding.referencePlacement!.drawRect);
    });
    if (peers.length !== 1) continue;
    const [previous] = peers;
    const key = goalDigest([kind, 'static-consumer-wiring-v2', input.goalId, input.contractHash,
      delivery.taskId, handoff.sha256, target.path, previous.path, previous.sha256, next.sha256]);
    return {
      key,
      repair: {
        step: assembly.step,
        editTarget: { path: target.path },
        playtestId: playtest.id,
        inputActions: playtest.inputActions,
        assetAssembly: {
          planRevision: plan.revision,
          baselineSourceSha256: source.sha256,
          sourceRelation: 'same-source' as const,
          assets: [next],
          target,
          wiring: {
            previous: { path: previous.path, sha256: previous.sha256, drawCaptures: previous.drawCaptures },
            candidate: { path: next.path, sha256: next.sha256, drawCaptures: 0 },
            referenceId: reference.referenceId,
            frameId: reference.frameId,
            captureId: previous.referencePlacement!.captureId,
          },
        },
      },
    };
  }
}

/** Consumed, scoped static layers can advance their sealed metadata through verification and merge. */
export function gameAssetMergeFocus(
  input: HandoffInput & {
    playtest: PlaytestJob;
    observation: Awaited<ReturnType<typeof playtestReuseObservation>>;
    readImport: ReturnType<typeof gameMediaInventory>['scopedImport'];
    canSettle: (taskId: string, path: string, tool: typeof verifyTool | typeof mergeTool) => boolean;
  },
) {
  const { inventory, source, playtest, observation } = input;
  const playbackRun = playtest.runId && input.store.get<Run>('run', playtest.runId, input.owner);
  const drawings = observation?.drawings;
  if (
    inventory?.sourceSha256 !== source.sha256 ||
    !input.tools.some((name) => name === mergeTool || name === verifyTool) ||
    !playbackRun ||
    playbackRun.goalId !== input.goalId ||
    playbackRun.projectId !== playtest.projectId ||
    playbackRun.sessionId !== playtest.sessionId ||
    playtest.status !== 'passed' ||
    playtest.rendering !== 'browser-window' ||
    playtest.completionReason !== 'stop-when' ||
    !playtest.inputActions ||
    playtest.sourceSha256 !== source.sha256 ||
    observation?.playtestId !== playtest.id ||
    observation.sourceSha256 !== source.sha256 ||
    drawings?.resourceCoverage !== 'observed' ||
    !drawings.checked.length
  )
    return;
  const files = new Map(source.files.map((file) => [file.path, file.sha256]));
  for (const { delivery, handoff } of sealedHandoffs(input)) {
    if (delivery.taskStatus !== 'reported' && delivery.taskStatus !== 'verified') continue;
    const tool = delivery.taskStatus === 'reported' ? verifyTool : mergeTool;
    if (
      !input.tools.includes(tool) ||
      delivery.omittedFiles ||
      delivery.files?.length !== 1 ||
      delivery.files[0].kind !== 'added' ||
      files.has(handoff.path) ||
      handoff.omitted ||
      !handoff.candidates.length ||
      handoff.candidates.length > 4 ||
      !input.canSettle(delivery.taskId, handoff.path, tool)
    )
      continue;
    const consumed = handoff.candidates.flatMap((candidate) => {
      if (candidate.animation || candidate.mediaKind === 'video') return [];
      const binding = bindGameAssetHandoffCandidate(
        candidate,
        inventory.scopedGeneration(candidate.jobId),
        input.readReference,
      );
      if (!binding) return [];
      const asset = drawings.assets.find((item) => {
        if (
          item.response !== 'snapshot-byte-match' ||
          item.drawCaptures < 1 ||
          item.sha256 !== candidate.sha256 ||
          files.get(item.path) !== item.sha256
        )
          return false;
        const receipt = input.readImport(item.path);
        return (
          receipt?.sha256 === item.sha256 &&
          receipt.jobId === candidate.jobId &&
          receipt.layerZIndex === candidate.layerZIndex
        );
      });
      return asset
        ? [{ path: asset.path, sha256: asset.sha256, drawCaptures: asset.drawCaptures }]
        : [];
    });
    if (
      consumed.length !== handoff.candidates.length ||
      new Set(consumed.map(({ path }) => path)).size !== consumed.length
    )
      continue;
    const key = goalDigest([
      kind,
      tool === verifyTool ? 'metadata-verify-v1' : 'metadata-merge-v1',
      input.goalId,
      input.contractHash,
      delivery.taskId,
      handoff.sha256,
    ]);
    if (input.store.get(kind, key, input.owner)) continue;
    const anchor = {
      key,
      goalId: input.goalId,
      contractHash: input.contractHash,
      sourceVersion: source.sha256,
      taskId: delivery.taskId,
      taskSha256: delivery.taskSha256,
      manifestPath: handoff.path,
      manifestSha256: handoff.sha256,
    };
    const merge = { playtestId: playtest.id, consumed };
    const text = JSON.stringify({
      protocol: tool === verifyTool
        ? 'LIGHTMAO_GAME_ASSET_METADATA_VERIFY_V1' : 'LIGHTMAO_GAME_ASSET_METADATA_MERGE_V1',
      ...anchor,
      ...merge,
      instruction: tool === verifyTool
        ? '同源试玩已记录这份静态交付的素材字节响应和绘制。调用verify_subagent_result核验唯一封存清单及当前源码，之后再保存交接记录。素材位置、画质和目标仍以实际试玩核对。'
        : '同源试玩已记录本交付全部静态图层的字节响应和绘制，待合并的唯一文件是封存清单。用apply_subagent_changes保存来源记录，沿用现有重新核验、权限、租约与CAS。素材位置、画质和目标仍以新的实际试玩核对。',
      grantsPermissions: false,
      grantsAcceptance: false,
    }).replaceAll('<', '\\u003c');
    return {
      ...anchor,
      text,
      tools: [tool],
      mode: tool === verifyTool ? 'metadata-verify' as const : 'metadata-merge' as const,
      metadataTask: { taskId: delivery.taskId, tool } as const,
      merge,
    };
  }
}

export type GameAssetHandoffFocus = NonNullable<
  | ReturnType<typeof gameAssetHandoffFocus>
  | ReturnType<typeof gameAssetMotionPrepareFocus>
  | ReturnType<typeof gameAssetMotionAssemblyPlanFocus>
  | ReturnType<typeof gameAssetMotionRuntimeFocus>
  | NonNullable<ReturnType<typeof gameAssetMotionWiring>>['resume']
  | NonNullable<ReturnType<typeof gameAssetGodotMotionWiring>>['resume']
  | ReturnType<typeof gameAssetAssemblyPlanFocus>
  | ReturnType<typeof gameAssetMergeFocus>
>;

function gameAssetHandoffClaimTarget(focus: GameAssetHandoffFocus) {
  const assembly = focus.mode === 'assembly-plan' ? focus.assemblyPlan : undefined;
  const motion = assembly && 'motion' in assembly;
  const step = assembly && 'resume' in assembly ? undefined : motion
    ? assembly.steps[0]
    : assembly?.steps.find((item) => item.id === staticPlanStepId(focus.key));
  const id = step?.id ?? focus.key;
  return { id, step, motion, assembly, kind: step ? motion ? motionPlanKind : staticPlanKind : kind };
}

/** Read the same identity used by the atomic final-wire claim without consuming it. */
export function hasGameAssetHandoffFocus(
  store: Pick<Store, 'get'>, owner: string, focus: GameAssetHandoffFocus,
) {
  const target = gameAssetHandoffClaimTarget(focus);
  return !!store.get(target.kind, target.id, owner);
}

export function claimGameAssetHandoffFocus(
  store: Store,
  owner: string,
  runId: string,
  focus: GameAssetHandoffFocus,
) {
  const { id, step, motion, assembly, kind: claimKind } = gameAssetHandoffClaimTarget(focus);
  return (
    store.db.prepare('INSERT OR IGNORE INTO records(kind,id,owner,data) VALUES(?,?,?,?)').run(
      claimKind,
      id,
      owner,
      JSON.stringify({
        id,
        runId,
        sourceVersion: focus.sourceVersion,
        taskId: focus.taskId,
        manifestSha256: focus.manifestSha256,
        ...(step ? {
          goalId: focus.goalId,
          contractHash: focus.contractHash,
          stepDefinition: assemblyStepDefinition(step),
        } : {}),
      }),
    ).changes === 1
  );
}

function assemblyStepDefinition({ id, text, acceptance, editTarget }: AgentPlan['steps'][number]) {
  return goalDigest([id, text, acceptance, editTarget?.path, editTarget?.symbol, editTarget?.contextPaths]);
}

type MotionPlanScope = { goalId: string; contractHash: string; sessionId: string; projectId: string };

function scopedPlan(plan: AgentPlan | undefined, scope: MotionPlanScope): plan is AgentPlan {
  return !!plan && plan.goalId === scope.goalId && plan.contractHash === scope.contractHash &&
    plan.sessionId === scope.sessionId && plan.projectId === scope.projectId;
}

function hasAssemblyStepClaim(
  store: Pick<Store, 'get'>, owner: string, scope: MotionPlanScope, step: AgentPlan['steps'][number],
) {
  const motion = step.id.startsWith('motion-assembly-');
  if (!motion && !step.id.startsWith('asset-assembly-')) return false;
  const claim = store.get<{ goalId: string; contractHash: string; stepDefinition: string }>(
    motion ? motionPlanKind : staticPlanKind, step.id, owner,
  );
  if (claim?.goalId !== scope.goalId || claim.contractHash !== scope.contractHash) return false;
  const { id, text, editTarget, acceptance } = step;
  return claim.stepDefinition === assemblyStepDefinition(step) ||
    (motion && claim.stepDefinition === goalDigest({ id, text, editTarget, acceptance }));
}

function motionAssemblyStep(
  store: Pick<Store, 'get'>,
  owner: string,
  scope: MotionPlanScope,
  plan: AgentPlan | undefined,
  completed: boolean,
) {
  if (!scopedPlan(plan, scope)) return;
  return plan.steps.find((item) =>
    item.id.startsWith('motion-assembly-') && (item.status === 'completed') === completed &&
    hasAssemblyStepClaim(store, owner, scope, item),
  );
}

type MotionAssemblyInput = HandoffInput & {
  plan: AgentPlan;
  scope: MotionPlanScope;
  readPrepared: ReturnType<typeof gameMediaInventory>['scopedPreparedMotionByManifest'];
};

function motionAssemblyBinding(input: MotionAssemblyInput) {
  const { store, owner, source, plan, scope } = input;
  if (scope.goalId !== input.goalId || scope.contractHash !== input.contractHash) return;
  const step = motionAssemblyStep(store, owner, scope, plan, false);
  const [manifestPath, other] = step?.editTarget?.contextPaths ?? [];
  if (!step?.editTarget || !manifestPath || other) return;
  const claim = store.get<{ taskId: string; manifestSha256: string }>(motionPlanKind, step.id, owner);
  if (!claim) return;
  const sealed = [...sealedHandoffs(input, 'local-motion-qa')].find(({ delivery, handoff }) =>
    delivery.taskId === claim.taskId && handoff.sha256 === claim.manifestSha256);
  const prepared = sealed && input.readPrepared(manifestPath, source);
  if (!sealed || !prepared || prepared.manifestPath !== manifestPath ||
    !source.files.some(({ path, sha256 }) => path === manifestPath && sha256 === prepared.manifestSha256)) return;
  return { ...sealed, step, editTarget: step.editTarget, prepared };
}

/** Install once when execution reaches the sealed assembly step or a local
 * step on the same entry and exact manifest. The module still needs wiring. */
export function gameAssetMotionRuntimeFocus(input: MotionAssemblyInput & {
  engine?: string;
  canInstall: (args: CanvasAnimationInput | ThreeMediaInput) => boolean;
}) {
  if (input.engine && !['Web', 'Three.js'].includes(input.engine)) return;
  const { store, owner, source, plan, scope } = input;
  const binding = input.tools.includes(prepareTool) && motionAssemblyBinding(input);
  if (!binding || !plan.steps.some((item) =>
    item.status === 'in_progress' && item.editTarget?.path === binding.editTarget.path &&
    item.editTarget?.contextPaths?.includes(binding.prepared.manifestPath))) return;
  const { step, prepared, delivery, handoff } = binding;
  const three = input.engine === 'Three.js';
  const { outputDir, path } = (three ? threeMediaOutput : canvasAnimationOutput)(prepared.manifestSha256);
  const args: CanvasAnimationInput | ThreeMediaInput = {
    mode: three ? 'three-runtime' : 'canvas-runtime',
    sourcePath: prepared.manifestPath, expectedSourceSha256: prepared.manifestSha256, outputDir,
  };
  const key = goalDigest([kind, three ? 'three-runtime-handoff-v1' : 'canvas-runtime-handoff-v1',
    scope.goalId, scope.contractHash, step.id, prepared.manifestSha256]);
  if (store.get(kind, key, owner) || source.files.some((file) => file.path === path) ||
    !input.canInstall(args)) return;
  const anchor = {
    key, goalId: scope.goalId, contractHash: scope.contractHash, sourceVersion: source.sha256,
    taskId: delivery.taskId, taskSha256: delivery.taskSha256,
    manifestPath: handoff.path, manifestSha256: handoff.sha256,
  };
  const runtime = { planRevision: plan.revision, stepId: step.id, path, args };
  const text = JSON.stringify({
    protocol: 'LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1', ...anchor, runtime,
    instruction: '当前执行步骤指向已核实的动画清单。调用 prepare_game_asset({})，宿主会绑定清单、SHA和输出目录，只安装可直接导入的分页图集模块。本次保持现有游戏代码和计划。' +
      (three ? 'Three.js接续用await loadThreeAtlas(THREE)，createSprite后必须加入实际场景，按真实玩法事件的经过毫秒update；WebGL的实际画面和连续动作另行核对，不能借Canvas绘制诊断验收。'
        : '接续时根据原片事件、位置和可见时长绑定模块并实玩，生成帧率用于解码。'),
    grantsPermissions: false, grantsAcceptance: false,
  }).replaceAll('<', '\\u003c');
  return { ...anchor, text, tools: [prepareTool], mode: 'motion-runtime' as const, runtime };
}

/** Godot already has its player in the prepared bundle. Keep the sealed Main
 * step and all native loader bytes bound while code is read or edited. */
export function gameAssetGodotMotionWiring(input: MotionAssemblyInput & {
  readGodotPrepared: ReturnType<typeof gameMediaInventory>['scopedGodotMotionByManifest'];
  readPlaytest: () => PlaytestJob | undefined;
  readGodotEntry: () => GodotMotionEntryInspection | undefined;
  canEdit: (path: string) => boolean;
  planningForAuthorizedWriter?: boolean;
}) {
  const binding = motionAssemblyBinding(input);
  if (!binding) return;
  const { step, editTarget, delivery, handoff } = binding;
  const { source, scope, plan } = input;
  const prepared = input.readGodotPrepared(binding.prepared.manifestPath, source);
  const target = source.files.find(file => file.path === editTarget.path);
  if (!prepared?.eventClock || !target || !target.path.endsWith('.gd') || !input.canEdit(target.path) ||
    (!input.tools.includes('edit_file') && !input.planningForAuthorizedWriter)) return;
  const work = {
    protocol: 'LIGHTMAO_GAME_GODOT_MOTION_WIRING_V1', stepId: step.id, stepStatus: step.status,
    planRevision: plan.revision, sourceVersion: source.sha256,
    target: { path: target.path, sha256: target.sha256 }, preparationRef: prepared.ref,
    manifest: { path: prepared.manifestPath, sha256: prepared.manifestSha256 },
    helper: prepared.helper, firstVisibleFrame: prepared.firstVisibleFrame,
    instruction: '沿用封存接线步骤和已核实的Godot帧包。先回读目标脚本和manifest，从实际玩法事件确定角色、触发、时长与共同root。load("res://" + helper.path).new()后把helper和AnimatedSprite2D挂入实际树，load_animation(sprite,"res://" + manifest.path,false)成功后按同一事件的经过毫秒调用update_animation(sprite,elapsed_ms,duration_ms,false)。sprite保持完整帧尺寸和pivot；按原片像素矩形结合当前相机与父节点变换定位。只由游戏时钟推进，暂停时不累加，结束恢复原角色，重触发从0开始。修改后重新inspect_godot_integration，再用run_godot_playtest真实输入和同阶段原生截图、MovieWriter连续录像核对。当前静态接线、原生状态和接口诊断不证明视觉保真；完整同步音频仍需独立核验。',
    grantsPermissions: false, grantsAcceptance: false,
  };
  if (step.status !== 'pending' || !input.tools.includes('update_plan')) return { work };
  const playtest = input.readPlaytest();
  const entry = godotMotionAssemblyEntry({
    store: input.store, owner: input.owner, source, scope, playtest,
    inspected: input.readGodotEntry(), manifestPath: prepared.manifestPath, helperPath: prepared.helper.path,
  });
  if (!entry || !entry.targets.includes(target.path) || !playtest) return { work };
  const key = goalDigest([kind, 'resume-godot-motion-wiring-v1', scope.goalId, scope.contractHash,
    step.id, prepared.helper.sha256, target.sha256]);
  if (input.store.get(kind, key, input.owner)) return { work };
  const anchor = {
    key, goalId: scope.goalId, contractHash: scope.contractHash, sourceVersion: source.sha256,
    taskId: delivery.taskId, taskSha256: delivery.taskSha256,
    manifestPath: handoff.path, manifestSha256: handoff.sha256,
  };
  const steps: AgentPlan['steps'] = [{ ...step, status: 'in_progress' },
    ...plan.steps.filter(item => item.id !== step.id).map(item =>
      item.status === 'in_progress' ? { ...item, status: 'pending' as const } : item)];
  const assemblyPlan = {
    resume: true as const, engine: 'Godot' as const, planRevision: plan.revision, playtestId: playtest.id, steps,
    assets: [{ path: prepared.manifestPath, sha256: prepared.manifestSha256, jobId: prepared.jobId, ref: prepared.ref }],
  };
  const text = JSON.stringify({ ...work, ...anchor, assemblyPlanKey: key, nativeEntry: entry,
    instruction: '同版原生输入已执行，当前静态入口检查仍未发现本动画资源路径，实际播放未知。只用assemblyPlanKey调用update_plan恢复同一个封存接线步骤，随后按当前源码接线并原生重测。',
  }).replaceAll('<', '\\u003c');
  return { work, resume: { ...anchor, text, tools: ['update_plan'], assemblyPlanKey: key,
    mode: 'assembly-plan' as const, assemblyPlan } };
}

/** A new observed source can reactivate the same unfinished step. Merely
 * rolling the plan or replaying an unchanged build cannot reopen it. */
export function gameAssetMotionWiring(input: MotionAssemblyInput & {
  readRuntime: ReturnType<typeof gameMediaInventory>['scopedCanvasMotionByManifest'];
  readProbe: (manifestPath: string, sha256: string) => PlaytestJob | undefined;
  canEdit: (path: string) => boolean;
  planningForAuthorizedWriter?: boolean;
}) {
  const binding = motionAssemblyBinding(input);
  if (!binding) return;
  const { step, editTarget, prepared, delivery, handoff } = binding;
  const { source, scope, plan } = input;
  const runtime = input.readRuntime(prepared.manifestPath, source);
  const target = source.files.find((file) => file.path === editTarget.path);
  if (!runtime || !target || !input.canEdit(target.path) ||
      (!input.tools.includes('edit_file') && !input.planningForAuthorizedWriter)) return;
  const probe = input.readProbe(prepared.manifestPath, prepared.manifestSha256);
  const run = probe?.runId && input.store.get<Run>('run', probe.runId, input.owner);
  const loads = probe?.resourceLoads;
  const timeline = probe?.motionTimeline;
  const servedTarget = loads?.entries.find(({ path, httpStatus, sha256 }) =>
    path === target.path && httpStatus === 200 && !!sha256 && /^[a-f0-9]{64}$/u.test(sha256));
  const observed = probe && run && run.goalId === scope.goalId && run.sessionId === scope.sessionId &&
    run.projectId === scope.projectId && probe.sessionId === scope.sessionId && probe.projectId === scope.projectId &&
    probe.status === 'passed' && probe.rendering === 'browser-window' && probe.endedAt && probe.inputActions > 0 &&
    probe.assertions.length > 0 && probe.assertions.every(({ passed }) => passed) &&
    probe.motionProbe?.manifestPath === prepared.manifestPath &&
    probe.motionProbe.manifestSha256 === prepared.manifestSha256 &&
    timeline?.status === 'recorded' && timeline.bindingProtocol === preparedMotionProtocol &&
    loads?.sourceSha256 === probe.sourceSha256 && loads.coverage === 'observed' &&
    !loads.pendingRequests && !loads.omittedRequests && servedTarget?.sha256;
  const resourcesRequested = observed && loads.entries.some(({ path }) =>
    path === runtime.path || prepared.atlasPaths.includes(path));
  const importPath = relative(dirname(target.path), runtime.path);
  const work = {
    protocol: 'LIGHTMAO_GAME_MOTION_WIRING_V1', stepId: step.id, stepStatus: step.status, planRevision: plan.revision,
    sourceVersion: source.sha256, target: { path: target.path, sha256: target.sha256 },
    runtime, importSpecifier: importPath.startsWith('.') ? importPath : './' + importPath,
    firstVisibleFrame: prepared.firstVisibleFrame,
    ...(observed ? { probe: { id: probe.id, sourceSha256: probe.sourceSha256,
      currentSource: probe.sourceSha256 === source.sha256, observedCalls: timeline.observedCalls,
      moduleOrAtlasRequested: resourcesRequested } } : {}),
    instruction: observed && probe.sourceSha256 === source.sha256 && timeline.observedCalls > 0
      ? '同版已经采到绘制。沿用封存步骤，用asset-motion和原片同相位核对帧序、位置和时长，再确认接线。'
      : '沿用这个封存步骤和已安装模块。用模块的loadCanvasAnimation()预载一次，确认动画就绪后，从现有玩法事件取起始时间，在同一角色的渲染处按经过毫秒调用draw(ctx, elapsedMs, {x, y, width, height, durationMs, loop:false})，未加载或已结束继续画原角色。清单首帧可见框用于校准尺寸和共同锚点。录屏时间是参考位置，接线使用实际游戏事件。完成后同版实玩核对请求、实际连续绘制、位置和时长。',
    grantsPermissions: false, grantsAcceptance: false,
  };
  if (step.status !== 'pending' || !observed || resourcesRequested || timeline.observedCalls !== 0 ||
      !input.tools.includes('update_plan')) return { work };
  const identity = [scope.goalId, scope.contractHash, step.id, runtime.sha256];
  const legacy = input.store.get<{ sourceVersion?: string }>(kind,
    goalDigest([kind, 'resume-motion-wiring-v1', ...identity]), input.owner);
  const key = goalDigest([kind, 'resume-motion-wiring-v2', ...identity, servedTarget.sha256]);
  if (legacy?.sourceVersion === probe.sourceSha256 || input.store.get(kind, key, input.owner)) return { work };
  const anchor = {
    key, goalId: scope.goalId, contractHash: scope.contractHash, sourceVersion: source.sha256,
    taskId: delivery.taskId, taskSha256: delivery.taskSha256,
    manifestPath: handoff.path, manifestSha256: handoff.sha256,
  };
  const steps: AgentPlan['steps'] = [{ ...step, status: 'in_progress' },
    ...plan.steps.filter((item) => item.id !== step.id).map((item) =>
      item.status === 'in_progress' ? { ...item, status: 'pending' as const } : item)];
  const assemblyPlan = {
    resume: true as const, planRevision: plan.revision, playtestId: probe.id, steps,
    assets: [{ path: prepared.manifestPath, sha256: prepared.manifestSha256, jobId: prepared.jobId, ref: prepared.ref }],
  };
  const text = JSON.stringify({ ...work, ...anchor, assemblyPlanKey: key,
    instruction: '一次真实试玩记录到此动画零绘制且未请求模块或图集。调用update_plan，只传assemblyPlanKey，恢复同一个封存接线步骤。其它步骤保留。历史试玩不代表当前源码结果，接线后实际重测。',
  }).replaceAll('<', '\\u003c');
  return { work, resume: { ...anchor, text, tools: ['update_plan'], assemblyPlanKey: key,
    mode: 'assembly-plan' as const, assemblyPlan } };
}

export function gameAssetHandoffPlanRevision(focus: GameAssetHandoffFocus) {
  if (focus.mode === 'assembly-plan') return focus.assemblyPlan.planRevision;
  if (focus.mode === 'motion-runtime') return focus.runtime.planRevision;
}

export function scopedMotionAssemblyProbe(
  store: Pick<Store, 'get'>,
  owner: string,
  scope: MotionPlanScope,
  plan: AgentPlan | undefined,
  inventory: Pick<ReturnType<typeof gameMediaInventory>, 'scopedPreparedMotionByManifest'>,
  source: Readonly<EngineSnapshot>,
  pendingOnly = false,
) {
  const step = motionAssemblyStep(store, owner, scope, plan, false) ??
    (pendingOnly ? undefined : motionAssemblyStep(store, owner, scope, plan, true));
  const [path, other] = step?.editTarget?.contextPaths ?? [];
  if (!path || other) return;
  const prepared = inventory.scopedPreparedMotionByManifest(path, source);
  if (prepared) return { manifestPath: prepared.manifestPath, manifestSha256: prepared.manifestSha256 };
}

/** Keep sealed assembly steps across rolling plan refreshes while allowing the
 * model to defer them for other repairs. A model-authored ID is insufficient. */
export function retainGameAssetAssemblySteps(
  store: Pick<Store, 'get'>,
  owner: string,
  scope: MotionPlanScope,
  plan: AgentPlan | undefined,
  raw: unknown,
  rolloverMotion?: { stepId: string; planRevision: number },
) {
  if (!raw || typeof raw !== 'object' || !('steps' in raw) || !Array.isArray(raw.steps) ||
      !scopedPlan(plan, scope)) return raw;
  const retained = plan.steps.filter((step) =>
    step.status !== 'completed' && hasAssemblyStepClaim(store, owner, scope, step),
  );
  if (!retained.length) return raw;
  const bound = new Map(retained.map((step) => [step.id, step]));
  const steps = raw.steps.map((item) => {
    const step = bound.get(item?.id);
    return step ? { ...step, status: item.status } : item;
  });
  const present = new Set(steps.map((step) => step?.id));
  const missing = retained.filter((step) => !present.has(step.id));
  if (steps.length + missing.length > 12)
    throw Error('当前滚动计划须保留已核验的素材接线步骤。请合并其他步骤后继续。');
  for (const step of missing)
    steps.push({
      ...step,
      status: steps.some((item) => item?.status === 'in_progress') ? 'pending' : 'in_progress',
    });
  const carried = plan.revision === rolloverMotion?.planRevision && bound.get(rolloverMotion.stepId);
  if (carried && carried.status === 'in_progress' && carried.id.startsWith('motion-assembly-')) {
    return { ...raw, steps: steps.map((step) => {
      if (step?.id === carried.id) return carried;
      return step?.status === 'in_progress' ? { ...step, status: 'pending' as const } : step;
    }) };
  }
  return { ...raw, steps };
}

export function gameAssetHandoffAllows(focus: GameAssetHandoffFocus, name: string, raw: unknown) {
  if (focus.mode === 'motion-runtime') {
    const args = (focus.runtime.args.mode === 'three-runtime' ? threeMediaInput : canvasAnimationInput).safeParse(raw);
    return name === prepareTool && args.success && goalDigest(args.data) === goalDigest(focus.runtime.args);
  }
  if (focus.mode === 'motion-prepare') {
    const args = raw as (Partial<MotionPreparation> & { mode?: unknown; inspectionRef?: unknown }) | undefined;
    return name === prepareTool && !!args && args.mode === undefined && args.replaces === focus.motion.prepareArgs.replaces && args.inspectionRef === undefined &&
      Object.entries(focus.motion.prepareArgs).every(([key, value]) => args[key as keyof MotionPreparation] === value);
  }
  if ('metadataTask' in focus)
    return (
      name === focus.metadataTask.tool &&
      !!raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Object.keys(raw).length === 1 &&
      (raw as { taskId?: unknown }).taskId === focus.taskId
    );
  if (focus.mode === 'assembly-plan') {
    const args = raw as Pick<AgentPlan, 'steps'> | undefined;
    return (
      name === 'update_plan' &&
      Array.isArray(args?.steps) &&
      goalDigest(args.steps) === goalDigest(focus.assemblyPlan.steps.map(planStepIntent))
    );
  }
  if (name !== importTool || !raw || typeof raw !== 'object') return false;
  const args = raw as Partial<GameAssetHandoffImport>;
  return focus.candidates.some(
    (candidate) =>
      candidate.jobId === args.jobId &&
      candidate.layerZIndex === args.layerZIndex &&
      candidate.sha256 === args.expectedSha256 &&
      candidate.importArgs.path === args.path,
  );
}

type HandoffImportFocus = Extract<GameAssetHandoffFocus, { mode: 'import' }>;
export function gameAssetHandoffImportWireParameters(focus: HandoffImportFocus) {
  return focus.candidates.length === 1
    ? { type: 'object', properties: {}, additionalProperties: false }
    : { type: 'object', properties: { assetId: { type: 'string', enum: focus.candidates.map(({ assetId }) => assetId) } },
        required: ['assetId'], additionalProperties: false };
}

export function gameAssetHandoffImportArguments(focus: HandoffImportFocus, raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('交接导入参数须为对象。');
  const keys = Object.keys(raw);
  if (!keys.length && focus.candidates.length === 1) return focus.candidates[0].importArgs;
  if (keys.length === 1 && keys[0] === 'assetId') {
    const matches = focus.candidates.filter(({ assetId }) => assetId === (raw as { assetId?: unknown }).assetId);
    if (matches.length === 1) return matches[0].importArgs;
  }
  throw Error('交接导入只接收当前候选的assetId，实际素材路径和字节由宿主绑定。');
}

/** Only the wire declaration is narrowed. Pi validates the expanded arguments
 * against the real tool schema before any write or lease check. */
export function gameAssetMotionPrepareWireParameters(parameters: { properties?: Record<string, unknown> }) {
  const properties = parameters.properties ?? {};
  return {
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(motionOptions.map((name) => [name,
      name === 'keyColor' ? { type: 'string', pattern: exactKeyColor.source } : properties[name],
    ]).filter(([, schema]) => schema !== undefined)),
  };
}

export function gameAssetMotionPrepareArguments(
  focus: Extract<GameAssetHandoffFocus, { mode: 'motion-prepare' | 'motion-runtime' }>,
  raw: unknown,
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('素材加工参数须为对象。');
  const options = raw as Record<string, unknown>;
  if (focus.mode === 'motion-runtime') {
    if (Object.keys(options).length) throw Error('动画运行模块只接受宿主绑定的清单与目录。');
    return focus.runtime.args;
  }
  const bound = focus.motion.prepareArgs;
  if (Object.entries(options).some(([key, value]) => !motionOptions.some((name) => name === key) &&
      (!Object.hasOwn(bound, key) || bound[key as keyof MotionPreparation] !== value)) ||
    (options.keyColor !== undefined &&
      (typeof options.keyColor !== 'string' || !exactKeyColor.test(options.keyColor))))
    throw Error('交接路径已由宿主绑定，只接收当前声明的动画配置。');
  return { ...options, ...bound };
}

export function gameAssetAssemblyPlanArguments(
  focus: Extract<GameAssetHandoffFocus, { mode: 'assembly-plan' }>,
  raw: unknown,
) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length !== 1 ||
    (raw as { assemblyPlanKey?: unknown }).assemblyPlanKey !== focus.assemblyPlanKey
  )
    throw Error('本次 update_plan 只接收当前宿主给出的 assemblyPlanKey。');
  return { steps: focus.assemblyPlan.steps.map(planStepIntent) };
}
