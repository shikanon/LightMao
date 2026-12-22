import type { CollaborationRole } from '../shared/collaboration.ts';
import { isGameAssetProductionTask } from '../shared/game-task-scope.ts';
import { gameEngineContext } from '../shared/game-engines.ts';

/**
 * Official game skill defaults. Host code projects objectives and enforces
 * permissions, handoff checks and evidence. These functions only supply data.
 */
/** A user may name the requested role instead of the plugin or "Sub-Agent".
 * Normalize only explicit Agent names; bare role words stay ordinary data. */
export function collaborationRoleAliases(intent: string) {
  return intent.replace(
    /(?:美术|策划|架构|编程|审计|测试)\s*agents?\b|\b(?:art|artist|design|designer|architect|coding|programmer|reviewer|tester)\s+agents?\b/gi,
    'Sub-Agent',
  );
}
export function gameCollaborationIntent(intent: string, options: { goal?: boolean }) {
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

// Choosing a team also permits ordinary work. Explicit delegation alone
// carries no information about which specialist roles are appropriate.
export function usesGameRolePresets(input: { objective: string; userConstraints?: readonly string[] }) {
  return isGameAssetProductionTask(input) ||
    /游戏|玩法|试玩|关卡|战斗|\b(?:games?|gameplay|godot|playtest)\b/iu.test(
      [input.objective, ...(input.userConstraints || [])].join('\n'),
    );
}

export function gameCollaborationGuidance(
  input: { objective: string; userConstraints?: readonly string[] },
  projectedPlan: object,
) {
  if (isGameAssetProductionTask(input))
    return '用户明确请求素材协作，按原目标只安排必要的美术制作与独立素材核验职责。先确定要交付的角色/动作/icon及原片参考，按依赖和不重叠路径分工；角色图核验后再用于依赖它的视频。单一美术角色用独立的handoffs/assets/写入范围，方便用write_game_asset_handoff交付核对过的原始回执。plan_subagents/delegate_subagent沿用实际权限、共享预算、原请求查询和交接校验，不自动添加玩法、战场、HUD或整款游戏交付。子Agent报告不是验收；主Agent核对实际素材、原片配对画面与技术QA，未知收费任务不重提。';
  return `复杂游戏任务默认使用安全子 Agent，无需用户说插件名。先由主 Agent 读取并理解参考视频/实际项目，记录时间戳事实、未知点、用户约束、素材预算和验收锚点。冻结 docs/game-contract.json 时明确模块导出/事件、素材 manifest/pivot 和唯一入口。主 Agent 负责入口、总集成和试玩。可独立交付的纯玩法规则与渲染/界面/输入模块，分别为 gameplay 和 framework 声明 owner、具体 paths 和接口；需要共享实现的模块注明实际依赖，再确定写入归属。
使用素材、布局、玩法分阶段流程时，宿主会按当前 modules 的 owner 和路径立即派工。第一份契约在 phases、事件和状态字段中保留已确认玩法规格，modules 只登记本阶段可实现的预览与接线接口；先让美术交付核心素材，再验证同阶段布局。布局确认后再登记玩法实现文件并按最新契约安排下一批角色，正在工作的角色保持原范围。
随后 plan_subagents 冻结实际有工作交付的角色和契约，delegate_subagent 委派素材、玩法、框架中已分配模块的职责。两个运行席位，其余排队；独立目录可并行，依赖未核验不得提前使用。宿主按明确的模块归属派工，writePaths 互不重叠。可按项目现有结构调整默认目录，index.html/project.godot/主场景与全局整合归主 Agent。
默认规划参考（规划内容仍须匹配已观察事实；objectiveRef指向本请求中逐字保留的完整规范目标）：${JSON.stringify(projectedPlan)}
maxTurns 只设置检查点频率。已提交的媒体按原任务查询，主 Agent 使用实际 backend assetId 授权导入。角色和大招共用同 world root/pivot，禁止按逐帧特效包围盒重居中。最终须在主工程实际试玩、查看 Ground Truth 并打分，未通过不能完成 Goal。`;
}

export function gameChildGuidance(input: {
  engine: string;
  inspectAssetPixels: boolean;
  imageHandoff: boolean;
  videoHandoff: boolean;
  incrementalProduction: boolean;
  sourceSubmissionEnabled: boolean;
  activatedRoleSkill?: object;
}) {
  const {
    engine,
    inspectAssetPixels,
    imageHandoff,
    videoHandoff,
    incrementalProduction,
    sourceSubmissionEnabled,
    activatedRoleSkill,
  } = input;
  return (
    (inspectAssetPixels
      ? '\n复刻素材生成须带真实参考图，生成后用analyze_attachment的referenceAssetId与原图双图比较。用inspect_game_asset_pixels按生成jobId、图层layerZIndex和实际names/count逐格检查，由宿主解析素材ID。整体有Alpha不代表每格可见，不能只对照派生缩略图尺寸。素材按完整 backend jobId/assetId/SHA 与来源交付给主Agent，由主Agent导入/prepare并核验。'
      : '') +
    (imageHandoff
      ? '\n取得首项PNG的像素检查与配对视觉回执后，立即用write_game_asset_handoff开新批次，entries只传该项{reviewJobId}。宿主按实际素材和原片回读像素检查及生成任务。动作图集检查用usage:animation和按实际相位排列的有序names，由主Agent对同字节PNG确认帧序后加工并试玩核验。'
      : '') +
    (incrementalProduction
      ? '\n初始素材任务按完整冻结职责分批推进：第一项检查通过的PNG立即交接，但单批不结束任务。继续其他授权增量；需交回Main时调用submit_game_asset_production，把实际候选/程序化模块和未完成槽位、动作、音频及原媒体ID一并封存。未填写槽位保持unknown；不因可选文件或空remaining缩减原目标，不为补齐声明强行生成。'
      : '') +
    (videoHandoff
      ? '\n任务缺少连续动作时，先密集观察原片的一个具体动作段并确定实际可用的首帧/尾帧。分层静图可做锚图，动作候选按所需相位走精灵图或generate_video。视频完成后把原videoJobId交给write_game_asset_handoff创建独立批次，主Agent导入、抽帧并核对动作和中心轴。'
      : '') +
    (sourceSubmissionEnabled
      ? '\n本角色已有可审阅源码时，调用submit_subagent_source({summary,remaining})交回主Agent。宿主检查实际分派文件与当前静态链接并封存原契约和源版本。相邻模块/素材缺失、未实现或需主Agent接线的事项逐项填remaining；完整源码可用[]。不要代写主入口或为了自测另造整款游戏。提交失败继续处理对应缺项；成功提交只交付本角色源码，API语义、主工程集成和完整游戏验收仍由主Agent负责。'
      : '') +
    '\n' +
    gameEngineContext(engine) +
    (activatedRoleSkill
      ? '\n<activated_game_skill permissions="unchanged">' +
        JSON.stringify(activatedRoleSkill).replaceAll('<', '\\u003c') +
        '</activated_game_skill>'
      : '')
  );
}
