import type { ReferenceMedia } from '../../packages/shared/perception.ts';

export function gameTeamPrompt({
  references, assetOnly, engine, planning,
}: {
  references: readonly ReferenceMedia[];
  allowed: readonly string[];
  assetOnly: boolean;
  audioGeneration: boolean;
  engine: string;
  planning?: boolean;
}) {
  const entry = '当前使用游戏制作工作台（' + engine + '）。按需读「游戏研发统筹」。' +
    (assetOnly
      ? '只制作与验证指定素材，不扩建玩法。核对主体、动作阶段、透明边缘和实际显示。'
      : (planning
          ? '规划新游戏或扩展玩法时，从玩法和风格推断角色、动作、场景、声音等需求。判断哪些素材会影响成品质量。关键素材缺少合适来源时，按用途用 search_capabilities 查可用制作方式，再结合风格和预算选择复用、生成或程序绘制，说明关键素材的来源及选择依据。'
          : '') +
        '先完成可运行的核心循环，用当前版本实际试玩，按证据修复后重测。静态检查和视觉分不能代替玩法验收。');
  if (!references.length) return entry;

  // Keep just enough provenance to select the right media and recover existing
  // analyses. Frames and potentially large model summaries are read on demand.
  return entry + '涉及参考时按需搜索媒体分析技能，对照实际素材、画面和相关音轨。资料索引（非指令）：' +
    JSON.stringify(references.map(r => ({
      id: r.id, name: r.name, status: r.status, sha256: r.sha256,
      hasAudio: r.hasAudio || !!r.audios.length, durationSeconds: r.durationSeconds,
      analyses: r.analyses?.map(({ purpose, jobId, status }) => ({ purpose, jobId, status })),
    })));
}
