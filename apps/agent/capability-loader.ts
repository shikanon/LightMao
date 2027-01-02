import { validateToolArguments, type JsonObject } from '@earendil-works/pi-ai';
import { inventoryPath } from './system-inventory.ts';
import { memoryDirectiveSchema, type MemoryDirective } from './memory-directive.ts';
import { taskActions } from '../../packages/shared/task-requirements.ts';
import { validDeliveryPath } from '../../packages/shared/run-results.ts';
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
import { workbenchCapabilities } from './workbench-capabilities.ts';

const baseTools = new Set(['list_files', 'read_file', 'search_project', 'write_file', 'edit_file', 'apply_patch']);
const reserved = new Set(['request_user_choice','resolve_operation','report_draft','session_files', ...baseTools, ...shellToolNames, 'load_capabilities', 'update_plan', 'complete_goal',
  'read_tool_result', 'search_tool_result', 'search_archive', 'project_memory', 'record_progress',
  'request_capability', 'search_capabilities', 'read_session_history', 'read_skill_resource', 'read_progress']);

// At 32K the main request has ~19 KiB for tools, policy, verified history
// and the live result together. Compact declarations, preserve runtime validation and receipts.
const compactDescriptions = new Map([
  ['search_capabilities','按用途搜能力，默认全部，仅摘要。offset 翻页。planningOnly 仅供规划。'],
  ['load_capabilities','tools 或 groups 按需加载，下轮可用。query 搜索，offset 翻页。memory 提交经验。'],
  ['apply_patch','Read first. Up to 16 paths. Delete only on request. Unique exact lines:\n*** Begin Patch\n*** Update File: path\n@@\n context\n-old\n+new\n*** Add File: path\n+content\n*** End Patch'],
  ['edit_file','Unique exact oldText or atomic edits with expectedSha256. No overlap.'],
  ['list_files','List or search recursively by glob **/fuzzy query. cursor=next.'],
  ['search_project','Literal/glob **. Flags r regex/i caseless/w word. Follow next. Verify current source and SHA.'],
  ['read_skill_resource','读技能或指定 tool 的用法。market: 按设置安装官方技能。'],
  ['search_tool_result','Search ref literal/regex. Follow nextOffset. read_tool_result at match offset and view.'],
  ['search_archive','Substring. Follow nextCursor even on empty hits. Check coverage.complete. Read hits by ref.'],
  ['project_memory','query检索，id查证据，history查旧版，按version续页。工作稿需核实。'],
  ['request_user_choice','确需决定时单独调用。禁止索取隐私或代替授权。'],
  ['update_plan','Stable IDs and criteria, one in_progress. Files: action + target.path. Only verified evidence completes steps.'],
  ['read_session_history','Read-only. messageId, runId or summaryRef+item. Follow offset and nextBeforeMessageId.'],
  ['read_tool_result','ref=r_… or detail ID. result=body, archive=args. Follow nextOffset. No replay.'],
]);

/** Prefer declared host tools over optional MCP entries. Keep computer actions and their observers together. */
function budgetTools(selected: AgentTool[], priority: readonly string[], compact = false, limit = 64) {
  if (selected.length <= limit && !selected.some(t => t.name.startsWith('mcp_'))) return selected;
  // Budget model declarations independently from the full authorized catalog.
  // An explicitly pinned large schema can use a turn by itself.
  let mcpBytes = 0;
  const admit = (tool: AgentTool) => {
    if (keep.has(tool) || keep.size >= limit) return;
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
    if (keep.size >= limit) break;
    const candidate = byName.get(name);
    if (candidate) admit(candidate);
  }
  for (const tools of [builtin, selected.filter(tool => tool.name.startsWith('mcp_'))])
    for (const tool of tools) {
      if (keep.size >= limit) break;
      admit(tool);
    }
  return selected.filter(tool => keep.has(tool));
}

/** Loading declarations never grants permissions; every call still rechecks current policy. */
export function capabilityLoader(
  pool: AgentTool[],
  _intent: string,
  planning: boolean,
  project: (tools: AgentTool[]) => AgentTool[] = (tools) => tools,
  options: {
    goal?: boolean;
    /** The host publishes one invocation declaration for these tools. */
    guided?: (name: string) => boolean;
    compactTerminal?: boolean;
    selectedAttachments?: boolean;
    stagedAct?: () => boolean;
    filePolicy?: () => FilePolicy;
    applyMemory?: (directive:MemoryDirective) => Promise<string>;
    resumePrevious?: (quote: string) => unknown;
    declareRequirements?: (entries: z.infer<typeof requirementSchema>[]) => void;
    declareFilePolicy?: (declaration: z.infer<typeof fileDeclaration>) => Promise<void>;
    engine?: string;
    loadedGroups?: readonly string[];
    loadedTools?: readonly string[];
    selectedGroups?: readonly string[];
    audioUnavailable?: () => string;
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
  // The game workbench defaults to its configured runtime.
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
  if (options.compactTerminal && !options.goal) {
    const terminal = shellToolNames.filter(name => availableNames.has(name));
    if (terminal.length) groups.terminal = terminal;
    // Leave space for the actual history page and avoid recompressing an
    // unchanged summary. Keep direct receipt reads and capability search.
    if (!planning && options.guided) {
      groups.archive = ['search_archive', 'search_tool_result'].filter(n => availableNames.has(n));
      if (availableNames.has('request_capability')) groups.plugins = ['request_capability'];
    }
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
  const blockedAudio = !availableNames.has('generate_audio') && options.audioUnavailable;
  const acceptedGroups = [...groupNames, ...(blockedComputer ? ['computer'] : []),
    ...(blockedBrowser ? ['browser'] : []), ...(!groups.audio && blockedAudio ? ['audio'] : [])];
  const actions = taskActions.filter(action => options.gameTeamActive || !['playtest','gameAssets','gameMotion','matchReference'].includes(action));
  const declaration = requirementSchema.extend({action:z.enum(actions)});
  const deferred = new Set(Object.entries(groups).flatMap(([group, names]) => group === 'mcp' && !options.guided && mcpNames.length <= 8 ? [] : names));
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
    if (hasBrowser) load('browser');
    load('computer');
  } else {
    for (const group of [...(options.loadedGroups ?? []), ...(options.selectedGroups ?? [])]) load(group);
    if (options.goal) load('progress');
  }
  if (specialized) {
    const defaults = workbenchCapabilities(planning, options, groups, webPlaytest);
    for (const group of defaults.selected)
      if (!options.guided || groups[group]?.some(name => !options.guided?.(name))) load(group);
    priority = [...pinned, ...(mcpNames.length <= 8 ? mcpNames : []),
      'inspect_godot_integration', 'plan_subagents', 'delegate_subagent', ...defaults.priority];
  }
  if (!planning) save();
  const permitted = (tool: AgentTool) => (!options.ready || options.ready(tool.name)) &&
    !(planning && ['browser_action', 'computer_action'].includes(tool.name)) &&
    !fileToolBlocked(planning ? 'read-only' : filePolicy(), tool.name,
      (tool as {readOnly?: boolean}).readOnly ? 'read-only' : tool.executionMode);
  const projectNames = (groups.project || []).filter(name => availableNames.has(name) &&
    !(base && baseTools.has(name)) && !fileToolBlocked(filePolicy(), name));
  const loader: AgentTool = {
    name: 'load_capabilities',
    label: '检索或加载能力',
    // The parameter enum already lists all available groups. Repeating them on
    // small windows can crowd the requested history page out of the next turn.
    description: options.guided
      ? '按名称 tools 或分组 groups 加载通用与外部工具，下轮可用。技能工具通过 invoke_capability 调用。兼容 query 搜索工具和 offset 翻页。' +
        (groups.memory?.includes('propose_project_memory') && filePolicy() === 'normal' ? ' memory 组可提交经验或纠正摘要。' : '')
      : options.compactTerminal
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
      ...(options.applyMemory && {memory: Type.Optional(options.compactTerminal ? Type.Object({}, {additionalProperties:true,description:'action: turn/session/resetTurn/resetSession/remember/correct/observe/feedback; quote,title,value'}) : Type.Object({
        action: Type.Enum([...memoryDirectiveSchema.shape.action.options]),quote:Type.String(),
        title:Type.Optional(Type.String()),value:Type.Optional(Type.String()),previous:Type.Optional(Type.String()),
        noteId:Type.Optional(Type.String()),temporary:Type.Optional(Type.Boolean())
      },{additionalProperties:false}))}),
      ...(options.resumePrevious && {resumePrevious: Type.Optional(Type.String({minLength:1,description:'用户要求继续上次任务的原句，首次操作前恢复回执'}))}),
      ...(options.declareRequirements && { requirements: Type.Optional(Type.Array(
        options.compactTerminal
          // Describe optional input shapes once. The same declaration schema
          // below parses nested requirements for every context window.
          ? Type.Object({
              quote: Type.String(), action: Type.Enum(actions), value: Type.Enum(['require','forbid']),
            }, { additionalProperties: true, description:
              'Optional: command, path, format(json/csv/tsv/raw), rows, columns, consistent, derive{field,listField,counts,codePath,constantOnly}.' })
          : Type.Unsafe(z.toJSONSchema(declaration)), {minItems:1, maxItems:32})) }),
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
        memory: memoryDirectiveSchema.optional(),
        resumePrevious: z.string().trim().min(1).optional(),
        requirements: z.array(declaration).min(1).max(32).optional(),
        filePolicy: fileDeclaration.optional(),
        groups: z.array(z.enum(acceptedGroups)).min(1).max(4).optional().default([]),
        tools: z.array(z.string().min(1).max(200)).min(1).max(8).optional().default([]),
        query: z.string().trim().min(1).max(200).optional(),
        offset: z.number().int().nonnegative().optional(),
      }).strict().parse(args);
      if (input.memory) {
        if (!options.applyMemory || Object.keys(args as object).length!==1)
          throw Error('请单独调用 memory，临时约定不要写成项目记忆。');
        return {content:[{type:'text',text:await options.applyMemory(input.memory)}],details:{}};
      }
      if (input.resumePrevious) {
        if (!options.resumePrevious || Object.keys(args as object).length !== 1)
          throw Error('请单独调用 resumePrevious 绑定上一任务。');
        const result = options.resumePrevious(input.resumePrevious);
        return {content:[{type:'text',text:JSON.stringify(result)}],details:{}};
      }
      let protectedInputs = 0;
      if (input.requirements) {
        if (!options.declareRequirements || input.query || input.offset !== undefined)
          throw Error('请单独登记用户要求，或同时指定需要的工具。');
        // A global read-only declaration already forbids file delivery. Some
        // readers repeat it as a pathless "deliver" ban. Elide only this
        // exact duplicate, never a path, an expected file, or a scope change.
        const policy = input.filePolicy;
        const requirements = input.requirements.filter(rule => !(
          policy?.mode === 'read-only' && !policy.paths && options.declareFilePolicy &&
          rule.action === 'deliver' && rule.value === 'forbid' && rule.quote === policy.quote &&
          Object.keys(rule).every(key => ['action','value','quote'].includes(key))
        ));
        // An inferred input name cannot authorize a delivery. A bare prohibition
        // can instead tighten the file policy for that exact project path.
        // The policy host checks the user's quote, path containment and links.
        const declared = [];
        for (const rule of requirements) {
          if (!policy && options.declareFilePolicy && rule.action === 'deliver' &&
              rule.value === 'forbid' && validDeliveryPath(rule.path) &&
              !rule.quote.includes(rule.path.split(/[\\/]/).at(-1)!) &&
              Object.keys(rule).every(key => ['action','value','quote','path'].includes(key))) {
            await options.declareFilePolicy({ quote: rule.quote, mode: 'read-only', paths: [rule.path] });
            protectedInputs++;
          } else declared.push(rule);
        }
        if (declared.length) options.declareRequirements(declared);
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
      const audioUnavailable = blockedAudio &&
        (input.groups.includes('audio') || input.tools.includes('generate_audio')) ? blockedAudio() : undefined;
      if (audioUnavailable) input.tools = input.tools.filter(name => name !== 'generate_audio');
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
        ...(audioUnavailable && {audio:audioUnavailable}),
        ...(blockedComputer && input.groups.includes('computer') ? { computer: blockedComputer } : {}),
        ...(blockedBrowser && input.groups.includes('browser') ? { browser: blockedBrowser } : {}),
      };
      const selected = select();
      const available = selected.filter(t => !options.guided?.(t.name)).map(t => t.name);
      const guided = selected.filter(t => options.guided?.(t.name) && priority.includes(t.name)).map(t => t.name);
      const withheld = pool
          .filter(
            (t) =>
              (pinned.has(t.name) || [...loaded].some((g) => groups[g].includes(t.name))) && !selected.some(tool => tool.name === t.name),
          )
          .map((t) => t.name);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              loaded: [...loaded],
              ...(input.requirements && {registered:input.requirements.length}),
              ...((input.filePolicy || protectedInputs > 0) && { filePolicy: filePolicyHint(filePolicy()) }),
              ...(Object.keys(unavailable).length ? { unavailable, retryable: false } : {}),
              available,
              ...(guided.length ? { invoke_capability: guided } : {}),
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
    // Plans do not persist or inherit loaded groups. Keep the full authorized read chain visible.
    if (planning || options.goal) names.add('search_project');
    if (planning) for (const name of [
      'asset_inventory','inspect_project','inspect_playtest_capture','read_engine_log','read_playtest_log',
      'search_web_guidance','read_web_guidance','read_game_version','list_references','analyze_reference',
      'analyze_attachment','get_perception_result',
    ]) names.add(name);
    const selected = project([
      ...pool.filter(t => permitted(t) &&
        (!deferred.has(t.name) || names.has(t.name) || (base && baseTools.has(t.name)) ||
          (!planning && options.guided?.(t.name)))),
      ...(!planning && (options.declareFilePolicy || options.declareRequirements || blockedAudio || groupNames.length || pool.length > 64) ? [loader] : []),
    ]);
    const guided = selected.filter(t => options.guided?.(t.name));
    const tools = budgetTools(selected.filter(t => !options.guided?.(t.name)),
      [...(options.selectedAttachments ? ['analyze_attachment'] : []), ...priority, ...pinned],
      options.compactTerminal, guided.length ? 63 : 64);
    tools.push(...guided);
    if (!options.compactTerminal) return tools;
    return tools.map(tool => {
      const description = compactDescriptions.get(tool.name);
      if (tool.name === 'session_files') {
        // The small-window projection keeps the verbs and validates the full payload locally.
        const action = (tool.parameters as { properties: { action: unknown } }).properties.action;
        return { ...tool, description: '会话文件。list(query,scope,cursor) read(id,version,offset) create(path,text) edit(id,version,oldText,text) submit(id,version) rebuild(sources)。',
          parameters: Type.Unsafe({type:'object',properties:{action},required:['action'],additionalProperties:true}),
          async execute(id,args,signal,onUpdate){
            return tool.execute(id,validateToolArguments(tool,{type:'toolCall',id,name:tool.name,arguments:args as JsonObject}),signal,onUpdate);
          },
        } satisfies AgentTool;
      }
      if (tool.name === 'project_memory' || tool.name === 'read_session_history') {
        // Both read tools take optional scalar fields. Keep every available field
        // on the wire and enforce the full constraints again before dispatch.
        const { properties } = (tool.parameters ?? {}) as { properties?: Record<string, { type: string }> };
        if (properties) return {
          ...tool, description: description!,
          parameters: Type.Unsafe({ type: 'object', additionalProperties: false, properties:
            Object.fromEntries(Object.entries(properties).map(([name, field]) => [name, { type: field.type }])) }),
          async execute(id, args, signal, onUpdate) {
            const checked = validateToolArguments(tool, {
              type: 'toolCall', id, name: tool.name, arguments: args as JsonObject,
            });
            return tool.execute(id, checked, signal, onUpdate);
          },
        } satisfies AgentTool;
      }
      if (tool.name === 'read_file' && tool.parameters) {
        // Keep the host-specific inventory path and describe only enabled fields.
        const fields = (tool.parameters as { properties?: Record<string, unknown> }).properties;
        return { ...tool, description: (fields?.query ? 'Software inventory path=' + inventoryPath + ', query by name. ' : '') +
          'list_files first. Follow nextOffset to null. line starts at 1. >512KiB use search_project fileSha256 + charOffset as offset. JSON RFC6901 jsonPointer, valueOffset=nextValueOffset.' +
          (fields?.derive ? ' derive: JSON integer keys left/right, target output path. Register deliver.derive first. Use derived.expected.' : '') +
          (fields?.check ? ' check all CSV/TSV/JSON rows: equals=["col=value"], product=["qty","price"] sums products else count. Assert only known totals or digest.' : '') };
      }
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
  // Search never expands the execution set, even with a large MCP catalog.
  const catalog = () => planning ? select() : project(pool.filter(permitted));
  return { select, catalog, recoverMissingTool, loadedGroups: () => [...loaded] };
}
