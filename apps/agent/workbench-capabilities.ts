import { collaborationIntent } from './collaboration-policy.ts';
import { isBrowserGameEngine } from '../../packages/shared/game-engines.ts';

// This is a declaration hint only. A disabled plugin or unavailable provider
// must never turn a request for music into an open-ended project inspection.
export function audioCreationIntent(text: string) {
  if (
    /(?:不(?:要|用|必|需(?:要)?)?|禁止|别|无需).{0,6}(?:编|写|作曲|创作|制作|生成)|\b(?:do not|don't|never)\s+(?:compose|write|generate|create)\b/i.test(
      text,
    )
  )
    return false;
  return /(?:编(?:写|一|个|段|首|曲)?|创作|写|制作|生成|做|来一)[^。！？\n]{0,24}(?:旋律|音乐|乐曲|配乐|音效|背景乐|BGM)|(?:帮我|请|给我)作曲|(?:音乐|音频|旋律)生成|\b(?:compose|create|write|generate|make)\b[^.!?\n]{0,48}\b(?:melody|music|soundtrack|sound effects?)\b/i.test(
    text,
  );
}

// Only explicitly enabled workbenches supply these defaults. General sessions
// never enter this path. Independent visual review is model-selected in both.
export const workbenchTerminal = (intent: string) =>
  /命令|脚本|进程|终端|运行|执行|构建|编译|测试|安装|\b(?:bash|powershell|shell|cli|terminal|command|script|process|run|build|test|install|git|npm|pnpm|yarn|python)\b/i.test(
    intent,
  );

export function workbenchCapabilities(
  intent: string,
  planning: boolean,
  options: {
    gameTeamActive?: boolean;
    contentCreation?: boolean;
    goal?: boolean;
    stagedAct?: () => boolean;
    engine?: string;
  },
  groups: Record<string, string[]>,
  webPlaytest: string,
  readOnly: boolean,
) {
  const selected = new Set<string>();
  const load = (name: string) => selected.add(name);
  let priority: string | undefined;
  const codeIntent =
    /工程|项目|文件|代码|源码|函数|模块|公开接口|类定义|游戏|debug|\.[cm]?[jt]sx?\b|\b(?:project|code|source|function|module|exports?|imports?)\b/i.test(
      intent,
    );
  if (!planning) {
    if (/记忆|笔记|经验|避坑|更正|复盘|memory|note|retrospect/i.test(intent)) load('memory');
    if (options.contentCreation) {
      if (/讲解|知识|文字|排版|代码|动画|3D|UI|渲染|剪辑|导出/i.test(intent)) {
        load('project');
        load('terminal');
      }
      if (/搜索|搜集|查找|上网|找.{0,10}素材|网络素材|search/i.test(intent)) load('browser');
      const finding =
        /素材|实拍|实景|资料片|片段|搜片|取片|选段|影视资料|原片|空镜|口播|解说|访谈|知识|混剪|配画|[搜找].{0,12}视频|视频.{0,8}[搜找]|footage|b[ -]?roll|video search|search.{0,20}videos?|videos? (?:clips?|sources?)/i.test(
          intent,
        );
      if (finding && groups.materials) {
        load('materials');
        priority = 'materials';
      }
      if (
        (!finding && /镜头|真人|电影|光影|运镜|玄幻|战斗|视频|video/i.test(intent)) ||
        /文生视频|图生视频|生成.{0,10}镜头|seedance/i.test(intent)
      )
        load('video');
      if (/插图|封面|配图|分镜图|首帧|尾帧|生图|image/i.test(intent)) load('image');
      if (/旁白|配音|对白|语音|口播|解说|朗读|narrat|voice.?over|speech/i.test(intent))
        load('audio');
    }
    if (codeIntent) load('code');
    if (
      codeIntent ||
      /编译|构建|单测|测试|语法|npm|yarn|\b(?:test|build|check|typescript)\b|\.[cm]?[jt]sx?\b/i.test(
        intent,
      )
    )
      load('verification');
    if (
      options.goal ||
      /取舍|并行|会审|协作|独立评审|排障|反复|换方案|second opinion|independent review/i.test(
        intent,
      )
    )
      load('consultation');
    if (/电脑操作|操作电脑|操作桌面|computer[ _-]?use/i.test(intent)) load('computer');
    if (
      options.goal ||
      (!options.stagedAct &&
        /开发|复刻|还原|实现|修复|制作|构建|研发|进度|差距|验收|build|develop|implement|fix|recreat|replicat|progress|review/i.test(
          intent,
        ))
    )
      load('progress');
    if (
      !readOnly &&
      /(?:导出|更新|转换|\b(?:export|update|convert)\b).{0,100}\.(?:csv|tsv|json)\b|创建|实现|修复|修改|改得|改进|优化|美化|生成|开发|复刻|还原|写入|写文件|保存|添加|补齐|做一个|制作|准备.{0,24}(?:引擎|运行库|依赖)|build|create|implement|fix|edit|write|save|prepare.{0,24}(?:engine|runtime|dependenc)/i.test(
        intent,
      )
    )
      load('project');
    if (collaborationIntent(intent, { ...options, planning })) load('collaboration');
    if (
      /图片|立绘|角色图|贴图|序列帧|图标|透明|角色.{0,8}(走|跑|待机|动画)|sprite|seedream/i.test(
        intent,
      ) ||
      (/参考|复刻|还原|reference/i.test(intent) && /游戏|godot|game/i.test(intent))
    )
      load('image');
    if (/生成.{0,24}视频|制作.{0,24}视频|视频生成|大招动画|过场|seedance|\bCG\b/i.test(intent))
      load('video');
    const createAudio = !readOnly && audioCreationIntent(intent);
    if (
      groups.audio?.includes('generate_audio') &&
      (createAudio ||
        /配乐|音效|BGM|soundtrack|sound effects?|seed-audio/i.test(intent) ||
        (/复刻|还原|reference|replicat/i.test(intent) && /游戏|godot|game/i.test(intent)))
    ) {
      load('audio');
      if (createAudio) priority = 'audio';
    }
    if (/游戏|godot|试玩|素材槽位|候选素材|切换.{0,12}素材|playtest|game/i.test(intent)) {
      const nativeIntent = /\bgodot\b/i.test(intent);
      const webEngine = /浏览器|\bbrowser\b|\bhtml\b|\bcanvas\b|\bthree\.?js\b|\bweb\b/i.test(
        intent,
      );
      const nativeProject = options.engine?.toLowerCase() === 'godot';
      const browserProject = isBrowserGameEngine(options.engine || '');
      load(
        nativeIntent && webEngine
          ? 'game'
          : nativeIntent
            ? 'godot'
            : webEngine
              ? webPlaytest
              : nativeProject
                ? 'godot'
                : browserProject
                  ? webPlaytest
                  : 'game',
      );
    }
    if (/参考|视觉|音频|录屏|评分|感知|序列帧|图标|透明|reference|perception/i.test(intent))
      load('perception');
  }
  if (planning && codeIntent) load('code');
  return { selected, priority };
}
