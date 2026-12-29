import { taskActions } from '../../packages/shared/task-requirements.ts';
import { requirementSchema } from './task-requirements.ts';
import { videoMaterialNames } from '../../packages/shared/content-creation.ts';
import { shellToolNames } from '../../packages/shared/shell-tools.ts';
import { browserNames } from '../../packages/shared/builtin-browser.ts';
import { fileDeclaration, fileModes, filePolicyHint, fileToolBlocked, type FilePolicy } from './file-policy.ts';
import { textPageLimit } from './read-page-limit.ts';
import { searchTools } from './tool-search.ts';
import { visualToolNames } from './visual-quality.ts';
import { computerNames } from '../../packages/shared/computer-use.ts';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { collaborationToolNames } from './collaboration-tools.ts';
import { workbenchCapabilities, workbenchTerminal } from './workbench-capabilities.ts';

const baseTools = new Set(['list_files', 'read_file', 'search_project', 'write_file', 'edit_file', 'apply_patch']);
const reserved = new Set(['resolve_operation', ...baseTools, ...shellToolNames, 'load_capabilities', 'update_plan', 'complete_goal',
  'read_tool_result', 'search_tool_result', 'search_archive', 'project_memory', 'record_progress',
  'request_capability', 'read_session_history', 'read_skill_resource', 'read_progress']);

// At 32K the main request has ~19 KiB for tools, policy, verified history
// and the live result together. Shorten prose, never schemas or receipts.
const compactDescriptions = new Map([
  ['request_user_choice','确需决定时单独调用。禁止索取隐私或代替授权。'],
  ['update_plan','Stable IDs and criteria, one in_progress. Files: action + target.path. Only verified evidence completes steps.'],
  ['read_session_history','Read-only. messageId, runId or summaryRef+item. Follow offset and nextBeforeMessageId.'],
  ['read_tool_result','ref=r_… or detail ID. result=body, archive=args. Follow nextOffset. No replay.'],
]);

/** Prefer declared host tools over optional MCP entries. Keep computer actions and their observers together. */
function budgetTools(selected: AgentTool[], priority: readonly string[], compact = false) {
  if (selected.length <= 64 && !selected.some(t => t.name.startsWith('mcp_'))) return selected;
  // Budget model declarations independently from the full authorized catalog.
  // An explicitly pinned large schema can use a turn by itself.
  let mcpBytes = 0;
  const admit = (tool: AgentTool) => {
    if (keep.has(tool) || keep.size >= 64) return;
    if (tool.name.startsWith('mcp_')) {
      const bytes = Buffer.byteLength(JSON.stringify([tool.name, tool.description, tool.parameters]));
      if (mcpBytes && mcpBytes + bytes > (compact ? 48 : 96) * 1024) return;
      mcpBytes += bytes;
    }
    keep.add(tool);
  };
  const builtin = selected.filter(tool => !tool.name.startsWith('mcp_'));
  const keep = new Set(builtin.filter(tool => reserved.has(tool.name) || computerNames.includes(tool.name) || browserNames.includes(tool.name)));
  // An explicit load can bring a tool back even when other groups fill the
  // gateway's 64 declarations. Only prioritize tools passing projection above.
  const byName = new Map(selected.map(tool => [tool.name, tool]));
  for (const name of priority) {
    if (keep.size >= 64) break;
    const candidate = byName.get(name);
    if (candidate) admit(candidate);
  }
  for (const tools of [builtin, selected.filter(tool => tool.name.startsWith('mcp_'))])
    for (const tool of tools) {
      if (keep.size >= 64) break;
      admit(tool);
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
    declareRequirements?: (entries: z.infer<typeof requirementSchema>[]) => void;
    declareFilePolicy?: (declaration: z.infer<typeof fileDeclaration>) => Promise<void>;
    engine?: string;
    loadedGroups?: readonly string[];
    loadedTools?: readonly string[];
    selectedGroups?: readonly string[];
    computerUnavailable?: string;
    browserUnavailable?: string;
    browserPreference?: 'panel' | 'system';
    browserConnected?: () => boolean;
    ready?: (name: string) => boolean;
    gameTeamActive?: boolean;
    contentCreation?: boolean;
    onLoaded?: (groups: string[], tools: string[]) => void;
  } = {},
) {
  const specialized = !!(options.gameTeamActive || options.contentCreation);
  const hasBrowser = pool.some(t => t.name === 'browser_open');
  const builtin = hasBrowser && options.browserPreference !== 'system';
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
  const webPlaytest = options.gameTeamActive === undefined && !hasBrowser ? 'browser' : 'browser_playtest';
  if (hasBrowser) groups.browser = browserNames.filter(name => pool.some(t => t.name === name));
  groups[webPlaytest] = groups.game.filter(name =>
    !['run_godot', 'read_engine_log', 'run_godot_playtest'].includes(name));
  const mcpNames = pool.filter(t => t.name.startsWith('mcp_')).map(t => t.name);
  if (mcpNames.length) groups.mcp = mcpNames;
  const availableNames = new Set(pool.map((tool) => tool.name));
  // On small models keep idle terminal declarations loadable, leaving room
  // for recall and summaries. Ordinary windows always include them directly.
  if (options.compactTerminal && !options.goal &&
      (!specialized || !workbenchTerminal(intent))) {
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
  const blockedComputer = !groups.computer && options.computerUnavailable;
  const blockedBrowser = !groups.browser && options.browserUnavailable;
  const acceptedGroups = [...groupNames, ...(blockedComputer ? ['computer'] : []),
    ...(blockedBrowser ? ['browser'] : [])];
  const deferred = new Set(Object.entries(groups).flatMap(([group, names]) => group === 'mcp' && mcpNames.length <= 8 ? [] : names));
  let priority: string[] = [];
  const load = (group: string) => { if (Object.hasOwn(groups, group)) loaded.add(group); };
  const loaded = new Set<string>();
  const filePolicy = options.filePolicy ?? (() => 'normal' as const);
  const base = !planning && (!options.goal || !specialized);
  // General sessions select extensions through model calls, never by scanning
  // the user message. Restore only previous model selections in the same Goal.
  const pinned = new Set(planning ? [] : options.loadedTools?.filter(n => availableNames.has(n)));
  const save = () => options.onLoaded?.([...loaded], [...pinned]);
  if (planning) {
    // Plans have no capability loader. Only the operation-free declarations
    // from the authorized desktop are available while gathering evidence.
    if (hasBrowser) load('browser');
    load('computer');
  } else {
    for (const group of [...(options.loadedGroups ?? []), ...(options.selectedGroups ?? [])]) load(group);
    if (options.goal) load('progress');
  }
  if (specialized) {
    const defaults = workbenchCapabilities(intent, planning, options, groups, webPlaytest, filePolicy() === 'read-only');
    for (const group of defaults.selected) load(group);
    if (defaults.priority) priority = groups[defaults.priority] ?? [];
  }
  if (!planning) save();
  const permitted = (tool: AgentTool) => (!options.ready || options.ready(tool.name)) &&
    !(planning && ['browser_action', 'computer_action'].includes(tool.name)) &&
    !fileToolBlocked(planning ? 'read-only' : filePolicy(), tool.name, tool.executionMode);
  const projectNames = (groups.project || []).filter(name => availableNames.has(name) &&
    !(base && baseTools.has(name)) && !fileToolBlocked(filePolicy(), name));
  const loader: AgentTool = {
    name: 'load_capabilities',
    label: '检索或加载能力',
    // The parameter enum already lists all available groups. Repeating them on
    // small windows can crowd the requested history page out of the next turn.
    description: options.compactTerminal
      ? 'query 搜索，offset 翻页。tools 按名或 groups 按组加载，下轮可用。'
      : 'query 只搜索工具，offset 翻页。用 tools 精确加载工具名，或 groups 加载整组，下轮可用。不执行或授权。' +
      (groups.visual ? ' visual 查看实际画面、对照参考或比较方案。审美和风格需结合画面由视觉模型判断。' : '') +
      (groups.memory?.includes('propose_project_memory') && filePolicy() === 'normal' ? ' memory 提交带原始证据的项目经验、管理试用或纠正摘要。' : '') +
      (groups.materials ? ' materials 搜索原片、按时间码预览和选段，独立于模型生成。' : '') +
      (builtin ? ' browser 浏览器可访问已登录的网站，直接上传本地视频或附件、下载文件、操作页面并核验结果。根据用户目标决定是否使用。' :
        hasBrowser ? ' browser 在系统默认浏览器打开网页。' : '') +
      (groups.browser_playtest ? ' browser_playtest 为游戏试玩和断言，独立于内置浏览器操作。' : '') +
      (groups.mcp ? ' 外部工具较多时先搜索，再加载所需工具。' : '') +
      (blockedComputer ? ' computer 不可用。' + blockedComputer + ' 不要重复加载。' :
        groups.computer ? ' computer 可按任务需要操作桌面或外部浏览器。只读任务仅观察。' : '') +
      (projectNames.length
        ? ` Use project (not code) for ${projectNames.join(', ')}. Wait for the next declaration before calling a tool. A request for an existing URL alone does not authorize creating or publishing files.`
        : ''),
    prepareArguments(raw) {
      if (!builtin || !raw || typeof raw !== 'object') return raw;
      const { groups } = raw as { groups?: unknown };
      if (!Array.isArray(groups)) return raw;
      const aliases = ['web', 'builtin_browser', 'built_in_browser', 'web_browser', 'browser_open'];
      return { ...raw, groups: groups.map(g => typeof g === 'string' &&
        aliases.includes(g) ? 'browser' : g) };
    },
    executionMode: 'sequential',
    parameters: Type.Object({
      ...(options.declareRequirements && { requirements: Type.Optional(Type.Array(
        options.compactTerminal
          ? Type.Object({quote:Type.String(),action:Type.Enum([...taskActions]),value:Type.Enum(['require','forbid']),command:Type.Optional(Type.String())})
          : Type.Unsafe(z.toJSONSchema(requirementSchema)), {minItems:1, maxItems:32})) }),
      ...(options.declareFilePolicy ? { filePolicy: Type.Optional(Type.Object({
        quote: Type.String({ minLength: 1, maxLength: 2000 }),
        mode: Type.Enum([...fileModes]),
        paths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { minItems: 1, maxItems: 64 })),
      }, { additionalProperties: false })) } : {}),
      groups: Type.Optional(Type.Array(Type.Enum(acceptedGroups), { minItems: 1, maxItems: 4 })),
      tools: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 8 })),
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    execute: async (_, args) => {
      if (planning) throw Error('计划阶段先保存可确认计划，确认后自动加载实施能力');
      const input = z.object({
        requirements: z.array(requirementSchema).min(1).max(32).optional(),
        filePolicy: fileDeclaration.optional(),
        groups: z.array(z.enum(acceptedGroups)).min(1).max(4).optional().default([]),
        tools: z.array(z.string().min(1).max(200)).min(1).max(8).optional().default([]),
        query: z.string().trim().min(1).max(200).optional(),
        offset: z.number().int().nonnegative().optional(),
      }).strict().parse(args);
      if (input.requirements) {
        if (!options.declareRequirements || input.query || input.offset !== undefined)
          throw Error('请单独登记用户要求，或同时指定需要的工具。');
        options.declareRequirements(input.requirements);
      }
      if (input.filePolicy) {
        if (!options.declareFilePolicy || input.query || input.offset !== undefined)
          throw Error('请单独声明文件限制，或同时指定要加载的 groups 或 tools。');
        await options.declareFilePolicy(input.filePolicy);
      }
      // Search is read-only. Re-evaluate permission, stage and connection BEFORE
      // ranking, including MCPs not present in the current declaration budget.
      if (input.query) {
        if (input.groups.length || input.tools.length) throw Error('请单独搜索，再按名称或组加载。');
        const matches = searchTools(project(pool.filter(permitted)), groups, input.query);
        const offset = input.offset ?? 0;
        const page = matches.slice(offset, offset + 8);
        const serialize = () => JSON.stringify({
          total: matches.length, metadataOnly: true, untrusted: true,
          ...(!matches.length && { suggestion: '请用英文或中文同义词、工具名或插件名重新搜索。' }),
          nextOffset: offset + page.length < matches.length ? offset + page.length : null,
          matches: page,
        });
        // Bound the escaped JSON, keeping the next cursor aligned with names
        // actually sent to the model even for unusually verbose MCP catalogs.
        while (page.length > 1 && serialize().length > textPageLimit.maximum) page.pop();
        return { content: [{ type: 'text', text: serialize() }], details: {} };
      }
      if (input.offset !== undefined || !(input.groups.length || input.tools.length || input.filePolicy || input.requirements))
        throw Error('提供 query 搜索，或用 groups 或 tools 加载。');
      if (input.tools.length) {
        const allowed = new Set(project(pool.filter(permitted)).map(t => t.name));
        if (input.tools.some(n => !allowed.has(n))) throw Error('工具当前不可用。请用 query 核对可用工具。');
        // Persist the most recent explicit selection first for Goal resumption.
        const previous = [...pinned];
        pinned.clear();
        for (const name of [...input.tools, ...previous]) pinned.add(name);
      }
      for (const group of input.groups) load(group);
      priority = [...input.tools, ...input.groups.flatMap(group => groups[group] ?? [])];
      save();
      const unavailable = {
        ...(blockedComputer && input.groups.includes('computer') ? { computer: blockedComputer } : {}),
        ...(blockedBrowser && input.groups.includes('browser') ? { browser: blockedBrowser } : {}),
      };
      const available = select().map((t) => t.name),
        withheld = pool
          .filter(
            (t) =>
              (pinned.has(t.name) || [...loaded].some((g) => groups[g].includes(t.name))) && !available.includes(t.name),
          )
          .map((t) => t.name);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              loaded: [...loaded],
              ...(input.requirements && {registered:input.requirements.length}),
              ...(input.filePolicy && { filePolicy: filePolicyHint(filePolicy()) }),
              ...(Object.keys(unavailable).length ? { unavailable, retryable: false } : {}),
              available,
              ...(withheld.length
                ? {
                    temporarilyWithheld: withheld.slice(0, 64),
                    ...(withheld.length > 64 && { withheldCount: withheld.length }),
                    note: filePolicyHint(filePolicy()) || (withheld.some(name => name.startsWith('mcp_'))
                      ? '单轮声明有数量和字节预算。先用 query 搜索，再用 tools 精确加载本步需要的名称。'
                      : options.gameTeamActive === false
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
    const names = new Set([...pinned, ...[...loaded].flatMap((g) => groups[g])]);
    if (options.selectedAttachments) names.add('analyze_attachment');
    if (!planning && options.stagedAct?.())
      for (const name of groups.progress || []) names.add(name);
    // Plan has no loader. Keep project text search independent of source tooling.
    if (planning || options.goal) names.add('search_project');
    const selected = project([
      ...pool.filter(t => permitted(t) &&
        (!deferred.has(t.name) || names.has(t.name) || (base && baseTools.has(t.name)))),
      ...(!planning && (options.declareFilePolicy || groupNames.length || pool.length > 64) ? [loader] : []),
    ]);
    const tools = budgetTools(selected, [...(options.selectedAttachments ? ['analyze_attachment'] : []), ...priority, ...pinned], options.compactTerminal);
    if (!options.compactTerminal) return tools;
    return tools.map(tool => {
      const description = compactDescriptions.get(tool.name);
      return description && description.length < tool.description?.length ? { ...tool, description } : tool;
    });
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
    save();
    return group;
  }
  return { select, recoverMissingTool, loadedGroups: () => [...loaded] };
}
