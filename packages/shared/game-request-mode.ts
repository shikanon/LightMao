import type { WorkMode } from './types.ts';
import { isGameAssetProductionTask } from './game-task-scope.ts';

/** Current user request only. Selects an existing lifecycle, without changing
 * permissions, references, budgets, acceptance or any prior Goal. */
export function gameRequestWorkMode(input: {
  prompt: string;
  workMode?: WorkMode;
  access: 'read' | 'write';
}): WorkMode {
  if (input.workMode !== undefined) return input.workMode;
  if (input.access !== 'write') return 'act';
  const text = input.prompt.trim();
  if (
    /只读|仅阅读|仅分析|只分析|只解释|仅解释|不要(?:再)?(?:写|实现)|禁止(?:写|实现)|read.?only|\b(?:analysis|explanation|plan) only\b|(?:do not|don't|never)\s+(?:write|implement)\b/iu.test(text) ||
    /(?:不要|禁止|不用|无需|不需要)(?:再)?(?:创建|开发|制作|生成|复刻)[^，。；\n]{0,64}游戏(?![的中里内]|\s*(?:角色|主角|敌人|图标|素材|序列帧|特效|贴图))/u.test(text) ||
    /(?:do not|don't|never)\s+(?:create|develop|make|generate|produce|build|recreate|replicate|remake)\s+(?:(?:a|an|the|this|that|complete|whole|full|playable|browser|web|native|godot|three(?:\.?js)?|[23]d|frontend|html|canvas)\s+)*game\b(?!\s*(?:characters?|sprites?|animations?|assets?|icons?|textures?|vfx)\b|['’]s)/iu.test(text) ||
    isGameAssetProductionTask({ objective: text })
  ) return 'act';
  const creation = text.split(/[，。；\n;,]/u).some((clause) => {
    const value = clause.trim();
    if (
      /^(?:请|帮我)?(?:讲解|解释|介绍|只做|仅做|修复|修改|调整|检查|评审|评价|评估|如何|怎么|怎样)/u.test(value) ||
      /(?:给我|提供|编写|写一|写个|制定|设计|生成)[^，。；\n]{0,40}(?:开发|制作|创建)[^，。；\n]{0,20}游戏[^，。；\n]{0,20}(?:方案|计划|教程)/u.test(value) ||
      /^(?:请|帮我)?(?:分析)?(?:如何|怎么|怎样)/u.test(value) ||
      /^(?:please\s+)?(?:explain|describe|analy[sz]e|review|plan|how to)\b/iu.test(value)
    ) return false;
    return (
      // Engine and dimension names lengthen a normal game object ("可以直接
      // 游玩的Three.js 3D浏览器游戏"). Keep the same bounded clause in negative
      // and positive matching so naming an engine cannot drop Goal admission.
      /(?:复刻|还原|重现|创建|构建|开发|制作|生成|做)(?:[^，。；\n]{0,64})游戏(?![的中里内]|\s*(?:角色|主角|敌人|图标|素材|序列帧|特效|贴图))/u.test(value) ||
      /\b(?:make|create|generate|produce|build|develop|recreate|remake|replicate)\s+(?:(?:a|an|the|this|that|complete|whole|full|playable|browser|web|native|godot|three(?:\.?js)?|[23]d|frontend|html|canvas)\s+)*game\b(?!\s*(?:characters?|sprites?|animations?|assets?|icons?|textures?|vfx)\b|['’]s)/iu.test(value)
    );
  });
  return creation ? 'goal' : 'act';
}

/** Matches the reference-game verifier's strict default. Explicit Goal settings
 * remain caller controlled. This grants no evidence or completion. */
export const automaticGameGoalOptions = {
  evidencePolicy: 'playtest',
  visualMinScore: 90,
} as const;
