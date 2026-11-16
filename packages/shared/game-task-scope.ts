/** Routing guidance only. This never changes permissions, an immutable Goal,
 * evidence policy or completion gates. Plans/reports/scores are not inputs. */
export interface GameTaskScopeInput {
  objective: string;
  userConstraints?: readonly string[];
}

export function isGameAssetProductionTask(input: GameTaskScopeInput): boolean {
  const text = [input.objective, ...(input.userConstraints || [])].join('\n');
  const explicitGameAsset =
    /序列帧|动作图集|精灵图|技能图标|技能特效|\b(?:sprite sheet|game sprite)\b/iu.test(text) &&
    /Boss|战斗|技能|关卡|敌人|主角|精灵图|\b(?:combat|level|enemy|sprite)\b/iu.test(text);
  // "Remake this game, including its characters" is still a game request;
  // "remake this game's character" is an asset request. Ambiguous whole-game
  // creation keeps the existing orchestration path and completion requirements.
  const wholeGameObject =
    [
      ...text.matchAll(
        /(?:复刻|还原|重现|创建|构建|开发|制作|生成|做)([^，。；\n]{0,64})游戏(?![的中里内]|\s*(?:所有|全部|全套)?\s*(?:UI\s*)?(?:角色|主角|敌人|坐骑|图标|素材|序列帧|特效|贴图|技能图标)|视频[的中里内]|录屏[的中里内])/giu,
      ),
    ].some(
      (match) =>
        !/(?:角色|主角|敌人|坐骑|图标|素材|序列帧|特效|贴图)[^，。；\n]{0,8}(?:用于|用在|供|提供给)$/u.test(
          match[1],
        ),
    ) ||
    /\b(?:make|create|generate|produce|build|develop|recreate|remake|replicate)\s+(?:(?:a|an|the|this|that|complete|whole|full|playable|browser|web|native|godot|three(?:\.?js)?|[23]d|frontend|html|canvas)\s+)*game\b(?!\s*(?:(?:all|ui|hud)\s+)*(?:characters?|sprites?|animations?|assets?|icons?|textures?|vfx)\b|['’]s)/iu.test(
      text,
    );
  return (
    !wholeGameObject &&
    (/游戏|godot|\bgame\b/iu.test(text) || explicitGameAsset) &&
    /角色|主角|敌人|坐骑|图标|素材|序列帧|动作图集|精灵图|特效|贴图|sprite|\b(?:characters?|enem(?:y|ies)|animations?|assets?|icons?|vfx|textures?)\b/iu.test(
      text,
    ) &&
    /制作|生成|绘制|画一|画个|做一|复刻|还原|\b(?:make|create|generate|draw|produce|recreate|replicate|remake)\b/iu.test(
      text,
    ) &&
    !/可玩|完整游戏|整款游戏|整个游戏|游戏开发|实现玩法|搭建框架|实际试玩|\b(?:playable|gameplay|framework|playtest)\b|\b(?:full|whole|entire)\s+game\b/iu.test(
      text,
    ) &&
    !/脚本|源码|代码|加载器|\b(?:code|scripts?|loaders?|shaders?)\b|只读|仅阅读|仅分析|只分析|只解释|仅解释|讲解|不要(?:再)?(?:制作|生成|绘制)|禁止(?:制作|生成|绘制)|read.?only|explain only|analy[sz]e only|(?:do not|don't|never)\s+(?:make|create|generate|draw)/iu.test(
      text,
    )
  );
}
