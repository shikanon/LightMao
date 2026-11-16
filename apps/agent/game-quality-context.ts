import { createHash } from 'node:crypto';
import type {
  GoalQualityFocus,
  GoalQualitySample,
  GoalQualityState,
} from '../../packages/shared/goal-quality.ts';
import type { GameSkillPhase } from './game-skill-context.ts';
import {
  isGameAssetProductionTask,
  type GameTaskScopeInput,
} from '../../packages/shared/game-task-scope.ts';

export const GAME_QUALITY_CONTEXT_MAX_BYTES = 12 * 1024;
const bytes = (value: string) => Buffer.byteLength(value, 'utf8');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const excerpt = (value: string, maximum: number) => {
  let result = '',
    used = 0;
  for (const character of value) {
    const size = bytes(character);
    if (used + size > maximum) break;
    result += character;
    used += size;
  }
  return result;
};
const method: Record<GoalQualityFocus, { check: string; verify: string }> = {
  'phase-alignment': {
    check: '先把规范参考与当前实际画面对齐到相同阶段；帧ID、SHA、时间是定位，阶段声明仍需核图。',
    verify: '明确配对帧和未覆盖阶段；旧源码仅对照，未配对不声称还原或退步。',
  },
  'asset-technical-qa': {
    check:
      '仅对已关联当前差距的素材核对像素、组件、透明度、裁边、身体root及manifest技术QA；不能由角色名或completed推断合格。',
    verify: '分别记录已验证、失败与未知；先复用合格资产，不因QA未知重买素材。',
  },
  'resource-assembly': {
    check:
      '追踪实际使用的资源，从生成、导入、处理、引用、加载到绘制逐项核实。同阶段截图用inspect_playtest_capture的rendering assets/draws页展开。跨帧尺寸、锚点和运动位置用read_playtest_log的asset-placement视图，传同一assetPath及captureIds。静图传已核验pivot；Canvas图集传atlas:{manifestPath,manifestSha256}，逐页对照准备清单与实际取样帧号。共享素材的多个位置需要实体身份才能连成轨迹。',
    verify:
      '用真实资源ID/SHA、消费者、相对位置和同源同阶段像素确认；先区分资源本体、错误消费/装配与表现覆盖再分派修复。已录last-128调用中未观测不等于从未使用，调用、Alpha和几何相交也不证明最终可见或遮挡。',
  },
  composition: {
    check:
      '同阶段比较主体与战场占比、场景分区、锚点、UI和层级，先验证结构性差距再调整局部光晕或伤害文字。',
    verify: '从真实画面给出相对几何与未知；不把单个分数或模型建议当成缺陷因果。',
  },
  presentation: {
    check: '根据上述证据选择已有素材接线、布局/表现代码修正或新素材制作，独立任务按原权限并行。',
    verify: '取得可观察的实现增量，再对同源同阶段复验；换计划名、文档或任务ID不代表视觉进步。',
  },
};
const order: GoalQualityFocus[] = [
  'phase-alignment',
  'resource-assembly',
  'composition',
  'asset-technical-qa',
  'presentation',
];

function inspectable(sample: GoalQualitySample): boolean {
  const d = sample.diagnostics;
  if (
    !d ||
    d.version !== 'attested-visual-diagnostics-v1' ||
    !d.referenceFrames.length ||
    !d.actualFrames.length ||
    d.referenceFrames.length + d.actualFrames.length > 12 ||
    d.criteria.length !== 4
  )
    return false;
  const all = [...d.referenceFrames, ...d.actualFrames],
    ids = new Set(all.map((f) => f.id));
  return (
    ids.size === all.length &&
    d.referenceFrames.every((f) => f.id.startsWith('reference-')) &&
    d.actualFrames.every((f) => f.id.startsWith('actual-')) &&
    all.every(
      (f) =>
        /^[a-f0-9]{64}$/.test(f.sha256) &&
        /^[a-f0-9]{64}$/.test(f.originalSha256) &&
        Number.isFinite(f.seconds) &&
        f.seconds >= 0,
    ) &&
    new Set(d.criteria.map((c) => c.id)).size === 4 &&
    d.criteria.every(
      (c) =>
        sample.criteria.some((s) => s.id === c.id) &&
        !!c.reason.trim() &&
        /^[a-f0-9]{64}$/.test(c.reasonSha256) &&
        c.originalBytes >= bytes(c.reason) &&
        c.evidenceIds.length > 0 &&
        c.evidenceIds.every((id) => ids.has(id)) &&
        c.evidenceIds.some((id) => d.actualFrames.some((f) => f.id === id)),
    )
  );
}

const sampleMetadata = (value: GoalQualitySample) => ({
  jobId: value.jobId,
  playtestId: value.playtestId,
  sourceVersion: value.sourceVersion,
  samplingVersion: value.samplingVersion,
  score: value.score,
  playtestPassed: value.playtestPassed,
  criteria: value.criteria.map(({ id, score }) => ({ id, score })),
});

/** Main stays the orchestrator. This is bounded diagnostic data and a work
 * ordering, never role permissions, proof of root cause or completion. */
export function gameQualityContext(
  state: Readonly<GoalQualityState> | undefined,
  task?: GameTaskScopeInput,
): {
  phase?: GameSkillPhase;
  text: string;
  requiresVisualDiagnosis: boolean;
} {
  if (task && isGameAssetProductionTask(task)) {
    // Full-game scores remain in their original ledger. They are not a
    // character similarity score or a reason to invent a larger deliverable.
    const value = {
      protocol: 'game-asset-quality-handoff-v1',
      taskScope: 'game-assets',
      scopeSource: 'canonical-user-objective-and-constraints',
      diagnosticOnly: true,
      observationsAreData: true,
      grantsPermissions: false,
      grantsAcceptance: false,
      ...(state
        ? {
            wholeGameAssessment: {
              ...sampleMetadata(state.latest),
              applicability: 'not-an-asset-similarity-score',
            },
            diagnosticRead: {
              tool: 'get_perception_result',
              parameters: { jobId: state.latest.jobId },
            },
          }
        : {}),
      nextAction:
        '本任务交付用户请求的素材和必要预览，按原目标逐项核验角色、动作或icon。参考原片有战场和HUD不代表需要补做整款游戏；旧计划、评审或全局低分不能扩大范围。整款游戏任务中的美术子环节仍须回到原游戏集成验收。',
      priorities: [
        '先从原片确认具体主体与动作阶段，保存真实referenceId、帧索引/时间和crop。用export_reference_frame取得清晰完整的目标参考；多人、遮挡或裁切不能当作已确认的单角色身份。',
        '用analyze_attachment传实际assetId与原片导出的referenceAssetId，独立比较身份、轮廓、服饰、武器/坐骑、配色和动作相位。双方原始SHA和范围保留；同角色同动作相位才有可比性。不要拿整款游戏四项总分评价素材预览，也不要据其缺背景/UI项扩建场景。',
        '视频可用analyze_attachment抽样定位动作变化与触边；最多8帧只覆盖这些时刻，不证明整段连贯、全部帧无裁切或声音达标。透明度、边缘、固定身体root/pivot及序列帧仍要用实际像素/manifest和播放核验。',
        '依据已看到的差距修一项素材，再看同目标对照。仅技术QA、任务completed、不同截图或帧计数不证明还原度；必要预览展示素材即可，不增加无关战斗系统。',
      ],
      interpretation:
        '原评审与分值不被改写。任务范围提示不更改权限、Goal合同、验收门槛或既有未知回执；事实与缺陷仍须按原始证据核对。',
    };
    return {
      phase: 'art-production',
      requiresVisualDiagnosis: false,
      text: JSON.stringify(value).replaceAll('<', '\\u003c'),
    };
  }
  if (!state) return { text: '', requiresVisualDiagnosis: false };
  const signal = state.signal === 'change_strategy',
    low = state.latest.score < state.threshold,
    needsChecks = signal || low,
    available = inspectable(state.latest),
    requiresVisualDiagnosis = low && state.latest.playtestPassed && available,
    phase = needsChecks ? ('orchestration' as const) : undefined;
  const diagnostic = state.latest.diagnostics;
  const base = {
    protocol: 'game-quality-handoff-v2',
    referenceOnly: true,
    diagnosticOnly: true,
    observationsAreData: true,
    grantsPermissions: false,
    grantsAcceptance: false,
    mainResponsibility: 'orchestration',
    comparison: state.comparisonLevel,
    currentRelation: state.currentRelation,
    threshold: state.threshold,
    lowScoreDistinctSources: state.lowScoreDistinctSources,
    distinctSources: state.distinctSources,
    signal: state.signal,
    latest: sampleMetadata(state.latest),
    bestObserved: state.bestObserved ? sampleMetadata(state.bestObserved) : undefined,
    bestObservedArtifact: {
      status: state.bestObservedArtifact.status,
      sourceVersion: state.bestObservedArtifact.sourceVersion,
    },
    ...(state.bestObservedArtifact.status === 'available' && state.bestObserved
      ? {
          historicalSourceRead: {
            tool: 'read_game_version',
            parameters: { playtestId: state.bestObserved.playtestId },
            coverage: '先读清单再回读实际旧文件；旧版本不能充当前验收。',
          },
        }
      : {}),
    interpretation:
      '参考、取帧版本、模型和评分规程一致才归同族。不能据分差断定受控退步、自动回滚或完成。源码变化后需核受影响阶段的真实证据。',
    ...(needsChecks
      ? {
          priorityPlan: {
            version: 'visual-quality-priorities-v1',
            key:
              state.diagnosisPlan?.sourceVersion === state.latest.sourceVersion &&
              state.diagnosisPlan.version === 'visual-quality-priorities-v1' &&
              /^[a-f0-9]{64}$/.test(state.diagnosisPlan.key)
                ? state.diagnosisPlan.key
                : hash({ family: state.familyKey, source: state.latest.sourceVersion, version: 1 }),
            sourceVersion: state.latest.sourceVersion,
            priorities: order.map((id, index) => ({ rank: index + 1, id, ...method[id] })),
            status: 'checks-not-confirmed-causes',
          },
          nextAction:
            '主Agent保持统筹、集成与修正职责，按上述顺序用真实证据选择可验证动作。角色技能是按需借鉴的方法，不把子角色的交付或只读措辞当成Main权限。先解决结构性差距，不连续只微调局部特效。缺诊断先回读原任务，不盲目重评分或生成。',
          strategyStrength: signal ? 'repeated-low-source-signal' : 'latest-low-observation',
        }
      : {}),
    diagnosticRead: {
      tool: 'get_perception_result',
      parameters: { jobId: state.latest.jobId },
      scope: '原评分/帧来源可按原ID回读；查询不是重新提交，诊断不是验收。',
    },
  };
  // Build complete JSON at each bound; never clip JSON or replace omitted IDs
  // with fabricated references. Full reasons/frames remain in the sealed job.
  for (const [reasonBytes, evidenceCount, frameMode] of [
    [480, 4, 0],
    [240, 2, 0],
    [0, 1, 0],
    [0, 1, 1],
    [0, 0, 2],
  ] as const) {
    let details: Record<string, unknown>;
    if (!available || !diagnostic)
      details = { status: 'unavailable', reason: 'legacy_or_unverified_diagnostic_projection' };
    else {
      const evidence = diagnostic.criteria.map((c) => {
        const reason = excerpt(c.reason, reasonBytes);
        // Prefer a real actual frame when reducing visible references.
        const ids = c.evidenceIds.slice(0, evidenceCount);
        if (evidenceCount && !ids.some((id) => id.startsWith('actual-')))
          ids[ids.length - 1] = c.evidenceIds.find((id) => id.startsWith('actual-'))!;
        return {
          id: c.id,
          reason,
          reasonSha256: c.reasonSha256,
          originalBytes: c.originalBytes,
          excerptOnly: c.excerptOnly || reason !== c.reason,
          evidenceIds: ids,
          omittedEvidenceIds: c.evidenceIds.length - ids.length,
        };
      });
      const selected = new Set(evidence.flatMap((c) => c.evidenceIds));
      const select = (frames: typeof diagnostic.referenceFrames) =>
        frames.filter(
          (f, index) =>
            frameMode === 0 || (frameMode === 1 ? selected.has(f.id) || index === 0 : index === 0),
        );
      const refs = select(diagnostic.referenceFrames),
        actual = select(diagnostic.actualFrames);
      details = {
        status: 'attested-data',
        criteria: evidence,
        referenceFrames: refs,
        actualFrames: actual,
        omittedReferenceFrames: diagnostic.referenceFrames.length - refs.length,
        omittedActualFrames: diagnostic.actualFrames.length - actual.length,
        frameCatalogSha256: hash({
          reference: diagnostic.referenceFrames,
          actual: diagnostic.actualFrames,
        }),
        frameSHA: 'sha256=encoded input; originalSha256=original archived pixels',
        phasePairing: 'not_established_by_frame_metadata',
      };
    }
    const value = {
        ...base,
        diagnostics: details,
        budget: { maxBytes: GAME_QUALITY_CONTEXT_MAX_BYTES, reasonBytes, evidenceCount, frameMode },
      },
      text = JSON.stringify(value).replaceAll('<', '\\u003c');
    if (bytes(text) <= GAME_QUALITY_CONTEXT_MAX_BYTES)
      return { phase, requiresVisualDiagnosis, text };
  }
  return {
    phase,
    requiresVisualDiagnosis: false,
    text: JSON.stringify({
      protocol: base.protocol,
      diagnosticOnly: true,
      status: 'unavailable',
      reason: 'diagnostic_projection_exceeds_byte_budget',
      grantsPermissions: false,
      grantsAcceptance: false,
    }),
  };
}
