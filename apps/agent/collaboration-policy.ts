import { createHash } from 'node:crypto';
import type {
  CollaborationCapability,
  CollaborationRole,
  SubAgentTask,
  SubagentExternalWait,
  SubagentHandoff,
} from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { inspectionSchema, normalizeReadPath } from './read-coverage.ts';
import { isGameAssetProductionTask } from '../../packages/shared/game-task-scope.ts';
import { collaborationPlanContext } from './collaboration-plan-context.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** A user may name the requested role instead of the plugin or "Sub-Agent".
 * Normalize only explicit Agent names; bare role words stay ordinary data. */
function collaborationRoleAliases(intent: string) {
  return intent.replace(
    /(?:美术|策划|架构|编程|审计|测试)\s*agents?\b|\b(?:art|artist|design|designer|architect|coding|programmer|reviewer|tester)\s+agents?\b/gi,
    'Sub-Agent',
  );
}
export function collaborationOptOut(intent: string) {
  return /(?:不要|不用|无需|不需要|不使用|不启用|不调用|禁止|别)(?:再|自动)?(?:使用|启用|启动|调用|安排|进行|让)?\s*(?:任何|额外的)?(?:子\s*agents?|sub.?agents?|多\s*agent|协作|分工)|单\s*agent|(?:只用|仅用|只让)主\s*agent|(?:do not|don't|no)\s+(?:use\s+)?(?:(?:a|an|the|any|additional)\s+)?(?:sub.?agents?|delegat\w*)|single.?agent/i.test(
    collaborationRoleAliases(intent),
  );
}

/** This chooses declarations, not execution or permission. A simple edit must stay simple. */
export function collaborationIntent(
  intent: string,
  options: { planning?: boolean; goal?: boolean; autoOnly?: boolean } = {},
): 'explicit' | 'complex_game' | undefined {
  if (options.planning || collaborationOptOut(intent)) return;
  if (!options.autoOnly &&
    /sub.?agents?|多\s*agent|子\s*agent|协作|分工/i.test(collaborationRoleAliases(intent)))
    return 'explicit';
  if (isGameAssetProductionTask({ objective: intent })) return;
  if (
    /只读|仅阅读|仅分析|只分析|只解释|不要写|不要实现|read.?only|explain only|analy[sz]e only/i.test(
      intent,
    )
  )
    return;
  if (!/游戏|godot|game/i.test(intent)) return;
  // A reference remake necessarily has observation, assets, gameplay and integration work.
  if (/复刻|还原|重现|remake|recreate|replicat/i.test(intent)) return 'complex_game';
  const build = /创建|实现|生成|开发|做一个|制作|构建|build|create|implement|develop/i.test(intent);
  if (
    !build ||
    /(?:修改|修复|调整|改成|fix|change)\s*(?:一个|一处|单个|按钮|文案|颜色|one |a button)/i.test(
      intent,
    )
  )
    return;
  if (/(?:完整|整款|整个)(?:的)?游戏|\b(?:full|whole|entire)\s+game\b/iu.test(intent))
    return 'complex_game';
  const concerns = [
    /素材|角色|动画|图标|贴图|sprite|assets?/i,
    /玩法|战斗|技能|关卡|boss|gameplay|combat|rogueli/i,
    /框架|架构|界面|布局|存档|数值|养成|runtime|framework|layout|save/i,
    /试玩|验证|验收|测试|playtest|validat|test/i,
  ].filter((pattern) => pattern.test(intent)).length;
  return concerns >= 2 ||
    (options.goal && /完整|可玩|从零|长期|自主|full|playable|from scratch/i.test(intent))
    ? 'complex_game'
    : undefined;
}

export function defaultGameCollaborationPlan(input: {
  objective: string;
  engine?: 'web' | 'godot';
}) {
  const godot = input.engine === 'godot';
  const roles: CollaborationRole[] = [
    {
      id: 'assets',
      name: '角色与素材',
      kind: 'implementer',
      writePaths: ['handoffs/assets/'],
      capabilities: ['project', 'image', 'video', 'audio', 'perception'],
      responsibility:
        '依据主 Agent 已核验的参考事实和接口契约制作角色、图标、特效和所需音频；不得改入口或玩法。',
      deliveryContract:
        '按独立批次在 handoffs/assets/ 交付实际生成回执。已检查PNG及已完成的视频候选用可用的write_game_asset_handoff；音频及其他未检查素材用新批次manifest.json，version为game-media-production-batch-v1、grantsAcceptance:false，materials逐项记录name、kind、jobId、status、source、assetId、sha256、remaining；身份与来源从本任务原generate/get/wait回执复制，有sourceReferenceAssetId/sourceReferenceSha256时保留，无产物时省略assetId/sha256。audio来源seed-audio-generation-task，其他为ark-generation-task。未知只查原ID，不声明完成。旧总清单只用于查询。二进制不经文本合并。主 Agent 负责导入、透明帧加工、锚点和游戏内显示、声音与同步核验。额度与主 Goal 共享，提交后查询原任务。',
    },
    {
      id: 'gameplay',
      name: '玩法与数值',
      kind: 'implementer',
      writePaths: ['gameplay/'],
      capabilities: ['project'],
      responsibility: '只实现技能构筑、战斗状态机、成长与胜负规则，按契约输出纯模块。',
      deliveryContract: godot
        ? '交付 gameplay/ 下命名 class_name 的 GDScript 模块；只通过契约信号/数据结构交互，不改 project.godot、主场景或资源导入。主 Agent 绑定战中选技、波次/BOSS、结算与永久成长并实际试玩。'
        : '交付 gameplay/ 下 ES modules，公开 createGameState/updateGame/applySkill 与契约事件/状态；逻辑不操作 DOM 或 Canvas。主 Agent 用真实输入验收战前/战中选技、波次/BOSS与结算。',
    },
    {
      id: 'framework',
      name: '表现与框架',
      kind: 'implementer',
      writePaths: ['runtime/'],
      capabilities: ['project', 'game'],
      responsibility: '依据契约实现渲染、输入、资源加载、音效与测试观测接口；不重写玩法和主入口。',
      deliveryContract: godot
        ? '交付 runtime/ 下可实例化场景/脚本，资源路径和 gameplay 信号只依赖已冻结契约；角色与大招绑定同 world root/pivot，worldLocked 特效单列。主 Agent 统一主场景、连接信号并运行 Godot 验收。'
        : '交付 runtime/ 下 ES modules，公开 createRenderer/render/bindInput，并消费约定状态与 assets manifest；不内嵌完整游戏，不改 index.html/主入口。主 Agent 统一启动、playtest JSON 与真实 Canvas 视觉验收。',
    },
  ];
  return {
    objective: input.objective,
    milestones: [
      '主 Agent 实际理解参考视频，区分可见事实与未知，保存接口/素材/验收契约',
      '按当前阶段及独立目录委派素材、玩法、框架中已就绪的职责；每 3–4 轮核对真实进展，按原ID等待已提交任务',
      '主 Agent 回读交付与源版本，逐项核验并合并，导入真实素材并接入唯一入口',
      '主工程实际试玩、视觉/音频核验、修复与复测；技术通过和视觉评分分别记录',
    ],
    roles,
  };
}

/** Ready for a host system section. This does not create a plan or submit any task. */
export function collaborationInstructions(input: {
  objective: string;
  userConstraints?: readonly string[];
  engine?: 'web' | 'godot';
  planning?: boolean;
  goal?: boolean;
}) {
  if (!collaborationIntent([input.objective, ...(input.userConstraints || [])].join('\n'), input))
    return '';
  if (isGameAssetProductionTask(input))
    return '用户明确请求素材协作，按原目标只安排必要的美术制作与独立素材核验职责。先确定要交付的角色/动作/icon及原片参考，按依赖和不重叠路径分工；角色图核验后再用于依赖它的视频。单一美术角色用独立的handoffs/assets/写入范围，方便用write_game_asset_handoff交付核对过的原始回执。plan_subagents/delegate_subagent沿用实际权限、共享预算、原请求查询和交接校验，不自动添加玩法、战场、HUD或整款游戏交付。子Agent报告不是验收；主Agent核对实际素材、原片配对画面与技术QA，未知收费任务不重提。';
  return `复杂游戏任务默认使用安全子 Agent，无需用户说插件名。先由主 Agent 读取并理解参考视频/实际项目，记录时间戳事实、未知点、用户约束、素材预算和验收锚点。冻结 docs/game-contract.json 时明确模块导出/事件、素材 manifest/pivot 和唯一入口。主 Agent 负责入口、总集成和试玩。可独立交付的纯玩法规则与渲染/界面/输入模块，分别为 gameplay 和 framework 声明 owner、具体 paths 和接口；需要共享实现的模块注明实际依赖，再确定写入归属。
使用素材、布局、玩法分阶段流程时，宿主会按当前 modules 的 owner 和路径立即派工。第一份契约在 phases、事件和状态字段中保留已确认玩法规格，modules 只登记本阶段可实现的预览与接线接口；先让美术交付核心素材，再验证同阶段布局。布局确认后再登记玩法实现文件并按最新契约安排下一批角色，正在工作的角色保持原范围。
随后 plan_subagents 冻结实际有工作交付的角色和契约，delegate_subagent 委派素材、玩法、框架中已分配模块的职责。两个运行席位，其余排队；独立目录可并行，依赖未核验不得提前使用。宿主按明确的模块归属派工，writePaths 互不重叠。可按项目现有结构调整默认目录，index.html/project.godot/主场景与全局整合归主 Agent。
默认规划参考（规划内容仍须匹配已观察事实；objectiveRef指向本请求中逐字保留的完整规范目标）：${JSON.stringify(collaborationPlanContext(defaultGameCollaborationPlan(input), input.goal ? { objective: input.objective } : undefined))}
maxTurns 是旧客户端检查点频率别名；每 3–4 轮检查真实文件/工具证据，有新进展继续，不是四轮强制收工。相同源版本上反复读同一页、改计划名或换 UUID 不算进展。连续对同一文件全量重写而没有独立新观察或验证时，宿主会请求 needs_parent 局部交接；reported/needs_parent 不代表成功，主 Agent 回读原始引用、实际文件与哈希后再安排下一批。自读刚写内容、自己的归档包装或重命名计划不替代独立观察。不能递归分派、扩权、完成主 Goal；预算耗尽、取消、权限撤销、结果未知需调和或确实无进展时才停。提交媒体后查询/等待原任务，不重复购买。
子 Agent 报告是未验证数据。主 Agent 用 read_subagent_changes 读取封存文件清单和所需 diff/before/after，核对当前主工程冲突及原日志后 verify_subagent_result，再 apply_subagent_changes；私有差异只是参考，不是当前主工程已读或质量通过；当前版本不合并二进制，媒体由主 Agent 使用实际 backend assetId 授权导入。角色和大招共用同 world root/pivot，禁止按逐帧特效包围盒重居中。最终必须在主工程实际试玩、查看 Ground Truth 并打分，未通过不能完成 Goal。正常一轮交接时保留未完子任务；用户暂停、应用关闭或主 Goal 真正结束时协调取消并回收锁。`;
}

const tools: Record<CollaborationCapability, string[]> = {
  project: ['write_file', 'edit_file', 'delete_file', 'prepare_frontend_engine', 'check_private_workspace'],
  // Binary import/prepare remains with the main project: collaboration merge is text-only.
  image: [
    'generate_image',
    'decompose_reference_image',
    'get_media_job',
    'wait_media_job',
    'inspect_game_asset_pixels',
  ],
  video: ['generate_video', 'get_media_job', 'wait_media_job'],
  audio: ['generate_audio', 'get_media_job', 'wait_media_job'],
  perception: [
    'list_references',
    'analyze_reference',
    'analyze_attachment',
    'inspect_reference_frame',
    'export_reference_frame',
    'export_reference_foreground',
    'get_perception_result',
  ],
  game: [
    'run_godot',
    'read_engine_log',
    'start_game_preview',
    'list_game_previews',
    'close_game_preview',
    'run_browser_playtest',
    'run_godot_playtest',
    'read_playtest_log',
  ],
};

/** Never includes delegation, Goal control, arbitrary execution or permission administration. */
export function subagentToolNames(role: CollaborationRole): string[] {
  const capabilities =
    role.capabilities ??
    (role.kind === 'implementer' ? ['project'] : role.kind === 'tester' ? ['game'] : []);
  const permitted = capabilities.filter(
    (c) => role.kind === 'implementer' || !['project', 'image', 'video', 'audio'].includes(c),
  );
  const names = [
    'list_files',
    'read_file',
    'search_project',
    'inspect_module_links',
    'inspect_godot_integration',
    'inspect_project',
    'asset_inventory',
    'search_web_guidance',
    'read_web_guidance',
    ...permitted.flatMap((c) => tools[c] || []),
  ];
  if (role.kind === 'tester' && permitted.includes('game') && permitted.includes('perception'))
    names.push('inspect_playtest_capture');
  return [...new Set(names)];
}

const ignoredKey =
  /^(?:createdAt|updatedAt|timestamp|at|capturedAt|expiresAt|durationMs|elapsedMs|waitSeconds|requestId|toolCallId|traceId|runId|revision|nextPollAt|retryAfterMs)$/i;
function normalize(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[depth-limit]';
  if (typeof value === 'string') {
    const text = value.slice(0, 128000);
    if (/^\s*[\[{]/.test(text)) {
      try {
        return normalize(JSON.parse(text), depth + 1);
      } catch {
        /* ordinary text */
      }
    }
    return text;
  }
  if (Array.isArray(value)) return value.slice(0, 4096).map((v) => normalize(v, depth + 1));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !ignoredKey.test(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, normalize(item, depth + 1)]),
    );
  return value;
}
const observes = new Set([
  'list_files',
  'read_file',
  'search_project',
  'inspect_module_links',
  'inspect_project',
  'asset_inventory',
  'read_skill_resource',
  'read_tool_result',
  'read_subagent_task_context',
  ...tools.perception,
  ...tools.image,
  ...tools.video,
  ...tools.game,
  'inspect_playtest_capture',
]);
const argumentKeys = new Set([
  'path',
  'offset',
  'line',
  'limit',
  'referenceId',
  'assetId',
  'jobId',
  'playtestId',
  'captureId',
  'sourcePath',
  'outputDir',
  'kind',
]);
const administrativeFile = /(?:^|\/)(?:PLAN\.md|agent-plan\.json|collaboration-plan\.json)$/i;
const fullWriteLimit = 8;
function toolValue(result: unknown): any {
  const content = (result as { content?: { type: string; text?: string }[] } | null)?.content;
  try {
    return Array.isArray(content)
      ? JSON.parse(
          content
            .filter((p) => p.type === 'text')
            .map((p) => p.text || '')
            .join('\n'),
        )
      : result;
  } catch {
    return;
  }
}

function pixelInspectionSignature(result: unknown) {
  const value = toolValue(result);
  const sha256 = value?.source?.sha256;
  const qa = value?.qa;
  if (
    value?.inspected !== true ||
    value.source?.byteVerification !== 'sha256-and-size' ||
    typeof sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    qa?.version !== 'per-tile-alpha-qa-v1' ||
    qa.scope !== 'raw-png-alpha-visibility-only' ||
    !['tiles', 'animation'].includes(qa.usage) ||
    qa.visibilityPassed !== true ||
    !qa.layout ||
    typeof qa.layout !== 'object' ||
    Array.isArray(qa.layout) ||
    !Array.isArray(qa.allowedEmptyTiles)
  )
    return;
  // The byte hash and layout identify the pixels inspected. Labels, timestamps
  // and prose about allowed empty cells do not change that observation.
  return digest({
    name: 'inspect_game_asset_pixels',
    sha256,
    layout: normalize(qa.layout),
    usage: qa.usage,
    allowedEmpty: qa.allowedEmptyTiles.map((tile: { index: number } | null) => tile?.index),
  });
}

/** Validate a real successful project-tool response, not a model progress string. */
export function completedSubagentWrite(
  name: string,
  args: unknown,
  result: unknown,
  isError = false,
) {
  if (name !== 'write_file' || isError || !args || typeof args !== 'object') return;
  const input = args as { path?: unknown; content?: unknown };
  if (typeof input.path !== 'string' || typeof input.content !== 'string') return;
  const raw = result as {
    details?: { failed?: boolean };
    isError?: boolean;
    content?: { type: string; text?: string }[];
  } | null;
  if (raw?.details?.failed || raw?.isError) return;
  try {
    const path = normalizeReadPath(input.path);
    const value = toolValue(result);
    if (
      !value ||
      typeof value.path !== 'string' ||
      normalizeReadPath(value.path) !== path ||
      value.bytes !== Buffer.byteLength(input.content)
    )
      return;
    return {
      path,
      bytes: value.bytes as number,
      sha256: createHash('sha256').update(input.content).digest('hex'),
    };
  } catch {
    return;
  }
}

export interface SubagentCheckpointDecision {
  checkpoint: boolean;
  shouldStop: boolean;
  reason?: 'no_progress' | 'unobserved_rewrite';
  sourceSha256?: string;
  unchangedCheckpoints?: number;
  coverageCount?: number;
  waitingExternal?: SubagentExternalWait;
  handoff?: Omit<SubagentHandoff, 'archiveRefs' | 'archiveIntegrity'> & {
    writeSha256s: string[];
    archiveRefs?: string[];
    archiveIntegrity?: SubagentHandoff['archiveIntegrity'];
  };
}

/** Host-only raw tool results; model reports and opaque progress IDs are never accepted. */
export interface SubagentProgressSnapshot {
  version: 1;
  recentResults: string[];
  readCoverage: [string, { sha256: string; totalChars: number; ranges: [number, number][] }][];
  progressRevision: number;
  lastCoverage: number;
  lastSource: string;
  unchanged: number;
  lastTurn: number;
  stopped: boolean;
  waitingExternal?: SubagentExternalWait;
  rewrite?: { path: string; count: number; hashes: string[] };
  selfWritten: string[];
  knownFiles: [string, string][];
  independentTests: string[];
}
export class SubagentProgressTracker {
  private recentResults = new Set<string>();
  private readCoverage = new Map<
    string,
    { sha256: string; totalChars: number; ranges: [number, number][] }
  >();
  private progressRevision = 0;
  private lastCoverage = 0;
  private lastSource: string;
  private unchanged = 0;
  private lastTurn = 0;
  private stopped = false;
  private waitingExternal?: SubagentExternalWait;
  private rewrite?: { path: string; count: number; hashes: string[] };
  private selfWritten = new Set<string>();
  private knownFiles = new Map<string, string>();
  private independentTests = new Set<string>();
  constructor(
    private task: Pick<SubAgentTask, 'maxTurns' | 'checkpointEveryTurns' | 'stopConditions'> &
      Partial<Pick<SubAgentTask, 'id' | 'contextPackage'>>,
    initial: EngineSnapshot,
    restored?: SubagentProgressSnapshot,
  ) {
    this.lastSource = this.source(initial);
    for (const file of initial.files) this.knownFiles.set(file.path, file.sha256);
    if (restored) {
      if (restored.version !== 1) throw Error('子 Agent 进展检查点版本不受支持');
      this.recentResults = new Set(restored.recentResults);
      this.readCoverage = new Map(restored.readCoverage);
      this.progressRevision = restored.progressRevision;
      this.lastCoverage = restored.lastCoverage;
      this.lastSource = restored.lastSource;
      this.unchanged = restored.unchanged;
      this.lastTurn = restored.lastTurn;
      this.stopped = restored.stopped;
      this.waitingExternal = restored.waitingExternal;
      this.rewrite = restored.rewrite ? structuredClone(restored.rewrite) : undefined;
      this.selfWritten = new Set(restored.selfWritten);
      this.knownFiles = new Map(restored.knownFiles);
      this.independentTests = new Set(restored.independentTests);
    }
  }
  /** Stored only in the host-sealed private memory, never accepted from a model. */
  snapshot(): SubagentProgressSnapshot {
    return structuredClone({
      version: 1 as const,
      recentResults: [...this.recentResults],
      readCoverage: [...this.readCoverage],
      progressRevision: this.progressRevision,
      lastCoverage: this.lastCoverage,
      lastSource: this.lastSource,
      unchanged: this.unchanged,
      lastTurn: this.lastTurn,
      stopped: this.stopped,
      ...(this.waitingExternal ? { waitingExternal: this.waitingExternal } : {}),
      ...(this.rewrite ? { rewrite: this.rewrite } : {}),
      selfWritten: [...this.selfWritten],
      knownFiles: [...this.knownFiles],
      independentTests: [...this.independentTests],
    });
  }
  private source(snapshot: EngineSnapshot) {
    // Administrative plan edits alone do not establish implementation progress.
    return digest(
      snapshot.files.filter(
        (f) => !/(?:^|\/)(?:PLAN\.md|agent-plan\.json|collaboration-plan\.json)$/i.test(f.path),
      ),
    );
  }
  recordToolResult(name: string, args: unknown, result: unknown, isError = false) {
    this.waitingExternal = undefined;
    if (['run_browser_playtest', 'run_godot_playtest', 'run_godot'].includes(name)) {
      const value = toolValue(result);
      const source = value?.sourceSha256 || value?.snapshot?.sha256;
      if (
        value &&
        typeof source === 'string' &&
        /^[a-f0-9]{64}$/.test(source) &&
        ['passed', 'failed', 'completed'].includes(value.status) &&
        (Array.isArray(value.assertions) || (Array.isArray(value.phases) && value.phases.length))
      ) {
        const signature = digest({
          name,
          source,
          status: value.status,
          assertions: normalize(value.assertions),
          phases: normalize(value.phases),
          error: value.error,
        });
        if (!this.independentTests.has(signature)) {
          this.independentTests.add(signature);
          if (this.independentTests.size > 256)
            this.independentTests.delete(this.independentTests.values().next().value!);
          this.rewrite = undefined;
          this.progressRevision++;
        }
      }
    }
    if (isError) return;
    const raw = result as {
      details?: { failed?: boolean; inspection?: unknown };
      isError?: boolean;
    } | null;
    if (raw?.details?.failed || raw?.isError) return;
    const write = completedSubagentWrite(name, args, result, isError);
    if (write) {
      this.selfWritten.add(write.path);
      const changed = this.knownFiles.get(write.path) !== write.sha256;
      this.knownFiles.set(write.path, write.sha256);
      if (administrativeFile.test(write.path)) return;
      if (this.rewrite?.path === write.path) {
        this.rewrite.count++;
        this.rewrite.hashes = [...this.rewrite.hashes, write.sha256].slice(-fullWriteLimit);
      } else if (changed) this.rewrite = { path: write.path, count: 1, hashes: [write.sha256] };
      return;
    }
    if (name === 'edit_file' && args && typeof args === 'object') {
      const input = args as { path?: unknown; oldText?: unknown; newText?: unknown };
      if (typeof input.path === 'string') {
        const path = normalizeReadPath(input.path);
        this.selfWritten.add(path);
        if (
          !administrativeFile.test(path) &&
          path !== this.rewrite?.path &&
          typeof input.oldText === 'string' &&
          typeof input.newText === 'string' &&
          input.oldText !== input.newText
        )
          this.rewrite = undefined;
      }
    }
    if (!observes.has(name)) return;
    if (name === 'analyze_attachment' || name === 'analyze_reference') {
      const status = toolValue(result)?.status;
      // An enqueue receipt can be polled, but it contains no new perception evidence.
      if (['queued', 'running', 'preparing'].includes(status)) return;
    }
    if (['get_media_job', 'wait_media_job', 'get_perception_result'].includes(name)) {
      const content = (result as { content?: { type: string; text?: string }[] } | null)?.content;
      if (Array.isArray(content)) {
        try {
          const value = JSON.parse(
            content
              .filter((p) => p.type === 'text')
              .map((p) => p.text || '')
              .join('\n'),
          );
          const jobId = value.jobId || value.id;
          if (
            typeof jobId === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              jobId,
            ) &&
            ['created', 'submitting', 'queued', 'running', 'ingesting', 'preparing'].includes(
              value.status,
            )
          )
            this.waitingExternal = {
              toolName: name as SubagentExternalWait['toolName'],
              jobId,
              status: value.status,
            };
        } catch {
          /* A text report or invalid JSON is not proof of an active backend job. */
        }
      }
    }
    if (
      args &&
      typeof args === 'object' &&
      'path' in args &&
      /(?:^|\/)(?:PLAN\.md|agent-plan\.json|collaboration-plan\.json)$/i.test(String(args.path))
    )
      return;
    if (name === 'read_subagent_task_context') {
      const page = toolValue(result), host = raw?.details?.inspection as any;
      const input = args as any;
      if (!this.task.id || !this.task.contextPackage || !page ||
          page.protocol !== 'lightmao-subagent-task-context-v1' ||
          host?.origin !== 'subagent-task-context' || host.taskId !== this.task.id ||
          host.projectId !== this.task.id || host.sessionId !== this.task.id ||
          page.taskId !== this.task.id || page.packageRef !== this.task.contextPackage?.ref ||
          host.packageRef !== page.packageRef || host.field !== page.field ||
          typeof page.field !== 'string' || input?.field && input.field !== page.field ||
          input?.packageRef && input.packageRef !== page.packageRef ||
          page.offset !== (input?.offset ?? 0) || host.offset !== page.offset ||
          !Number.isSafeInteger(page.totalChars) || page.totalChars < 0 ||
          typeof page.text !== 'string' || page.text.length > 3600 ||
          page.nextOffset !== page.offset + page.text.length || host.end !== page.nextOffset ||
          page.nextOffset > page.totalChars || host.totalChars !== page.totalChars ||
          page.sha256 !== host.fileSha256 || !/^[a-f0-9]{64}$/u.test(page.sha256) ||
          page.dataOnly !== true || page.grantsAcceptance !== false || page.grantsPermissions !== false)
        return;
      // Finite, immutable specification reading is investigation only. A fresh
      // task/call ID or overlapping reread cannot manufacture another page.
      // It never clears rewrite debt or grants source/playable acceptance.
      const key = `task-context:${page.packageRef}:${page.field}`;
      const previous = this.readCoverage.get(key);
      if (previous && (previous.sha256 !== page.sha256 || previous.totalChars !== page.totalChars)) return;
      const old = previous?.ranges || [], before = old.reduce((n, [a, b]) => n + b - a, 0);
      const ranges: [number, number][] = [];
      for (const [start, end] of [...old, [page.offset, page.nextOffset] as [number, number]]
        .sort((a, b) => a[0] - b[0])) {
        if (start === end) continue;
        const last = ranges.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else ranges.push([start, end]);
      }
      this.readCoverage.set(key, { sha256: page.sha256, totalChars: page.totalChars, ranges });
      if (ranges.reduce((n, [a, b]) => n + b - a, 0) > before) this.progressRevision++;
      return;
    }
    if (name === 'read_file' || name === 'search_project' || name === 'read_tool_result') {
      // Like mergeReadCoverage: use exact host UTF-16 ranges, not requested paging
      // arguments or text summaries. No global page-count cap stops fresh reading.
      const parsed = inspectionSchema.safeParse(raw?.details?.inspection);
      if (!parsed.success) return;
      const inspection = parsed.data;
      let path: string;
      try {
        path = normalizeReadPath(inspection.path);
      } catch {
        return;
      }
      if (/(?:^|\/)(?:PLAN\.md|agent-plan\.json|collaboration-plan\.json)$/i.test(path)) return;
      const key = `${inspection.origin ?? 'project-file'}:${path}`;
      const previous = this.readCoverage.get(key);
      if (
        previous?.sha256 === inspection.fileSha256 &&
        previous.totalChars !== inspection.totalChars
      )
        return;
      const old = previous?.sha256 === inspection.fileSha256 ? previous.ranges : [];
      const before = old.reduce((sum, [start, end]) => sum + end - start, 0);
      const ranges: [number, number][] = [];
      for (const [start, end] of [
        ...old,
        [inspection.offset, inspection.end] as [number, number],
      ].sort((a, b) => a[0] - b[0])) {
        if (start === end) continue;
        const last = ranges.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else ranges.push([start, end]);
      }
      this.readCoverage.set(key, {
        sha256: inspection.fileSha256,
        totalChars: inspection.totalChars,
        ranges,
      });
      if (ranges.reduce((sum, [start, end]) => sum + end - start, 0) > before) {
        this.progressRevision++;
        // Reading the file just authored (or an archive wrapper of that write)
        // cannot stand in for an independent observation or a validation run.
        if (
          name === 'read_file' &&
          (!inspection.origin || inspection.origin === 'project-file') &&
          !this.selfWritten.has(path)
        )
          this.rewrite = undefined;
      }
      return;
    }
    // Tool metadata is host-written. A model changing objective/prompt/UUID arguments is irrelevant.
    const selected =
      args && typeof args === 'object'
        ? Object.fromEntries(Object.entries(args).filter(([key]) => argumentKeys.has(key)))
        : {};
    const signature =
      name === 'inspect_game_asset_pixels'
        ? pixelInspectionSignature(result)
        : digest({ name, args: selected, result: normalize(result) });
    if (signature && !this.recentResults.has(signature)) {
      this.progressRevision++;
      this.recentResults.add(signature);
      if (
        ![
          'list_files',
          'inspect_project',
          'asset_inventory',
          'start_game_preview',
          'run_browser_playtest',
          'run_godot_playtest',
          'run_godot',
        ].includes(name)
      )
        this.rewrite = undefined;
      if (this.recentResults.size > 256)
        this.recentResults.delete(this.recentResults.values().next().value!);
    }
  }
  due(turns: number) {
    const interval = this.task.checkpointEveryTurns ?? this.task.maxTurns ?? 4;
    return (
      this.stopped ||
      (this.rewrite?.count ?? 0) >= fullWriteLimit ||
      turns >= this.lastTurn + interval
    );
  }
  checkpoint(turns: number, snapshot: EngineSnapshot): SubagentCheckpointDecision {
    const progressSource = this.source(snapshot);
    if (!this.due(turns)) return { checkpoint: false, shouldStop: false };
    let handoff: SubagentCheckpointDecision['handoff'];
    if (this.rewrite && this.rewrite.count >= fullWriteLimit) {
      const file = snapshot.files.find((f) => f.path === this.rewrite!.path);
      if (file && file.sha256 === this.rewrite.hashes.at(-1)) {
        handoff = {
          status: 'needs_parent',
          reason: 'unobserved_rewrite',
          path: this.rewrite.path,
          consecutiveWrites: this.rewrite.count,
          sourceSha256: snapshot.sha256,
          fileSha256: file.sha256,
          writeSha256s: [...this.rewrite.hashes],
        };
      } else this.rewrite = undefined; // A different real source requires a new observation, not an old accusation.
    }
    const progressed =
      progressSource !== this.lastSource || this.progressRevision > this.lastCoverage;
    this.unchanged = this.waitingExternal ? this.unchanged : progressed ? 0 : this.unchanged + 1;
    this.lastSource = progressSource;
    this.lastCoverage = this.progressRevision;
    this.lastTurn = turns;
    this.stopped ||=
      !!handoff ||
      (!this.waitingExternal &&
        this.unchanged >= (this.task.stopConditions?.maxNoProgressCheckpoints ?? 3));
    return {
      checkpoint: true,
      shouldStop: this.stopped,
      ...(this.stopped
        ? { reason: handoff ? ('unobserved_rewrite' as const) : ('no_progress' as const) }
        : {}),
      sourceSha256: snapshot.sha256,
      unchangedCheckpoints: this.unchanged,
      coverageCount: this.progressRevision,
      ...(this.waitingExternal ? { waitingExternal: this.waitingExternal } : {}),
      ...(handoff ? { handoff } : {}),
    };
  }
}
