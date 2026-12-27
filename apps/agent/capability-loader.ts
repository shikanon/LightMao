import { videoMaterialNames } from '../../packages/shared/content-creation.ts';
import { shellToolNames } from '../../packages/shared/shell-tools.ts';
import { browserNames } from '../../packages/shared/builtin-browser.ts';
import { browserIntent } from './browser-intent.ts';
import { filePolicyHint, fileToolBlocked, projectFilePolicy, type FilePolicy } from './file-policy.ts';
import { visualTask, visualToolNames } from './visual-quality.ts';
import { computerNames } from '../../packages/shared/computer-use.ts';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { collaborationToolNames } from './collaboration-tools.ts';
import { collaborationIntent } from './collaboration-policy.ts';
import { isBrowserGameEngine } from '../../packages/shared/game-engines.ts';

// This is a declaration hint only. A disabled plugin or unavailable provider
// must never turn a request for music into an open-ended project inspection.
export function audioCreationIntent(text: string) {
  if (/(?:不(?:要|用|必|需(?:要)?)?|禁止|别|无需).{0,6}(?:编|写|作曲|创作|制作|生成)|\b(?:do not|don't|never)\s+(?:compose|write|generate|create)\b/i.test(text))
    return false;
  return /(?:编(?:写|一|个|段|首|曲)?|创作|写|制作|生成|做|来一)[^。！？\n]{0,24}(?:旋律|音乐|乐曲|配乐|音效|背景乐|BGM)|(?:帮我|请|给我)作曲|(?:音乐|音频|旋律)生成|\b(?:compose|create|write|generate|make)\b[^.!?\n]{0,48}\b(?:melody|music|soundtrack|sound effects?)\b/i.test(text);
}

const baseTools = new Set(['list_files', 'read_file', 'search_project', 'write_file', 'edit_file', 'apply_patch']);
const reserved = new Set([...baseTools, ...shellToolNames, 'load_capabilities', 'update_plan', 'complete_goal',
  'read_tool_result', 'search_tool_result', 'search_archive', 'project_memory', 'record_progress',
  'request_capability', 'read_session_history', 'read_skill_resource', 'read_progress']);

/** Prefer declared host tools over optional MCP entries. Keep computer actions and their observers together. */
function budgetTools(selected: AgentTool[], priority: readonly string[]) {
  if (selected.length <= 64) return selected;
  const builtin = selected.filter(tool => !tool.name.startsWith('mcp_'));
  const keep = new Set(builtin.filter(tool => reserved.has(tool.name) || computerNames.includes(tool.name) || browserNames.includes(tool.name)));
  // An explicit load can bring a tool back even when other groups fill the
  // gateway's 64 declarations. Only prioritize tools passing projection above.
  const byName = new Map(selected.map(tool => [tool.name, tool]));
  for (const name of priority) {
    if (keep.size >= 64) break;
    const candidate = byName.get(name);
    if (candidate) keep.add(candidate);
  }
  for (const tools of [builtin, selected.filter(tool => tool.name.startsWith('mcp_'))])
    for (const tool of tools) {
      if (keep.size >= 64) break;
      keep.add(tool);
    }
  return selected.filter(tool => keep.has(tool));
}

/** Loading declarations never grants permissions; every call still rechecks current policy. */
export function capabilityLoader(
  pool: AgentTool[],
  intent: string,
  planning: boolean,
  project: (tools: AgentTool[]) => AgentTool[] = (tools) => tools,
  options: {
    goal?: boolean;
    compactTerminal?: boolean;
    selectedAttachments?: boolean;
    stagedAct?: () => boolean;
    filePolicy?: () => FilePolicy;
    engine?: string;
    loadedGroups?: readonly string[];
    computerUnavailable?: string;
    browserUnavailable?: string;
    browserConnected?: () => boolean;
    ready?: (name: string) => boolean;
    gameTeamActive?: boolean;
    contentCreation?: boolean;
    onLoaded?: (groups: string[]) => void;
  } = {},
) {
  const intentScope = browserIntent(intent, { professionalPlaytest: options.gameTeamActive });
  const builtin = pool.some(t => t.name === 'browser_open');
  const suppressComputer = intentScope.scoped || intentScope.forbidden;
  if (suppressComputer) pool = pool.filter(t => !computerNames.includes(t.name));
  const materials = options.contentCreation ? videoMaterialNames.filter(name => pool.some(t => t.name === name)) : [];
  const groups: Record<string, string[]> = {
    ...(materials.length ? { materials } : {}),
    ...(pool.some(t => t.name === 'computer_session') ? { computer: computerNames } : {}),
    ...(pool.some(t => t.name === 'consult_specialists') ? {consultation:['consult_specialists']} : {}),
    ...(pool.some(t => t.name === 'verify_project') ? {verification:['verify_project']} : {}),
    code: ['search_project', 'inspect_module_links', 'read_game_version', 'search_web_guidance', 'read_web_guidance'],
    progress: ['record_progress', 'read_progress'],
    project: ['write_file', 'edit_file', 'apply_patch', 'delete_file', 'asset_inventory', 'prepare_frontend_engine'],
    collaboration: collaborationToolNames,
    ...(pool.some(t=>visualToolNames.some(name=>name===t.name)) ? {visual:[...visualToolNames]} : {}),
    perception: [
      'list_references',
      'analyze_reference',
      'analyze_attachment',
      'get_perception_result',
      'evaluate_game_visuals',
      'inspect_playtest_capture',
      'inspect_reference_frame',
      'export_reference_frame',
      'export_reference_foreground',
      'import_reference_frame',
    ],
    image: [
      'generate_image',
      'decompose_reference_image',
      'inspect_game_asset_pixels',
      'get_media_job',
      'wait_media_job',
      'import_generated_asset',
      'prepare_game_asset',
    ],
    video: [
      'generate_video',
      'get_media_job',
      'wait_media_job',
      'import_generated_asset',
      'prepare_game_asset',
    ],
    audio: ['generate_audio', 'get_media_job', 'wait_media_job', 'import_generated_asset', 'prepare_game_asset'],
    game: [
      'start_game_preview',
      'list_game_previews',
      'close_game_preview',
      'list_game_asset_slots',
      'edit_game_asset_slot',
      'run_browser_playtest',
      'run_godot_playtest',
      'read_playtest_log',
      'run_godot',
      'read_engine_log',
    ],
  };
  // The broad group remains a compatible explicit/legacy cross-engine load.
  // Automatic game intent needs only the chosen engine's complete declarations.
  // These are views of the same authorized tool objects, not weaker schemas.
  groups.godot = groups.game.filter(name => name !== 'run_browser_playtest');
  // Browser controls and professional playtests have independent permissions,
  // state and evidence. Older standalone callers didn't declare a runtime scope.
  const webPlaytest = options.gameTeamActive === undefined && !builtin ? 'browser' : 'browser_playtest';
  if (builtin) groups.browser = browserNames;
  groups[webPlaytest] = groups.game.filter(name =>
    !['run_godot', 'read_engine_log', 'run_godot_playtest'].includes(name));
  const mcpNames = pool.filter(t => t.name.startsWith('mcp_')).map(t => t.name);
  if (mcpNames.length) groups.mcp = mcpNames;
  const availableNames = new Set(pool.map((tool) => tool.name));
  // On small models keep idle terminal declarations loadable, leaving room
  // for recall and summaries. Ordinary windows always include them directly.
  if (options.compactTerminal && !options.goal &&
      !/命令|脚本|进程|终端|运行|执行|构建|编译|测试|安装|\b(?:bash|powershell|shell|cli|terminal|command|script|process|run|build|test|install|git|npm|pnpm|yarn|python)\b/i.test(intent)) {
    const terminal = shellToolNames.filter(name => availableNames.has(name));
    if (terminal.length) groups.terminal = terminal;
  }
  // Memory is file-first: the read-only project_memory tool stays always
  // available (it is intentionally not in a deferred group). The memory group
  // surfaces the ordinary file writers plus summary disputes for memory intents.
  // Group visibility is not a grant; write access is rechecked per call.
  const noteTools=['write_file','edit_file','delete_file','dispute_history_summary','propose_project_memory'].filter(n=>availableNames.has(n));
  if(noteTools.length)groups.memory=noteTools;
  if (options.gameTeamActive !== undefined)
    for (const group of Object.keys(groups)) {
      groups[group] = groups[group].filter((name) => availableNames.has(name));
      if (!groups[group].length) delete groups[group];
    }
  // Shared job lookup/import tools do not provide image or video generation.
  // Keep them in the audio group without advertising two spurious groups.
  if (options.gameTeamActive === false) {
    for (const kind of ['image', 'video'])
      if (!groups[kind]?.includes('generate_' + kind)) delete groups[kind];
    // When no generator is configured the remaining declarations still support history.
    if (options.contentCreation && !groups.audio?.includes('generate_audio')) {
      if (!groups.image && !groups.video && groups.audio) groups.media = groups.audio;
      delete groups.audio;
    }
  }
  const groupNames = Object.keys(groups);
  // An unavailable group may be queried for a reason, never made executable.
  const blockedComputer = !groups.computer &&
    (suppressComputer ? '当前任务限制了浏览器范围，不可连接系统应用。' : options.computerUnavailable);
  const blockedBrowser = !groups.browser && options.browserUnavailable;
  const acceptedGroups = [...groupNames, ...(blockedComputer ? ['computer'] : []),
    ...(blockedBrowser ? ['browser'] : [])];
  const deferred = new Set(Object.entries(groups).flatMap(([group, names]) => group === 'mcp' ? [] : names));
  let priority: string[] = [];
  const load = (group: string) => { if (Object.hasOwn(groups, group)) loaded.add(group); };
  const loaded = new Set<string>();
  const initialPolicy = projectFilePolicy(intent);
  const filePolicy = options.filePolicy ?? (() => initialPolicy);
  const base = !planning && !options.goal;
  // A preservation constraint such as "不写文件" is not a source-search request.
  // Keep positive coding/read intent in the rest of the same instruction.
  const sourceIntent = intent.replace(
    /(?:不(?:要|再|用|需要|必)?|无需|禁止|别)(?:改写|修改|编辑|写入|写|改)(?:任何|原始|本地|项目的|这个|这些|现有|所有)?(?:文件|工程|项目|代码|源码)/g,
    '',
  );
  const codeIntent =
    /代码|源码|函数|模块|公开接口|类定义|游戏|工程|项目|文件|debug|\bcode\b|\bproject\b|\bsource\b|\bfunction\b|\bmodule\b|\bexports?\b|\bimports?\b/i.test(
      sourceIntent,
    );
  if (!planning) {
    if (/记忆|笔记|经验|避坑|更正|复盘|memory|note|retrospect/i.test(intent)) load('memory');
    for (const group of options.loadedGroups || [])
      load(group);
    if (options.contentCreation) {
      if (/讲解|知识|文字|排版|代码|动画|3D|UI|渲染|剪辑|导出/i.test(intent)) {
        load('project');
        load('terminal');
      }
      if (/搜索|搜集|查找|上网|找.{0,10}素材|网络素材|search/i.test(intent)) load('browser');
      const finding = /素材|实拍|实景|资料片|片段|搜片|取片|选段|影视资料|原片|空镜|口播|解说|访谈|知识|混剪|配画|[搜找].{0,12}视频|视频.{0,8}[搜找]|footage|b[ -]?roll|video search|search.{0,20}videos?|videos? (?:clips?|sources?)/i.test(intent);
      if (finding && groups.materials) {
        load('materials');
        priority = groups.materials;
      }
      if ((!finding && /镜头|真人|电影|光影|运镜|玄幻|战斗|视频|video/i.test(intent)) ||
          /文生视频|图生视频|生成.{0,10}镜头|seedance/i.test(intent)) load('video');
      if (/插图|封面|配图|分镜图|首帧|尾帧|生图|image/i.test(intent)) load('image');
      if (/旁白|配音|对白|语音|口播|解说|朗读|narrat|voice.?over|speech/i.test(intent)) load('audio');
    }
    if (codeIntent) load('code');
    if (codeIntent || /编译|构建|单测|测试|语法|npm|yarn|\b(?:test|build|check|typescript)\b|\.[cm]?[jt]sx?\b/i.test(intent)) load('verification');
    if (options.goal || /取舍|并行|会审|协作|独立评审|排障|反复|换方案|second opinion|independent review/i.test(intent)) load('consultation');
    if (visualTask(intent)) load('visual');
    if (builtin && intentScope.requested) load('browser');
    if (/电脑操作|操作电脑|操作桌面|浏览器|打开.{0,24}(网页|网站|应用|窗口)|点击|控件|computer[ _-]?use|https:\/\/|\b(?:Chrome|Safari|Finder|TextEdit|Edge|msedge|browser)\b/i.test(intent))
      load('computer');
    if (options.goal || (!options.stagedAct &&
        /开发|复刻|还原|实现|修复|制作|构建|研发|进度|差距|验收|build|develop|implement|fix|recreat|replicat|progress|review/i.test(intent)))
      load('progress');
    if (
      filePolicy() !== 'read-only' &&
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
    const createAudio = filePolicy() !== 'read-only' && audioCreationIntent(intent);
    if (
      pool.some((tool) => tool.name === 'generate_audio') &&
      (createAudio || /配乐|音效|BGM|soundtrack|sound effects?|seed-audio/i.test(intent) ||
        (/复刻|还原|reference|replicat/i.test(intent) && /游戏|godot|game/i.test(intent)))
    ) {
      load('audio');
      if (createAudio) priority = groups.audio || [];
    }
    if (/游戏|godot|试玩|素材槽位|候选素材|切换.{0,12}素材|playtest|game/i.test(intent)) {
      const nativeIntent = /\bgodot\b/i.test(intent);
      const browserIntent = /浏览器|\bbrowser\b|\bhtml\b|\bcanvas\b|\bthree\.?js\b|\bweb\b/i.test(intent);
      const nativeProject = options.engine?.toLowerCase() === 'godot';
      const browserProject = isBrowserGameEngine(options.engine || '');
      load(nativeIntent && browserIntent ? 'game'
        : nativeIntent ? 'godot' : browserIntent ? webPlaytest
        : nativeProject ? 'godot' : browserProject ? webPlaytest : 'game');
    }
    if (/参考|视觉|音频|录屏|评分|感知|序列帧|图标|透明|reference|perception/i.test(intent))
      load('perception');
    options.onLoaded?.([...loaded]);
  }
  const projectNames = (groups.project || []).filter(name => availableNames.has(name) &&
    !(base && baseTools.has(name)) && !fileToolBlocked(filePolicy(), name));
  const loader: AgentTool = {
    name: 'load_capabilities',
    label: '按需加载能力',
    // The parameter enum already lists all available groups. Repeating them on
    // small windows can crowd the requested history page out of the next turn.
    description: (options.compactTerminal
      ? 'Load authorized groups next turn. No execution or grants.'
      : `Load authorized tools next turn from ${groupNames.join(', ')}. No execution or grants.`) +
      (groups.materials ? ' materials 搜索原片、按时间码预览和选段，独立于模型生成。' : '') +
      (builtin ? ' browser 为可见内置浏览器，打开项目网页调用 browser_open，后续用 browser_action。' : '') +
      (groups.browser_playtest ? ' browser_playtest 为游戏试玩和断言，独立于内置浏览器操作。' : '') +
      (groups.mcp ? ' Load mcp to prioritize authorized external tools when declarations are full.' : '') +
      (blockedComputer ? ' computer 不可用。' + blockedComputer + ' 不要重复加载。' :
        groups.computer ? ' computer 仅用于用户指定的外部浏览器或电脑操作。' : '') +
      (projectNames.length
        ? ` Use project (not code) for ${projectNames.join(', ')}. Wait for the next declaration before calling a tool. A request for an existing URL alone does not authorize creating or publishing files.`
        : ''),
    prepareArguments(raw) {
      if (!builtin || !raw || typeof raw !== 'object') return raw;
      const { groups } = raw as { groups?: unknown };
      if (!Array.isArray(groups)) return raw;
      const aliases = ['web', 'builtin_browser', 'built_in_browser', 'web_browser', 'browser_open'];
      return { ...raw, groups: groups.map(g => typeof g === 'string' &&
        (aliases.includes(g) || (g === 'game' && intentScope.scoped && !groupNames.includes(g))) ? 'browser' : g) };
    },
    parameters: Type.Object({
      groups: Type.Array(Type.Enum(acceptedGroups), {
        minItems: 1,
        maxItems: 4,
      }),
    }),
    execute: async (_, args) => {
      const input = z
        .object({
          groups: z
            .array(z.enum(acceptedGroups))
            .min(1)
            .max(4),
        })
        .strict()
        .parse(args);
      if (planning) throw Error('计划阶段先保存可确认计划，确认后自动加载实施能力');
      for (const group of input.groups) load(group);
      priority = input.groups.flatMap(group => groups[group] ?? []);
      options.onLoaded?.([...loaded]);
      const unavailable = {
        ...(blockedComputer && input.groups.includes('computer') ? { computer: blockedComputer } : {}),
        ...(blockedBrowser && input.groups.includes('browser') ? { browser: blockedBrowser } : {}),
      };
      const available = select().map((t) => t.name),
        withheld = pool
          .filter(
            (t) =>
              [...loaded].some((g) => groups[g].includes(t.name)) && !available.includes(t.name),
          )
          .map((t) => t.name);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              loaded: [...loaded],
              ...(Object.keys(unavailable).length ? { unavailable, retryable: false } : {}),
              ...(builtin && loaded.has('browser') && !available.includes('browser_action')
                ? { next: '先调用 browser_open 打开页面，成功后自动提供观察与操作工具。' } : {}),
              available,
              ...(withheld.length
                ? {
                    temporarilyWithheld: withheld,
                    note: filePolicyHint(filePolicy()) || (options.gameTeamActive === false
                      ? '能力已加载；当前阶段暂缓部分工具，请按当前可用工具推进。'
                      : '能力已加载；当前阶段要求先实际试玩，重复load不能恢复暂缓的读取或写入。请使用当前available中的真实试玩工具取得错误或状态证据。'),
                  }
                : {}),
            }),
          },
        ],
        details: {},
      };
    },
  };
  function select() {
    // computer_session can bring a background task into the visible panel.
    if (!planning && options.browserConnected?.()) load('browser');
    const names = new Set([...loaded].flatMap((g) => groups[g]));
    if (options.selectedAttachments) names.add('analyze_attachment');
    if (!planning && options.stagedAct?.())
      for (const name of groups.progress || []) names.add(name);
    if (planning && codeIntent) for (const name of groups.code || []) names.add(name);
    const policy = planning ? 'read-only' : filePolicy();
    const selected = project([
      ...pool.filter(t => (!options.ready || options.ready(t.name)) && !fileToolBlocked(policy, t.name, t.executionMode) &&
        (!deferred.has(t.name) || names.has(t.name) || (base && baseTools.has(t.name)))),
      ...(!planning && groupNames.length ? [loader] : []),
    ]);
    return budgetTools(selected, options.selectedAttachments ? ['analyze_attachment', ...priority] : priority);
  }
  // An undeclared call can request a declaration, never execute or replay arguments.
  function recoverMissingTool(name: string, requestGroups?: ReadonlySet<string>) {
    if (planning || !availableNames.has(name) ||
        (!deferred.has(name) && !mcpNames.includes(name)) || (base && baseTools.has(name))) return;
    const already = [...loaded].find(group => groups[group].includes(name));
    // Siblings in a single model response use the same declaration snapshot.
    if (select().some(tool => tool.name === name))
      return already && requestGroups && !requestGroups.has(already) ? already : undefined;
    const group = already ?? groupNames.find(group => groups[group].includes(name));
    if (!group) return;
    const previous = priority;
    priority = [name, ...groups[group]];
    loaded.add(group);
    if (!select().some(tool => tool.name === name)) {
      priority = previous;
      if (!already) loaded.delete(group);
      return;
    }
    options.onLoaded?.([...loaded]);
    return group;
  }
  return { select, recoverMissingTool, loadedGroups: () => [...loaded] };
}
