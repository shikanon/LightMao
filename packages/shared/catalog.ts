import { videoMaterialPlugin } from './content-creation.ts';
import { contentCreationSkills } from './content-creation-skills.ts';
import { shellToolNames } from './shell-tools.ts';
import { browserPlugin } from './builtin-browser.ts';
import { computerPlugin, computerSkill } from './computer-use.ts';
import type { Plugin, Skill } from './types.ts';
import { gameDevelopmentSkills } from './game-development-skills.ts';
import { frontendDevelopmentSkills } from './frontend-development-skills.ts';
import { gameAssetSlotToolNames } from './game-asset-slots.ts';
import { gameReferenceImageProductionGuide } from './reference-image-production-guidance.ts';
export const catalog: Plugin[] = [
  browserPlugin,
  computerPlugin,
  videoMaterialPlugin,
  {
    id: 'native-shell', name: '系统命令', category: '开发工具',
    description: '默认在项目目录启动 Bash 或 PowerShell，支持后台运行、读取输出、输入和停止。全部权限模式可读写系统用户有权访问的项目外目录、联网并在本机启动临时服务。',
    version: '1.0.0', publisher: 'LightMao', icon: 'FolderCode', color: 'blue',
    capabilities: ['运行本机命令和脚本', '管理当前会话的进程'],
    tools: shellToolNames, installed: true, enabled: true,
  },
  {
    id: 'independent-consultation', name: '独立会审', category: '开发工具',
    description: '让规划、排障和评审角色分别审阅任务摘要，每批至多请求两次审阅模型，会消耗额度。',
    version: '1.0.0', publisher:'LightMao', icon:'Users', color:'violet',
    capabilities:['并行只读咨询', '交叉检查方案与验收缺口'],
    tools:['consult_specialists'], installed:false, enabled:false,
  },
  {
    id: 'frontend-engine', name: '纯前端游戏引擎',
    description: '本地Three.js 3D运行库与官方Web开发指南；共用浏览器预览、真实输入及导出。',
    category: '游戏引擎', version: '1.0.0', publisher: 'LightMao',
    icon: 'Gamepad2', color: 'blue',
    capabilities: ['按项目写权限导入固定本地3D运行库', '离线搜索和分页读取官方Web指南'],
    tools: ['prepare_frontend_engine', 'search_web_guidance', 'read_web_guidance'],
    installed: true, enabled: true,
  },
  {
    id: 'perception',
    name: '视觉与音频理解',
    description:
      '理解当前项目选择的参考录屏、截图和真实音频；用实际运行画面比较作品，保存来源、覆盖范围与评分依据。',
    category: '运行与验证',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Eye',
    color: 'blue',
    capabilities: [
      '读取项目选择的参考媒体',
      '通过后端调用付费视觉和音频模型',
      '基于真实画面评审作品',
      '让视觉Agent直接查看已选原片的保存静帧',
      '将已选原视频帧导入有写权限的项目',
    ],
    tools: [
      'list_references',
      'analyze_reference',
      'analyze_attachment',
      'capture_visual_output',
      'inspect_visual_frame',
      'review_visual_output',
      'create_visual_experiment',
      'compare_visual_candidates',
      'promote_visual_candidate',
      'request_visual_preference',
      'read_visual_reviews',
      'get_perception_result',
      'evaluate_game_visuals',
      'inspect_playtest_capture',
      'inspect_reference_frame',
      'export_reference_frame',
      'export_reference_foreground',
      'import_reference_frame',
    ],
    installed: false,
    enabled: false,
  },
  {
    id: 'collaboration',
    name: 'Sub-Agent 协作',
    description:
      '将复杂任务分配给独立的子 Agent，在私有项目副本中工作并记录检查点。主 Agent 核验后合并，可回滚系统记录的变更。',
    category: '开发工具',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Users',
    color: 'violet',
    capabilities: [
      '在当前账号模型额度内并行运行最多2个子Agent',
      '角色限制与独立上下文',
      '按版本合并工程',
      '只读抓取项目已注册监控',
      '回滚本系统记录的配置',
    ],
    tools: [
      'plan_subagents',
      'delegate_subagent',
      'get_subagent_result',
      'verify_subagent_result',
      'apply_subagent_changes',
      'check_private_workspace',
      'cancel_subagent',
      'advance_subagent_window',
      'read_subagent_log',
      'read_subagent_changes',
      'record_subagent_disposition',
      'read_subagent_memory',
      'resume_subagent',
      'list_monitor_sources',
      'capture_ground_truth',
      'rollback_shared_changes',
    ],
    installed: true,
    enabled: true,
  },
  {
    id: 'playtest',
    name: '作品预览与自动试玩',
    description:
      '在浏览器预览或已授权Godot副本中运行游戏，用方舟System One选择实际控件或声明按键，保存轨迹和状态断言。',
    category: '运行与验证',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Gamepad2',
    color: 'green',
    capabilities: [
      '运行隔离的本地HTML游戏',
      '使用方舟System One进行付费决策',
      '向自有试玩窗口发送观察到的输入',
      '保存试玩证据',
      '管理本会话闲置预览并保留历史证据',
      '将候选素材应用到游戏并可撤回',
    ],
    tools: [
      'start_game_preview',
      'list_game_previews',
      'close_game_preview',
      'run_browser_playtest',
      'run_godot_playtest',
      'read_playtest_log',
      ...gameAssetSlotToolNames,
    ],
    installed: false,
    enabled: false,
  },
  {
    id: 'image-generation',
    name: '角色与场景图片',
    description:
      '通过后端方舟 Seedream 生成角色、序列帧与图标，保留任务和来源；可将工程中的图片整理为带透明通道、锚点与检查报告的游戏素材。',
    category: '素材生成',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Image',
    color: 'violet',
    capabilities: [
      '调用付费图片模型',
      '读取选定参考图',
      '保存生成图片至资料空间',
      '按项目写授权整理透明序列帧与图标',
    ],
    tools: [
      'generate_image',
      'decompose_reference_image',
      'inspect_game_asset_pixels',
      'get_media_job',
      'wait_media_job',
      'import_generated_asset',
      'prepare_game_asset',
    ],
    installed: false,
    enabled: false,
  },
  {
    id: 'audio-generation',
    name: '音乐与音效',
    description:
      '通过豆包 Seed-Audio 生成音乐、旋律与音效，保存原任务和可导入的 WAV。',
    category: '素材生成',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Music',
    color: 'violet',
    capabilities: ['调用付费音频生成模型', '使用明确选择的参考WAV', '将已核验WAV保存到资料空间'],
    tools: ['generate_audio', 'get_media_job', 'wait_media_job', 'import_generated_asset'],
    installed: false,
    enabled: false,
  },
  {
    id: 'video-generation',
    name: '大招与过场视频',
    description:
      '使用 Seedance 2.5 创建并查询同一视频任务；按项目写授权将演出视频整理为带透明帧、角色锚点和检查报告的游戏动画。',
    category: '素材生成',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Film',
    color: 'blue',
    capabilities: [
      '调用付费视频模型',
      '读取选定首帧图片',
      '查询和保存同一生成任务',
      '按项目写授权整理透明大招动画',
    ],
    tools: [
      'generate_video',
      'get_media_job',
      'wait_media_job',
      'import_generated_asset',
      'prepare_game_asset',
    ],
    installed: false,
    enabled: false,
  },
  {
    id: 'godot',
    name: 'Godot 引擎验证',
    description:
      '在独立工程副本中导入资源、运行场景与测试脚本，保留真实引擎日志和产物。需要另行授权本机引擎。',
    category: '游戏引擎',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Gamepad2',
    color: 'blue',
    capabilities: [
      '执行授权工程副本中的代码',
      '读取引擎日志和产物',
      '不改写原工程，禁用网络，子进程继承相同权限',
    ],
    tools: ['run_godot', 'read_engine_log'],
    installed: false,
    enabled: false,
  },
  {
    id: 'workspace',
    name: '项目文件',
    description: '默认从项目目录读取和搜索文件。全部权限下也可访问当前系统用户能读取的其他目录。',
    category: '开发工具',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'FolderCode',
    color: 'violet',
    capabilities: ['读取项目文件', '列出项目目录', '只读搜索当前文本内容', '核对当前模块公开接口'],
    tools: ['list_files', 'read_file', 'search_project', 'inspect_module_links', 'inspect_godot_integration', 'read_game_version'],
    installed: true,
    enabled: true,
  },
  {
    id: 'writer',
    name: '文件创作',
    description: '默认在项目目录创建和编辑文件。全部权限下也可按要求写入其他有权限的目录。',
    category: '开发工具',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'FilePenLine',
    color: 'blue',
    capabilities: ['写入项目文件', '精确编辑项目文件', '删除单个项目文件'],
    tools: ['write_file', 'edit_file', 'delete_file'],
    installed: false,
    enabled: false,
  },
  {
    id: 'inspector',
    name: '游戏项目检查',
    description: '读取项目清单与目录，识别引擎配置，帮助开始一次有依据的代码审查。',
    category: '质量检查',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'ScanLine',
    color: 'green',
    capabilities: ['读取项目清单'],
    tools: ['inspect_project'],
    installed: true,
    enabled: true,
  },
  {
    id: 'assets',
    name: '素材清单',
    description: '统计项目中的图片、音频与模型文件，为素材命名和资源整理建立清单。',
    category: '素材工具',
    version: '1.0.0',
    publisher: 'LightMao',
    icon: 'Shapes',
    color: 'orange',
    capabilities: ['读取项目文件名'],
    tools: ['asset_inventory'],
    installed: false,
    enabled: false,
  },
];
const gameAssetPreparation = `## 生成任务与工程交付
用户用日常语言描述即可，不要求用户说插件名或工具名。先读当前项目与用户选定参考，将数量、动作/图标清单、画风与目标引擎转为参数；未说明的低风险细节采用本技能默认值并记录。按当前会话授权直接执行；工具声明未加载时按需 load_capabilities 的 image/video/project 能力，真正缺权限才调用 request_capability，不能通过脚本绕过项目写授权。
generate_image 支持 background:"transparent"|"opaque"，size可为"1K"/"2K"或明确像素宽高；网格优先明确宽高，如4列2行方格用"2048x1024"，2列2行用"1024x1024"，防模型自选比例。默认size:"2K"。透明支路只使用真实带alpha的PNG图生图；没有参考时后端提供透明模板，有referenceAssetId时先核对参考实际alpha。普通RGB/RGBA全不透明参考不冒充透明参考，不把本地路径当assetId；这类参考可用于纯色绿幕支路。仅使用用户选定或本会话合法生成的参考，不私自上传私人工程素材。
generate_image / generate_video 只提交一次。取得稳定 jobId 后，用 get_media_job / wait_media_job 查询同一任务，核对真实状态、产物引用与字节；提交、排队、unknown 都不是完成，unknown先查原任务，不重新提交收费生成。completed 且产物实际可读后，用 import_generated_asset 导入当前工程，校验返回的实际相对路径/来源/哈希，再将该路径作为 sourcePath；不猜造路径，不覆盖不同内容。
prepare_game_asset 使用sourcePath、outputDir、kind、fps、background、keyColor、feather、pivot。静图网格另传columns、rows、count；ultimate_video不传这三项，按真实时长与fps取全帧，最多128帧，不能静默截断。kind只取sprite_sheet / icon_sheet / ultimate_video；fps为1–30，默认12；background取auto / alpha / chroma，keyColor默认"#00ff00"，feather为0–2默认0.5。keyMetric可取rgb或chroma；视频默认chroma，忽略绿幕亮度漂移并保留白/灰/近黑前景，静图默认rgb。以当前schema为准，outputDir使用新版本目录。frameAnchors须为0–1归一化的同一角色root实测位置，每帧一个；不按特效包围盒推测。names为唯一ASCII资源slug，中文名另存对照。检查每格真实Alpha，若RGB有图却Alpha全透明、越格、白色分隔边或特效截边，不能把技术失败素材当完成；回看原图后调整明确尺寸/构图或新版本重做，不对unknown任务重复提交。
重做失败素材用新outputDir，可用replaces指向同类型旧失败目录；只有新包QA通过才解除对应旧缺陷，不能用另一份好素材清掉失败。
## 透明、锚点和实际验收
“看起来没背景”、文件名.png、RGBA通道存在或提示词中写了透明，都不能证明透明。检查实际解码像素的 alpha 分布、非空内容、完整性和边缘：全不透明的候选不能冒充透明；全透明空图也不能通过。读 prepare_game_asset 返回的真实QA报告与technicalPassed，核对 manifest.json、PNG frames、PNG atlas、preview.html 都实际存在且可读取。透明模式失败须修正来源/生成/抠像后重新检查，不能把背景染成黑色假装透明。
用 preview.html 或真实画布在黑、白、棋盘三种背景检查每一帧的绿边、白边、黑边、洞、锯齿、半透明光晕和裁断。绿幕必须为纯色无阴影背景，角色/特效避免keyColor及其近色；必要时更换背景色并同步keyColor。需要比较直透明与绿幕时，保持同一角色参考、画风、动作、columns/rows/count、相位和画布；保存两路实际decoded alpha、边缘与完整性证据后择优，不能只看模型声明、单帧或文件体积。没有合法alpha参考的支路列为未执行，不冒称同条件比较。
使用manifest实际记录的帧尺寸、顺序、fps与pivot，所有帧保留同一完整画布。禁止逐帧裁边，禁止按包含特效的bbox重新居中。Canvas以固定worldRoot绘制，左上角为worldRoot减去pivot乘当前帧宽高；不要每帧根据不透明边界修改worldRoot。Godot把角色根节点作为移动和受击位置，Sprite2D/AnimatedSprite2D为其子节点；居中精灵的offset为(0.5-pivot)乘固定帧尺寸。图片、动画、特效挂在相同worldRoot，实际移动由代码控制；需要落地不随角色的效果必须明确标为worldLocked并单独记录出生时的世界位置。
technicalPassed只代表报告覆盖的文件、网格、alpha和锚点元数据等技术检查，不等于美术好看、动作正确、角色一致或游戏内通过。alignment.metadataVerified不能证明角色身体无漂移；characterRootVerified:false必须报告角色root尚未核验，不能把预览轴线稳定当作角色稳定的证据。把素材放入当前Canvas/Godot工程，实际播放/移动/转向，在黑白背景与战斗场景检查角色root、脚底和特效是否漂移，保存当前版本截图或录屏；视觉评审、游戏内验收、仍未覆盖项分别报告。不能因生成任务成功或技术QA通过就提交全部目标完成。`;

const chromaGridSlug = 'game-asset-chroma-grid';
const chromaGridDescription =
  '为已有游戏素材采样去绿幕或切分网格，输出角色、序列帧或图标的透明 PNG、图集和逐格质检。';
export const gameAssetChromaGridSkill: Skill = {
  id: chromaGridSlug,
  slug: chromaGridSlug,
  name: '绿幕采样抠色与网格裁剪',
  description: chromaGridDescription,
  category: '美术',
  format: 'agent-skill',
  enabled: true,
  updatedAt: '2026-11-07T00:00:00.000Z',
  content: `---
name: ${chromaGridSlug}
description: ${JSON.stringify(chromaGridDescription)}
---

# 绿幕采样抠色与网格裁剪

用于已有游戏素材的后处理。复用 \`prepare_game_asset\`，工具未加载时用 \`load_capabilities\` 加载 \`image\` 组。已有生成产物用 \`import_generated_asset\` 按原任务 ID 导入。传工程内的 \`sourcePath\`，给结果指定新的 \`outputDir\`。

## 确认网格

- 角色和序列帧用 \`kind:"sprite_sheet"\`，图标用 \`kind:"icon_sheet"\`。对照实际源图像素和素材清单填写 \`columns\`、\`rows\`、\`count\`，可用 \`inspect_game_asset_pixels\` 检查 PNG 的逐格坐标与 Alpha。单个完整主体按 1×1 处理。每格按从左到右、从上到下的顺序导出，\`count\` 只排除未使用的尾格。提供 \`names\` 时，每个输出格使用一个唯一的 ASCII 资源名。
- \`sourceCrop\` 使用原图像素矩形，\`margin\` 裁去四边已有外边距，\`spacing\` 去掉格间距。按裁后像素验证等分，图标格须为正方形。非整除时只允许去掉原图 Alpha 为 0 的右边或底边余数条带。保留完整主体、武器和特效，动画帧沿用统一画布与角色 pivot。
- 加载器按原行列取样时，设置 \`atlasLayout:"source_grid"\` 并使用返回的 \`sheetPath\`。图集宽高上限为 2048 像素，超限时按行列数与格尺寸选择 \`maxFrameSize\`，整格等比缩小。

## 选择抠色方式

- 所用源格已有真实透明背景时用 \`background:"alpha"\`。已确认是绿幕的静态格子用 \`background:"chroma"\`、\`keyColor:"sample-green"\`。工具逐格检查四角与边缘是否一致，采样后对与边界相连的色区生成透明度并去除边缘溢色。动画序列声明 \`usage:"animation"\`，与视频一样使用跨帧统一的实测 \`#RRGGBB\`。视频使用 \`kind:"ultimate_video"\` 和目标 \`fps\` 取帧。
- 采样被拒绝时回看原图的四角和格边。已有候选产物时，对照 \`qa.json\` 的 \`matteDiagnostics\` 排查残留。确认幕色后，用实测 \`keyColor\` 和 \`keyConnectivity:"boundary"\` 在新目录加工静态图。把原格和成图并排检查同色皮肤、衣物、封闭空隙与辉光，再对照原片裁图核对身份和比例。

### 静态图标示例

\`\`\`json
{"sourcePath":"assets/icons/source.png","outputDir":"assets/icons/prepared_v1","kind":"icon_sheet","columns":4,"rows":3,"count":11,"background":"chroma","keyColor":"sample-green","atlasLayout":"source_grid"}
\`\`\`

读取 \`manifest.json\`、\`qa.json\` 和 \`preview.html\`。核对逐格坐标、名称、真实 Alpha 与非空内容，在黑、白和棋盘底检查残边、误抠、跨格、裁断及动画漂移。技术结果用 \`technicalPassed\`，美术与游戏内显示分别记录。`,
};

const gameVisualSlug = 'game-visual-review';
const gameVisualDescription =
  '评审游戏美术与玩法可读性，对照实机画面检查角色轮廓、关卡引导、危险预警、操作反馈和风格一致性。';
export const gameVisualReviewSkill: Skill = {
  id: gameVisualSlug,
  slug: gameVisualSlug,
  name: '游戏视觉与玩法可读性评审',
  description: gameVisualDescription,
  category: '美术',
  format: 'agent-skill',
  enabled: true,
  updatedAt: '2026-12-20T00:00:00.000Z',
  content: `---
name: ${gameVisualSlug}
description: ${JSON.stringify(gameVisualDescription)}
---

# 游戏视觉与玩法可读性评审

只在游戏制作专家团中使用。先确认玩家此刻要做的决定和目标画风。按游戏类型选择最影响判断的两三项，优先处理会让玩家误判的差距。

## 用真实操作定位问题

从目标版本的实机试玩选取初次进入、做决定、收到结果的对应画面，保留关卡、镜头、输入、时间和版本。可用时用 inspect_playtest_capture 核对指定时刻。与参考比较时对齐玩法阶段、视口和镜头距离。菜单、宣传图或单帧只能说明当下可见内容。缺少连续证据时明确列出尚未验证的反馈和时序。

- 可玩区域与引导。遮住任务提示后能否认出可控主体、可交互物和下一处落点？在移动、镜头转向或小屏下核对前景遮挡、路径边界和按钮与手指的冲突。解谜游戏应保留探索空间，避免直接揭示答案。
- 危险与状态。敌我、奖励与陷阱能否靠轮廓、纹理或动作区分？逐帧核对攻击预警出现、实际判定与安全区变化。密集特效和飘字不能遮住关键目标。策略或卡牌游戏重点检查选中、可用、费用不足与即将生效的范围。
- 操作反馈。对照同一次输入前后，检查瞄准、命中与落空、得分与消耗、失败与重试的可见差异。把反馈发生的时刻和实际状态变化对齐。拖尾、闪光或镜头震动若遮住下一次决策，先缩短干扰，再复测。手感、延迟和音画同步需要相应的操作与时间证据。
- 风格与空间。依用户想要的情绪和参考，检查角色、场景、特效和 HUD 是否共享形状语言与色彩规则。2D 检查像素密度、描边、层间视差和脚底接触。3D 从游玩机位检查主光如何塑造轮廓、材质如何区分可攀爬表面、接触阴影与雾是否帮助判断距离。避免用全屏泛光掩盖空间层次。

## 验证一个可反驳的改动

在授权范围内使用通用视觉工具。支持的网页入口或项目图片可用 capture_visual_output 采集，向 review_visual_output 提交具体玩法判据。原生引擎场景以真实试玩为准，不能把工程文件当网页渲染。收费、上传或写入须遵守当前授权。

阅读 read_visual_reviews 中的已试方案和用户偏好。比如落点难辨，先用 create_visual_experiment 只降低远景的局部对比，再用 compare_visual_candidates 在同一镜头和输入下比较落点边缘与角色轮廓。若仍无法判断距离，保留失败证据，改试脚下投影或机位，并复查原先清晰的预警。工具不可用或随机场景无法对齐时说明限制，不能虚构对比结果。

按“游戏状态、画面证据、可能误判、改动与复测结果”记录发现。只有两种风格都满足玩法要求且取舍取决于玩家偏好时，才用 request_visual_preference 请用户选择。视觉胜出和用户偏好均不授予写入或验收权限。对实际交付版本仍须按原有玩法目标重新试玩，保留退步项和未验证项。`,
};

export const upgradeSkills: Skill[] = [
  ...frontendDevelopmentSkills,
  ...gameDevelopmentSkills,
  {
    id: 'reference-game-replication',
    name: '参考视频复刻与长程验收',
    description:
      '简单说“复刻这段游戏视频”：理解画面和实际音轨，提取原角色与图标，分工制作，真实试玩并按差距持续修复。',
    category: '综合',
    enabled: true,
    updatedAt: '2026-11-14T00:00:00.000Z',
    content: `# 参考视频复刻与长程验收
适用“复刻这个游戏”“按录屏做一个可玩游戏”等简单指令。自行发现已授权能力，用户无需列工具或插件名。Goal持续执行没有累计步数、轮次、token、分钟上限；每3–4轮只检查进展与保存状态。有新证据/新探索继续，真实无效循环要改变可验证方法；不能用改计划名字或换任务ID冒充进展。积分、权限、用户停止及结果未知按宿主真实状态处理。
## 从实际来源建立契约
list_references只选本条对话引用的参考；analyze_reference分别理解vision和audio，get_perception_result读取实际结果。建立带原始SHA、frameId、时间戳的事实表：角色外形/人数/站位、场景、镜头与比例、技能图标、交互阶段和特效/声音。模型描述是待核验观察；没拍到的结算、未听到的音效、无法辨认的数值明确unknown，不从题材补造。用户允许随机的技能/数值不必还原，但画面/玩法约束不可偷偷改掉。
主Agent保存精简docs/game-contract.json：事实/未知与证据引用、用户约束、阶段状态机与验收锚点、模块导出/事件、素材manifest和固定pivot、唯一入口及目录所有者。先确定接口，再plan_subagents与delegate_subagent把素材、玩法、框架拆为独立目录；两席并行其余排队。素材worker交付真实backend jobId/assetId及manifest，玩法worker交付纯规则模块，框架worker交付渲染/输入/观测接口，主Agent整合。未核验的子报告不能直接合并或宣布通过，用户补充约束后重新核验对应任务。
## 尽量使用原画面角色和图标
${gameReferenceImageProductionGuide}
先export_reference_frame导出实际keyframe为PNG，可按实际sample像素crop；工具返回source/frame/output SHA、尺寸和合法reference assetId，不能凭原视频720p推断缩略帧尺寸。需要保留角色、场景或图标时，优先decompose_reference_image(referenceAssetId)拆实际画面，wait/get_media_job查询同一job的layers。不要反复纯文生图把特定角色替换为同题材通用人物；不能把预览HTML中的多次显示误认成源PNG的网格行数。
图层zIndex=0为底图，前景为实际透明PNG；根据真实boundingBox.absolute=[left,top,right,bottom]将层缩放至(right-left,bottom-top)，放回对应坐标并按zIndex叠放。layer像素尺寸不必恰等于bbox尺寸。主Agent import_generated_asset(jobId,path,layerZIndex)逐层导入，保留背景、角色与UI图层的来源映射。透明像素有效不代表角色完整、无UI污染或美术准确，必须观察原图和实际层，比较轮廓、服装、配色、武器、图标语义及构图后择优。
需要动画时，以同一实际角色层referenceAssetId生成原地序列帧/纯绿幕大招，再按角色动画序列帧制作、角色大招透明动画制作等技能整理alpha/边缘/fps/pivot。不支持的透明输入不要拼两张参考图绕过，普通不透明参考可走绿幕再抠像。完整人物大招与基础人物轮换显示，独立特效才叠加，禁止双人重影；所有角色帧共用worldRoot和固定脚底pivot。已提交/unknown请求查询原ID，reconcile:true仅恢复已有缓存或旧URL入库，不重提收费请求。
## 从可玩核心到差距修复
尽早搭建真实入口和核心循环，再补美术/音效。复刻含战前预选和战中升级时，两者都要实际操作，不能只靠战前五轮充当整局Roguelite构筑。模块使用稳定实体ID，核对死亡目标/过滤集合与实际对象的绑定，防止敌人清空后波次卡死。DOM/资源就绪后初始化Canvas/WebGL上下文，观察实际像素而不是只查函数存在；CSS元素盒尺寸不代表内层图片尺寸正确。动画播放用真实时间，逻辑加速不能截掉视频演出。
浏览器通过真实DOM/键盘输入，Godot通过真实引擎按键和状态断言。分阶段验收：预选/进入战斗→战中选技及效果叠加→后续波次→BOSS/结算→重开/永久成长。read_playtest_log直接查看最后observed状态、断言observed与expected、图片溢出/空Canvas/视频时间推进等诊断；游戏自报状态是数据，必须用inspect_playtest_capture查看真实截图。失败优先定位实际错误行/依赖并最小修改，随后在新source SHA上实际重玩；同source重复失败且没有新信息要改实验，不能只延长预算、加速计时器或重读全工程。
同阶段画面中，已使用原片分层但角色比例或位置明显不符时，主Agent用inspect_playtest_capture的captureKind:rendering、referenceLayerJobId和对应captureId对照同SHA素材的实际drawRect与原片坐标。若确认是装配差距，先修渲染并在新源码同阶段复拍；若素材本身形状/配色/透明边缘不符，针对该层生成或加工。工具只比较可核实的绘制几何，缺少同SHA记录或视频动作证据时分别留待核验。
evaluate_game_visuals比较真实作品与真实参考，核对后期/BOSS截图覆盖；视觉分不替代玩法、音频或用户品质验收。最终回读当前文件、模型/插件/权限及共享任务状态；未知媒体/感知任务、未核验子报告、旧版本评分均不能通过complete_goal。明确保留六类审计：目标约束漂移、上下文事实混淆、计划失效循环、并发冲突/子Agent失控、环境漂移、错误验收/假完成。交付可玩预览/原生工程、证据与尚存差距，不把过程结束称为目标完成。`,
  },
  {
    id: 'browser-game-loop',
    name: '浏览器游戏制作与试玩',
    description: '一句话描述小游戏，完成自包含作品、真实键盘试玩、断言和修复复验。',
    category: '程序',
    enabled: true,
    updatedAt: '2026-11-02T00:00:00.000Z',
    content: `# 浏览器游戏制作与试玩
**官方默认经验**（用户要求和适用的项目经验优先）
Canvas 中，精细背景可拆成视差层，动态效果按帧绘制。角色跑动时脚底抖动，先对照连续帧的裁切、基线和锚点。同一角色静帧清楚但动作跳位时，修正装配通常比重做整套图更省时。
修改已有代码时按报错行读取，优先用 edit_file 精确替换唯一片段，保留其余代码；不要从归档摘录重写整个文件。先观察工程。将用户的一句话转为有移动、节奏或资源选择，即时反馈、得分或胜负和重开的完整核心循环，避免只有按钮计数。使用本机自包含 HTML/CSS/JS 与 Canvas，不能依赖 CDN。复杂游戏拆为页面、样式、状态逻辑与绘制模块，单次写入遵循当前工具的UTF-8字节上限；先保存能打开的页面和最小核心循环并实际运行，再分模块补完。原型可用程序图形；参考复刻视觉差距明显时按需使用已授权图片模型制作并导入素材，不把占位图当美术还原。先保存简短计划，然后写文件并实际试玩。
为自动化暴露游戏运行时状态：<script type="application/json" data-lightmao-playtest>，持续更新 {state:{phase,score,player_x,...},actions:[{id,label,key,holdMs}]}。key 支持 A–Z、0–9、UP/DOWN/LEFT/RIGHT/SPACE/ENTER/ESCAPE/SHIFT，holdMs 20~500；标签清楚说明方向和效果。监听真实 keydown/keyup，不为测试动作伪造胜利。状态来自实际游戏变量。
调用自动试玩传自然语言目标、有意义且可复现的状态断言和合理步数；验证输入反馈、得分/胜负及重开。失败读取日志修复，再跑当前版本。返回可玩预览和证据；Goal 模式以本目标产生的真实 playtest ID 提交 complete_goal。不得把静态阅读或编译称为试玩，技术通过不代表高可玩性。缺少能力用 request_capability，由用户在界面启用。`,
  },
  {
    id: 'threejs-game-loop',
    name: 'Three.js 3D 游戏制作与试玩',
    description: '用本地 Three.js 搭建可玩的 WebGL 场景，核对实际输入、状态和画面。',
    category: '程序',
    enabled: true,
    updatedAt: '2026-12-09T00:00:00.000Z',
    content: `# Three.js 3D 游戏制作与试玩
**官方默认经验**（用户要求和适用的项目经验优先）
影响遮挡、碰撞和绕行的主体适合用真实几何，远景细节可用贴图。转动相机后主体轮廓难辨时，对比同一机位的光照与材质，再决定是否增加模型细节。
通过 prepare_frontend_engine 导入固定版本的本地 ESM 库，从自包含 HTML 加载游戏模块。用 Three.js 实现场景、主体、相机和实际空间交互；状态与提示可用 DOM 展示。不得依赖 CDN、预录视频或 2D 占位画面。
用 requestAnimationFrame 更新，按实际时间处理移动与玩法；窗口尺寸变化时更新渲染区及相机比例。给出清楚的操作、即时反馈、胜负与重开。按实际键盘事件驱动状态。
给浏览器试玩提供 data-lightmao-playtest JSON，state 从真实游戏变量取值，actions 标明可操作按键。用 run_browser_playtest 完成至少一次真实输入、核对有意义的状态断言并查看 WebGL 实际截图。Canvas 画图调用和静态链接不能证明 WebGL 画面正确。修复后在当前版本复验，同时记录入口、真实试玩 ID 和未覆盖项。`,
  },
  {
    id: 'godot-game-loop',
    name: 'Godot原生游戏制作与试玩',
    description: '创建可运行的Godot游戏，以真实引擎输入、逐帧状态和截图验证并修复。',
    category: '程序',
    enabled: true,
    updatedAt: '2026-11-02T00:00:00.000Z',
    content: `# Godot 原生游戏制作与试玩
**官方默认经验**（用户要求和适用的项目经验优先）
角色外观与碰撞可挂在同一移动根节点下分开调整。命中时机对不上时，在真实引擎中对照动画帧、攻击判定和受击事件，区分导入帧率、锚点偏移与物理时序问题。
Godot 4 对 Variant 推断严格，字典值、min/abs 结果应显式转型或用 minf/absf，并明确局部变量类型。修复时按报错行读取，优先 edit_file 精确替换。先检查工程和版本；优先 Godot 4 自包含 2D 项目。实现有移动、挑战、反馈、得分或胜负和重开的核心循环，简单图形可用 _draw。project.godot 必须配置 application/run/main_scene、窗口大小和 gl_compatibility 渲染，不能只写文档。先写文件，再用真实引擎导入/运行及日志修复解析和运行错误。
自动试玩固定驱动实例化项目 main_scene。主场景根节点提供 lightmao_observe() -> Dictionary，返回真实 phase/score/player_x 等状态；提供 lightmao_actions() -> Array，返回 [{id,label,key,frames}]。key 仅 UP/DOWN/LEFT/RIGHT/W/A/S/D/SPACE/ENTER/ESCAPE/R/E/SHIFT/0–9，frames 1~120。实际 InputEventKey 送入真实引擎；游戏使用 _input/_unhandled_input 或 Input 读取对应按键，不能把测试动作当直接改分/获胜后门。按帧推进逻辑，截图验收用 visible:true 打开独立原生窗口（自动测试静音）。
已加工动作读prepare_game_asset回执及包内godot-import.gd，先用授权引擎导入PNG，再把脚本实例和AnimatedSprite2D挂到角色共同root。load_animation(sprite,manifest_path)返回bool；成功才替换全部帧，视频一次性播放并在结束隐藏。按玩法时间接线用load_animation(sprite,manifest_path,false)，成功后从实际事件起始计毫秒，每帧update_animation(sprite,elapsed_ms,duration_ms,loop)；duration_ms为0沿用清单时长，非循环结束隐藏并返回-1。再次触发从elapsed_ms=0开始，无需重载；两个实例各自计时，暂停游戏时暂停该时钟。不要同时用原生播放和事件选帧推进。沿用完整帧尺寸/pivot，frameAnchors已在加工时注册，不能再逐帧加offset或重居中；恢复原角色由游戏代码处理。以同次原生输入和连续画面核对帧序、位置、时长及重播，安装不代表验收。
run_godot_playtest 传目标、有意义状态断言和合理步数；读日志修复，再复验当前代码，保留实际 PNG。Godot 与自动试玩插件都需用户启用，引擎路径在诊断页授权，不通过 shell 绕过。MP4 导入只是媒体文件，Godot VideoStreamPlayer 还需支持的格式适配，不将导入称为播放验证。Goal 以本目标当前版本真实 playtest ID 调用 complete_goal。`,
  },
  {
    id: 'reference-roguelite-validation',
    name: '参考游戏复刻与构筑验收',
    description:
      '从参考录屏规划游戏，核对战前构筑保留、战中选技叠加、Boss、存档与实际视觉，避免只过菜单或自报胜利。',
    category: '质量检查',
    enabled: true,
    updatedAt: '2026-11-02T15:00:00.000Z',
    content: `# 参考游戏复刻与构筑验收
先分别理解用户明确引用的录屏画面与音轨；抽样观察不能补造未覆盖规则。把用户要求写成持久验收大纲，局部计划不能减少原目标。先制作能运行的核心循环，用真实输入试玩，再按实际报错定点修复。
Roguelite有跨阶段状态不变量。若要求战前5轮每轮2选，进入战斗后仍须保留10次选择对应的技能/等级效果；检查开始战斗是否错误地重新newRun而抹掉构筑。战中至少再次出现随机选技，选择要实际改变技能层数或数值，并恢复推进；不能只有弹窗、按钮计数或前置菜单。使用前后状态、实际输入、对应截图共同核对，游戏自报JSON不是独立成功证据。
为验收暴露来自实际变量的累计preselectPicks、inBattleChoices、技能层数、wave/bossLayer、总伤害和phase，不能写常量通过。按用户要求断言：战前10次选择保留、战中至少两次选技叠加并续战、5波推进、多层血条Boss、胜利与重开；局外等级/星级/抽卡等保存后重新载入仍在。不要把drafts>=1或只有phase=victory当作全部构筑通过。复杂流程可显式申请最多64步，仍受180秒总预算约束；有自动推进时等待观察，不反复切换倍速或暂停。
先看真实运行日志，按报错行与直接依赖读取，避免整份工程反复回读。单模块写入以当前工具的UTF-8字节上限为准，历史参数只保留完整内容或独立归档，不能复制占位对象。截图要覆盖预选、实际战斗、战中选择、Boss与结算；缺阶段列未知。使用独立视觉模型对比参考与当前真实截图；低分修复后重玩并重新评分，不能沿用旧源码成绩。参考角色与场景差距明显时，可按需使用已授权图片模型并导入真实素材；仅分析参考视频不生成新视频。
完成时提供当前版本试玩、视觉评分与仍未覆盖项目。技术运行、模型视觉分和用户可玩性评价分别报告。子Agent报告须主Agent核对真实文件/截图，未完成或预算耗尽不声称交付全部目标。`,
  },
  {
    id: 'game-media-pipeline',
    name: '游戏角色与技能演出素材',
    description: '自动选择Seedream图片或Seedance 2.5视频，保留可追溯的任务和产物。',
    category: '美术',
    enabled: true,
    updatedAt: '2026-11-02T00:00:00.000Z',
    content: `# 游戏生成素材
将立绘、场景、大招和过场需求转为视觉一致的提示词。静图选择 generate_image，视频选择 generate_video，默认短片4秒720p。参考图仅限用户明确选定或本会话生成图片，不能私自上传工程中的私人素材。缺少插件在界面请求启用。
生成立即返回稳定任务ID；get_media_job 或 wait_media_job 查询同一任务。保留真实排队/生成/入库阶段，不给虚构百分比，不反复 generate 轮询。unknown 时先核对已有产物，绝不重新提交收费任务。完成可预览下载；写入工程需项目写授权，使用 import_generated_asset 校验字节，不覆盖已有不同内容。视频生成成功不等于游戏内播放成功，需按引擎格式复验。素材质量由用户评审。`,
  },
  {
    id: 'character-sprite-sequence',
    name: '角色动画序列帧制作',
    description:
      '说“让这个角色跑起来”“做一套走跑攻击序列帧”即可：生成或使用参考素材，整理透明PNG帧、atlas和锚点，在Canvas/Godot实际播放验证。',
    category: '美术',
    enabled: true,
    updatedAt: '2026-11-03T00:00:00.000Z',
    content: `# 角色动画序列帧制作
适用短指令：“给这个角色做一套跑步动画”“生成8帧待机和攻击”。自行识别任务，不要求用户点选技能。先检查已有角色参考和素材；已有正确序列帧则直接整理，不重复收费生成。没有明确数量时采用16帧、4列4行、12fps、2K，角色pivot默认{x:0.5,y:0.85}，先制作一段可检查的动作，其他动作按同一基准分开输出。
## 动作与生成
先写逐帧相位表：走跑区分接触、下沉、经过、抬起和左右交替；攻击区分起势、蓄力、出手、命中、收势。每格对应一个按时间顺序的真实相位，不能复制同一姿势充帧；循环动作首尾衔接，非循环动作保留结束姿势。默认原地动画，root motion由游戏代码控制，不把角色横穿画布当移动逻辑。
提示词固定同一角色身份、服装、身材、朝向、视角、镜头、焦距、角色比例和地面基线；全身可见，留出武器与动作边距，禁止镜头推拉/旋转/切镜。要求精确columns×rows网格、每格同尺寸、无格线无帧号无文字、从左到右再从上到下。脚底迈步不等于root上下跳动。优先真实透明PNG支路；合法alpha参考缺失或透明效果不好时用同角色纯绿背景支路，并实际检查抠像结果。
完成生成后，对照原片按时间顺序核对每格动作。用inspect_game_asset_pixels对源PNG传usage:"animation"、实际columns/rows/count及有序ASCII names，仅对原片确认的空白相位传allowedEmptyFrames。导入同字节源PNG后，将检查详情引用传给prepare_game_asset的inspectionRef并指定kind:"sprite_sheet"、fps、pivot及必要的frameAnchors。清单frameBinding保留检查依据，按frames顺序播放。真实Alpha来源用background:"alpha"；绿幕用background:"chroma"、实测keyColor和feather:0.5。实际帧数与相位表一致，网格错位、缺帧、多角色、动作不连贯或身体/武器出界须修正源素材后重新检查。
## 角色绑定
逐帧检查虚拟地面上的角色root，不用每帧不同的迈步脚或武器bbox作为锚点。若确有生成位置漂移，用实测frameAnchors和报告核对；不能通过逐帧裁边或运行时随意居中隐藏漂移。把manifest绑定固定角色根节点，在实际Canvas/Godot中播放待机→移动→攻击→恢复，检查脚底、武器与碰撞体是否一致。交付动作相位表、素材来源、manifest、帧/atlas、可交互预览、QA报告与游戏内检查证据。
${gameAssetPreparation}`,
  },
  {
    id: 'character-ultimate-alpha',
    name: '角色大招透明动画制作',
    description:
      '说“给这个角色做透明大招动画”“让大招特效跟着角色走”即可：同一角色参考、稳定视频任务、实际抠像与锚点整理，再验证角色root和演出对齐。',
    category: '美术',
    enabled: true,
    updatedAt: '2026-11-03T00:00:00.000Z',
    content: `# 角色大招透明动画制作
适用短指令：“给这个角色做一个透明大招”“把大招视频变成游戏动画并跟着角色走”。检查已有角色立绘、基础动画和用户引用视频；能用现有来源就先整理，不要求用户写插件名。默认4秒、720p、12fps，角色pivot为{x:0.5,y:0.85}，沿用基础角色的虚拟地面与worldRoot。
## 演出生成与透明处理
先规划起势→蓄力→爆发/命中→消散/收势的逐帧相位，固定镜头、视角、朝向、角色比例和位置，完整保留人物、武器、光效与边距，不出现剪辑、远近推拉、场景背景、字幕或水印。默认原地演出，冲刺/位移由游戏代码root motion控制。使用用户选定或本会话合法生成的同一角色参考；明确是“含角色的完整大招动作”还是“只包含独立特效”，避免换人或叠出第二个角色。
生成视频用generate_video一次并保存稳定jobId，wait_media_job/get_media_job查询同一任务，completed且实际产物可读后import_generated_asset。不要把视频提示词写“透明”就宣称有alpha；先检查实际decoded alpha。若不含真实透明通道，使用纯色绿幕来源与background:"chroma"提取透明PNG帧；不要在游戏里直接播放不透明绿幕或黑底视频冒充透明演出。
对4秒来源可用prepare_game_asset的{sourcePath:"assets/hero/ultimate_source.webm",outputDir:"assets/hero/ultimate_v1",kind:"ultimate_video",fps:12,background:"chroma",keyColor:"#00ff00",feather:0.5,pivot:{x:0.5,y:0.85}}。视频不传columns/rows/count，按真实时长完整取帧并读取manifest排布；4秒12fps预计约48帧，但实际以报告为准。超过128帧时降低fps或先明确缩短源片，不能改count偷偷跳过。直接透明PNG序列候选使用kind:"sprite_sheet"与alpha来源；A/B比较时对齐同角色、同相位、同实际count/输出grid、同单帧画布与fps，再以真实alpha/边缘/完整性证据择优。
## 同一个角色root
完整角色大招帧应替换基础角色动画，不能再叠一层完整角色导致双影；独立特效作为同一根节点的子节点叠加。大招、待机、移动和碰撞体共享worldRoot，pivot与脚底基线相同，禁止按巨大光效bbox居中、逐帧裁边或换镜头掩盖抖动。固定落地阵法/命中火花明确worldLocked，只在出生时记录世界位置；不能让本应跟身的武器光效留在原地。
在黑白棋盘以及游戏场景逐帧检查绿边、黑边、光晕、缺帧、角色/武器裁断和相位连贯；实际执行站立放大招、移动中释放、方向切换和结束回待机，记录锚点是否漂移。视频文件导入不等于引擎可播放，优先使用工具交付的PNG序列；若另交视频播放资源，要单独验证对应引擎编码。交付manifest、透明帧/atlas、preview.html、QA报告及游戏内演出证据。
${gameAssetPreparation}`,
  },
  {
    id: 'batch-game-icons',
    name: '批量游戏图标制作',
    description:
      '说“做一套仙侠技能图标”“批量出装备和道具图标”即可：统一风格、精确方形网格、一格一图、逐项命名、透明像素检查与实际游戏尺寸预览。',
    category: '美术',
    enabled: true,
    updatedAt: '2026-11-03T00:00:00.000Z',
    content: `# 批量游戏图标制作
适用短指令：“做16个国风技能图标”“按这份清单批量做装备图标”。从用户清单或当前游戏内容提取精确count与语义，不要求用户显式调用插件。清单不足时先给出具体名称与合理默认样式，不把未说明的技能效果当既定事实；需要用户选择的美术方向可先交可检查的小批次。默认2K、4列4行16个；静态图标pivot默认{x:0.5,y:0.5}，不按角色脚底锚点设置。
## 统一视觉与精确网格
先生成names数组与row-major清单：从左到右、再从上到下，每个名称唯一并对应一个图标，names.length必须等于count。names使用1–60个ASCII字母/数字/下划线/短横线的资源slug，例如fire_sword；另存中文显示名与slug对照，不把中文或路径直接传入names。约定一致的国风/材质/描边、光照方向、色彩、边框、安全边距与主体占比，无文字、字母、数字、标签、水印或格线；一格一图，不把多个技能合在一格，不通过复制同一图标凑数。
根据真实画布宽高规划columns×rows，保证每格square。2K只是生成尺寸档，不能据此假定实际像素、方形单元或整除关系。数量不足满格时仅允许清单末尾明确空白格，不计入count与names；其余格不能空缺。直接透明支路使用background:"transparent"，若有参考须为真实alpha PNG；普通参考可用background:"opaque"的纯绿幕支路并实际抠像。
生成与导入完成后调用prepare_game_asset，例如{sourcePath:"assets/icons/skills_source.png",outputDir:"assets/icons/skills_v1",kind:"icon_sheet",columns:4,rows:4,count:16,background:"alpha",pivot:{x:0.5,y:0.5},names:[按清单顺序的16个名称]}。实际调用时names必须是具体字符串数组，不把示例占位文字交给工具。绿幕来源改background:"chroma"、keyColor:"#00ff00"、feather:0.5。读取真实分格结果与QA报告，逐格核对名称、语义、内容完整性、方形尺寸与边缘；多图一格、跨格、缺图、重复、裁断、非方形或错误语义必须重生成或经授权手动调整后重新prepare，不能只改count/names让错误结果通过。
复刻录屏里的图标时，先按原片核对实际图案，再用inspect_game_asset_pixels检查同一张PNG，传usage:"tiles"及有序names。把详情引用传给prepare_game_asset的inspectionRef。游戏按返回清单的tileBinding.ready读取独立PNG，以清单目录解析file并按name定位用途。
Canvas静态格用canvas-tiles-runtime，按name绘制；失败格不可用，blob来源未知，须实测截图。
## 游戏内检查
在黑、白、棋盘三底检查透明、半透明边缘和绿边；按实际游戏32/64/128像素等目标尺寸预览，核对识别度、视觉权重、按钮边界和禁用态。导入Canvas/Godot的图标控件时按manifest的row-major帧与名称绑定，不凭生成图肉眼顺序猜测；不为统一大小逐图裁边导致视觉缩放不一。保存逐项核对清单、manifest、独立PNG、atlas、preview.html和实际UI截图。技术QA通过、名称语义/美术评审和游戏内可读性分开报告。
${gameAssetPreparation}`,
  },
  gameAssetChromaGridSkill,
  gameVisualReviewSkill,
];
export const defaultSkills: Skill[] = [
  ...contentCreationSkills,
  computerSkill,
  {
    id: 'level-design',
    name: '关卡设计',
    description: '把玩法目标转化为探索路径、节奏与可验收的关卡方案。',
    category: '策划',
    enabled: true,
    updatedAt: '2026-11-01T00:00:00.000Z',
    content:
      '# 关卡设计\n\n先阅读项目文档，确认目标玩家、核心机制和限制。\n输出体验目标、空间动线、分段节奏、教学反馈和验收清单。\n优先用环境引导替代长篇教程。明确哪些结论是假设，哪些已经在引擎中验证。',
  },
  {
    id: 'code-review',
    name: '游戏代码审查',
    description: '关注帧循环、资源生命周期和可复现的逻辑问题。',
    category: '程序',
    enabled: true,
    updatedAt: '2026-11-01T00:00:00.000Z',
    content:
      '# 游戏代码审查\n\n先检查项目引擎与目录结构，再读取相关代码。\n优先检查帧循环分配、状态机、资源释放和边界条件。\n仅报告有文件依据的缺陷，并给出复现步骤和验证建议。不要将静态阅读称为运行验证。',
  },
  {
    id: 'asset-naming',
    name: '素材整理规范',
    description: '建立角色、场景、音效与版本一致的资源命名。',
    category: '美术',
    enabled: true,
    updatedAt: '2026-11-01T00:00:00.000Z',
    content:
      '# 素材整理规范\n\n读取素材清单，按角色、场景、界面、音效分类。\n建议采用 type_subject_variant_version 命名。\n保留来源和授权备注；不推断第三方资源的商用许可。',
  },
  ...upgradeSkills,
];
export const sampleDesign =
  '# 森林入口\n\n星露秘境 · 关卡 01\n\n## 一次不被打断的探索\n从一条林间小径开始，在微光与植物的陪伴下，玩家将在探索中自然学会移动、收集与交互。\n\n- 体验时长：5–8 分钟\n- 核心玩法：探索 · 收集\n- 情绪曲线：好奇 → 发现\n\n## 关卡节奏\n1. 初入森林：沿着林间小径前进，在萤火的引导下熟悉移动。\n2. 岔路与星露：在小径岔路发现被植物环绕的发光点。\n3. 遇见守林人：在大树下与守林人对话，获得下一个目标。\n\n## 验收清单\n- 玩家能在不弹出教程的情况下找到第一条路径。\n- 收集有明确的视听反馈。\n- 对话结束后下一个目标可被理解。\n\n此文档是内置示例，未在游戏引擎中验证。\n';
