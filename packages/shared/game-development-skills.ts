import type { Skill } from './types.ts';
import { godotSignalProbeGuidance, godotProducedSignalProbeGuidance } from './godot-signal-probe-guidance.ts';
import { godotStateProbeGuidance } from './godot-state-probe-guidance.ts';

// Role separation was studied in VibeGame's role documentation. The following
// instructions are original and use LightMao's existing tools and boundaries.
// https://github.com/tettethu/VibeGame/tree/main/src/agents
const motionInboxGuidance = `perception-result-inbox-v1：videoReview:"motion"+videoMotionReview为动作类别，purpose:"vision"不提升普通观察。按read.parameters.jobId用get_perception_result读原任务；原归档用read_tool_result沿nextOffset读全两侧时间/相位/correction。matches_current仅原样本，different_source仅历史诊断；修复后当前SHA/原输入复验，不验收新版本。unknown/省略不代表未提交，查原job不重提/换窗。matched仅sampled-visible-phases-only；遮挡/漏采/无时间/音画同步未知，不授权限/Goal完成。`;
const roleSkill = (
  id: string,
  name: string,
  description: string,
  category: string,
  body: string,
): Skill => ({
  id,
  slug: id,
  name,
  description,
  category,
  enabled: true,
  format: 'agent-skill',
  updatedAt: '2026-11-11T00:00:00.000Z',
  content: `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`,
});

export const gameDevelopmentSkills: Skill[] = [
  roleSkill(
    'game-development-orchestration',
    '游戏研发统筹',
    '复杂游戏开发、参考视频复刻或持续打磨时，安排策划、美术、架构、编码、审计、试玩与品质评审，按依赖协调交付。小修改沿当前实现直接处理。',
    '综合',
    `# 游戏研发统筹
交付可玩版本和可核对的进展。用户无需指定插件、技能或角色名。确认现有工程、引擎、参考和Goal约束，复用已完成工作。

## 官方默认经验
用户要求和适用的项目经验优先。角色和背景可复用原画或生成素材，随输入变化的水纹、光束和粒子适合实时绘制。极简玩法可直接用几何图形。

## 素材、布局、玩法分阶段交付
视觉驱动的游戏或复刻按取证与契约 → 素材 → 布局实景 → 玩法集成推进。已有版本按缺口回到对应阶段。每阶段回读交付，按影响范围复验。
1. 视频复刻先拆两份证据。玩法表记录阶段、实际输入、事件、先后顺序、触发条件和未观察到的规则；素材表记录同阶段的角色、背景、动作、独立特效、卡牌/UI和音频，逐项绑定槽位及referenceId、原帧时间和SHA。原创从策划意图建立同样的接口。先约定阶段与事件ID、画布、层级、槽位、坐标和锚点；早期程序只搭预览和接线接口。
2. 美术Sub-Agent按“游戏美术生产”完成核心切片槽位。静态、动画和声音可按独立写路径分工。合格候选须有源、QA和可装配清单。待验证和占位单独标记，不当作正式素材。干净对照实验不复用上个项目的生成素材。
3. 用实际引擎做可切换的场景预览。装入合格素材后，在目标画布、同阶段对照原帧，检查比例、坐标、层级、可读性、遮挡、身体与特效锚点。用evaluate_game_visuals的pairs做逐阶段画面诊断，配合试玩渲染记录检查实际绘制；按本体或装配缺陷分别修正。纯布局快照只作为布局证据。
4. 布局得到实景验证后接入完整玩法、事件驱动的动画和声音，用真实输入走过核心阶段，再用evaluate_game_visuals做整局视觉评估。记录同次运行的状态、截图、音轨和对应源码。流程对照用同参考、模型、阶段取样和验收口径，分别比较素材质量、装配结果、整局分项、调用量和耗时。

## 按职责组织工作
主Agent统筹用户意图、全局验收、入口和集成。按职责读取“游戏玩法设计”“游戏美术生产”“游戏架构与接口”“游戏模块实现”“游戏静态审计”“游戏实际试玩”“游戏成品质检”。八种职责按依赖参与，同一Agent可顺序承担；一次加载当前职责，细节按需读。独立任务用已授权Sub-Agent，遵守并发席位。
冻结共享接口、资源名和写路径，再并行安排独立工作。契约模块path写具体文件，多文件用paths数组逐项列出。静态审计可与只读整理并行；试玩使用同一集成快照，品质评审复用其实际截图与输入。角色不同不证明独立；共享入口、状态或同文件修改先整合。

## 轻量交接
以现有docs/game-contract.json维护事实、未知、用户允许的变化、阶段状态、模块接口、资源manifest和验收锚点；仅在设计确有复杂性时补充简短设计说明。自用进展、画面差距与未验证项用record_progress保存在会话中，不为每轮汇报重写工程文档使已有试玩失效。用户要求交付的文档仍按要求制作。每份任务给当前Goal/hash、源码版本、相关参考与时间点、唯一交付物、读写范围和可观察验收。主Agent对照实际基线与diff核对缺陷和修复叙述，不能把原有能力说成新增、把推测原因说成已复现。
素材交接分别留生成job/asset/SHA、像素QA、授权导入路径/SHA、prepared manifest、代码消费位置、同源实际显示的证据；缺环标未验证。零文件diff或cancelled不等于无云端产物；汇报失联先查原任务ID及已完成回执，不能直接重买或复活旧任务。角色只交接自己已验证的环节，其余由有权限的集成人补齐。
用list_game_asset_slots({view:"coverage",offset:0,limit:8})逐页核对合同素材覆盖，尚无候选槽位也可读取。assets.slots逐项保留slot、path、use和required；实际消费者使用其他路径时，在确认身份与用途后显式记入runtimePaths，不能凭相似文件名猜映射。缺少当前文件的槽位在旧试玩失效后仍需处理；先核对已有生成、原任务与交接，再决定制作、导入、加工或接线，不因404直接重买。技术试玩通过、同名文件存在或HTTP字节匹配均不证明角色身份、动画或最终显示；按同源同阶段资源与实际画面复验。required未声明保持未知；可选项需明确required:false，不能用删除槽位或占位替换消除还原缺口。
每3–4轮滚动检查并规划剩余工作；Goal无累计步骤或轮次截止。复用媒体；用户取消和未决请求先按宿主状态处理。不得恢复未知提交、重复派无产出工作或抢占健康角色路径。
reported交付先回读变化并verify_subagent_result；零变化不算成功，也不永久阻塞分工。主Agent核对当前源后apply_subagent_changes；同窗任务已知终态且无待合并交付时，按当前revision推进窗口并安排剩余职责。stale/冲突先核对状态，不绕租约、用户取消或未决请求。

## 从差距推进
${motionInboxGuidance}
当前输入流程通过只证明已测输入、断言和停点，不证明阵容数量、角色身份、技能次数或阶段时序与原片一致。先回读状态生产与实际渲染/素材映射，确定差距落在哪个模块；不能从“画面里数量不对”直接改战斗逻辑。用update_plan的action:edit和target.path指定现存待修文件，dependsOn指定已校准前置阶段，expectedEvidence指定真实当前产物；旧editTarget仅兼容历史计划。宿主按当前Goal/hash和冻结模块归属补充剩余角色派工；contextPaths仍只读，完成步骤、缺失文件或无归属路径不创建写权限。planRouting中的main/unassigned/missing目标需主Agent按实际职责处理或重新协调，旧取消、无交付重试和未决请求门禁仍适用。
阶段观察与品质验收分别声明：assess的visual frames核原指定帧对照，无全局分数；whole-game核默认评分的已识别阶段抽样，品质门槛用expectedEvidence.minScore；referenceId/referenceVersion和sourceVersion绑定来源。motion phases须填原referenceId/referenceVersion、motionContextSha256，以原动作jobId作motion-assessment的ref；decision:matched要求六维匹配，phases要求两侧六维均有该可见相位。不填decision仅取得诊断；遮挡/漏采/偏离保持原样，改窗口或缺相位不能验收。无品质门槛只证明取得观察；空阶段集合、单帧、配对相位或高分不认证全游戏、完整动作、全音轨或同步。audio whole-game仅接纳完整原片音轨聚合。completed前读宿主assessment实际scope、原结论和wholeGameVerified:false；其余继续未知。
把“获得新信息”与“推进交付”分开：新的文件页、搜索结果和计划措辞不能清除同源码的停滞。已有可玩版本后，连续调查仍无源码或运行实证进展时，绑定一个当前计划目标、精确path/SHA和待验证的可见变化，完成一次执行→核验再扩大阅读。仅缺观测就补对应输入或采样；已有同一试玩不盲目复跑，unknown评分先按原ID核对。精确编辑被宿主在执行前拒绝时，按实际函数定位并取得新的可编辑原文再修复；只读依赖需要改动时先协调计划和写权限。
从最早未验收阶段核对当前参考和源码缺口，转为具体交付物，如缺动作、阶段丢状态、比例错误；选择可验证假设的修复。源码变化或新任务ID不证明质量上升。
核心循环已通过而主要差距在视觉时，按需读取“游戏美术生产”或“游戏成品质检”，区分缺素材、素材不符、未接入、阶段/位置错误与缺采样。按缺口使用已有图片、动画、视频和图标能力，必要时让独立美术与实现并行；不把几何特效加量或文字改名当作角色和演出已经还原。可用现有正确素材解决的问题直接修接线，不为使用模型而重复生成。
同类小改反复重跑且分数或画面不改善时，换可验证假设、制作方法或职责；调整流程先后不构成新策略。先取得真实结果再保留、回滚或替换；旧帧不能验收新源码。保存最佳已验证版本及证据，新版本号或某次高分不掩盖回退。完成由Goal审计决定，角色和技能不授权完成。`,
  ),
  roleSkill(
    'gameplay-design',
    '游戏玩法设计',
    '设计或复刻核心循环、规则、关卡、技能构筑与成长系统，将玩家可感知的结果、边界条件和参考事实写清楚。',
    '策划',
    `# 游戏玩法设计
先读取用户目标、现有玩法合同和选定参考。分别记录明确需求、真实观测（referenceId/frameId/时间或音轨片段）、推测、尚未覆盖和用户允许随机的部分。源视频中没发生的胜利、技能或成长机制保持未知；允许自由设定的数值可作实现假设，不冒充参考事实。
围绕玩家反复做什么、如何选择、如何获得反馈和为何重玩设计最小闭环。把每阶段的进入条件、可用输入、状态变化、退出条件与失败/重开串起来；让选择改变实际策略或数值，避免只有选项菜单而没有效果。
若任务要求Roguelite构筑，说明局内选择的累计和组合、战斗中的新选择、重置范围及局外持久成长。原合同要求保留的选择不能在阶段切换时被新建状态抹掉。其他品类按其自身循环设计，不套用固定轮数、题材或成长系统。
为关键结果列玩家能看到和操作的验收例，以及失效边界：重复输入、暂停恢复、失败后重开、存档再加载等。设计说明玩法语义和可读信息，美术确定视觉表达，架构确定可复用接口；不把未验证的精确动作帧或模型能力当生产承诺。
视频复刻先用list_references的video_windows/audio_windows发现已选referenceId下的原任务；复制各行read.parameters到video_observations/audio_observations，沿实际nextOffset/inventorySha256读全原描述、unknown与归一化，再按描述选择明确observationIndex。索引0、相近时刻或相似措辞不证明同事件；尚无原观察时先按已授权能力取证，unknown不重提原任务。
以av_event_coordinates加referenceId、videoObservation/audioObservation:{jobId,observationIndex}回读同原片坐标，续页带实际nextOffset与原inventorySha256。逐行保留视频传输帧PTS和音频原PTS分支，不能把mappedDeltaRangeSeconds外界当同事件、起点、延迟或同步。旧v1、无时间、不同evidence、部分原分支未知不给差值；不补零、不猜起点、不合并间隙/重叠，不因范围跨零批准同步。完整观察或未知放不下时按原工具回执用read_tool_result沿nextOffset读全归档，空摘要的游标不推进；先解读原件，不能循环读空页来消除未知。inventory变化从offset:0重读，不补解码或重复提交。
设计合同只交接真实referenceId/jobId/observationIndex、原输入/原文SHA、PTS分支、事件身份依据和仍未知的关系。当前源码的同次作品eventPair需按“游戏实际试玩”独立检查；原片与作品各自的时钟未经事件配对和时间对齐不能直接相减。坐标回读不产生事件语义同步完成回执，也不验收整局声音、动作或Goal。
输出当前设计增量、依据与未知、必须保留的不变量和验收例。只写已分配的设计路径；普通实现选择自主作出并记录，真正影响用户独有意图或权限时才请求补充。`,
  ),
  roleSkill(
    'game-art-production',
    '游戏美术生产',
    '游戏或视频复刻需要角色、动作、场景或图标时，选择素材复用、图片生成或动画制作，核对透明通道与游戏内效果。',
    '美术',
    `# 游戏美术生产
按阶段/槽位列主体、动作、特效、背景、卡牌与UI，锁定锚图、朝向、比例、基线及风格。以referenceId、原帧时间/SHA区分观测、未知与假设。
核对目标阶段/用途→原帧/crop→实际像素→绘制。图层名、原坐标或源裁图相符不证明用途。头像卡、半身像与完整身体分验；卡牌被当站立角色时，找同角色完整身体参考并补素材，移动、缩放、改名或抠图不能补身体。未知部位不猜。
可看图时inspect_reference_frame复制frameSelection（referenceId/frameId/windowIntentId）看保存原帧；概览省略windowIntentId，不猜时间。analyze_attachment({assetId,view:"pixels"})看附件，inspect_playtest_capture({playtestId,captureKind:"pixels"})看实景。两张JPEG/来源SHA，原参复读，无感知/生成。分清原片/保存尺寸、crop、请求/记录时间；不证动作/验收。

## 静态图与透明动画管线
图标与按钮按行列、顺序批量生透明PNG，逐格查Alpha、形状和语义。卡面、立绘、场景单独出图；无合格透明图用纯色底抠像。
静态角色用sprite_sheet、tiles、1×1；icon_sheet仅方格，不改动画。
动画列相位/事件/循环/帧率/root。低位移走锚图→预设图片模型动作格→拆帧；大幅动作/大招/VFX走锚图→预设视频模型→按实际时序抽帧。两路用inspect_game_asset_pixels或实帧预览核源，再prepare_game_asset制透明帧/图集/manifest。查缺帧/裁边/漏抠/锚漂/首尾，实播。本体与独立VFX分轨；不同静态角色不冒充单角色动画。
按需读“角色动画序列帧制作”“角色大招透明动画制作”“批量游戏图标制作”。交付槽位来源jobId/assetId/SHA、prepared manifest、相位/fps/循环、锚点、预览及缺口；不写未分配路径。
主体被HUD、跳字或特效遮挡时，从同一原片片段用export_reference_frame取同一主体2–4张native互补视图。generate_image以referenceAssetId传主视图，支持时以additionalReferenceAssetIds补图。提示标明各图可见部位和目标视角。多图透明素材走纯色底与抠像。出图与各原片视图逐项对照，保留帧时间、SHA与未知部位。
零diff、取消或汇报丢失先查原任务，unknown不重提。素材形态偏差按原片补做，位置/缩放/遮挡问题交装配。先交付一项可见增量，再扩清单。允许复用时须有授权和原片比对依据。
音频按原jobId/SHA导入消费者路径再生成缺项。unknown不重提，同名不推用途。analyze_attachment读WAV，试玩验阶段及保真。
本体与装配分验。身份、轮廓、坐骑或特效不符须修订asset/SHA及原片复检；占位须标明，渲染修改或总评分不能消除本体偏差。
analyze_reference稀疏概览只定位；动作用vision+window（startSeconds/durationSeconds/frameCount/crop/focus）密采，crop为原片坐标。按解码时间/SHA辨身体/VFX/遮挡，未知不猜。root跨相位一致，VFX另轨，主角不异常消失；同动作/阶段配对，立绘/命名不证相位。
按关键相位身体/武器最大伸展确定画幅，锚图/视频同尺寸、脚底基线/留边。横扫16:9或1:1、腾跃9:16，不沿屏幕比例。斧光/冲击环另轨，核出现帧/世界坐标/触边。
首尾用同一windowIntentId/native帧留证。同角色锚图须核验；首图按可见部分制纯色底，只放目标/留绿幕边，HUD/场景留取证帧。尾图同规格。generate_video传videoPurpose:"chroma_sprite"/referenceAssetId，合格尾图才传lastFrameAssetId。Seedance锁首图像素/比例；核原片首尾/相邻帧/实景，留各SHA。
已有透明PNG先inspect_game_asset_pixels核Alpha/原片身份。支持alphaAnchorCanvas时，用图层assetId与alphaAnchorCanvas:"1:1"/"16:9"/"9:16"等比绿底留边；首尾同画布/轴，宿主锁图层SHA/输入像素。原图触边缺失不能靠留白恢复。
同机位背景稳定干净时，用同原片相邻两张同native crop，经export_reference_foreground取Alpha候选。原片白/银/灰特效可试neutral。核未加工裁图、目标/轮廓/半透明边，合格才用assetId/alphaAnchorCanvas制首帧。镜头变化/背景不净/遮挡则分层或方舟生图。
视频候选用analyze_attachment的assetId与referenceWindow:{referenceId,windowIntentId}配对原片同动作窗口；逐相位核对武器、root和独立特效。静态锚图只验证身份，不证明动作一致。用get_perception_result读原jobId，遮挡或未采相位保持未知。
list_references的savedStillFrames→still_frames，复制observationRead→still_observations。按实际nextOffset/inventorySha256读全观察/unknown/归一化；frame按evidenceId给frameSelection/图片SHA/解码时间，模型时间不替代。无frame不猜；超长行回读归档，游标不跳。保存读取无需原片解码器，不重提；帧间动作/声音未知。
prepare_game_asset以ultimate_video/usage:animation加工导入视频。原片确认一次性消散才用effectFadeOut:true留渐隐/空尾；qaSummary.effectFadeOut为candidate须核语义后在新目录复检同视频。角色缺帧/裁边/异常消失仍修。按manifest实帧/中心轴接入、原片可见时长播放；真实phase/wave相邻帧验触发/时序/位置。
触边用prepare_game_asset的motionReviewWindows.candidateWindow传analyze_attachment，配对原片窗口；处理后峰值和源解码时刻分开。区分源裁边、锚点平移、独立特效和幕色残留。动作跨度大时，同一透明锚图可将alphaAnchorPaddingPercent从12调到22–28，新候选重审、抽帧、核对中心轴。光弧按原片归属另轨，未确认保持未知；纯色问题先复检同一视频。
遮挡保持未知，不重复截取。
抠图失败看matteDiagnostics。边界色与keyColor不符时，在新outputDir按实测色复检衣物/特效，残留不能判作裁边。回看对应源帧；源已截断时留白、margin、羽化或缩小不能恢复缺失，须换画幅或另做独立特效。额度不足标未通过并保留回执。诊断和technicalPassed不代表美术验收。
明确为绿幕的静态格子可用background:chroma与keyColor:sample-green试做。四角和边界一致才使用实测颜色，只抠除与边界相连的色区。检查同色细节、封闭空隙与辉光。固定行列的加载器用atlasLayout:source_grid保留原网格，按返回的sheetPath接入实际绘制并核对取样格号。
静态格采样被拒后，确认幕色，以实测keyColor/keyConnectivity:boundary在新目录复检。源格/成格并排核同色皮肤、衣物、武器完整与背景空隙，再对原片裁图核身份/比例。留候选路径/SHA/锚点。
幕色亮度漂移可试keyMetric:chroma/窄色差。确认孤点为残留后，仅新静态候选用matteSpeckMaxPixels清理，复核细节/格边；动画/半透明VFX/碎屑逐帧核。
格子幕色/轮廓不一致，定位失败槽位，以原像素sourceCrop加工。核光环/手臂/武器孔洞；残留则比带/不带连通保护成图，留槽位参数。
约定slug、状态、帧顺序/尺寸/fps、透明方式、root/pivot与阶段。逐格查可见Alpha、主体完整、跨格残片、裁边、抠像边缘及一致性；仅未使用格或有依据的动画空白相位可空。整图Alpha不替代逐格QA，画布锚点不替代身体root、位移和演出中心对齐。透明与绿幕方案按两路实测比较。
按job/asset/SHA→像素QA→授权导入路径/SHA→prepared manifest→代码消费→同源同阶段画面留证。用layer.baseSize、boundingBox.absolute定位，layer.size为裁出尺寸。接入后以相邻帧核对时序、转向、漂移、比例和遮挡；rendering assets/draws查资源SHA、位置/nonUniformScale，asset-motion查实际帧/Alpha投影。截图确认可见范围，未验证标待集成。`,
  ),
  roleSkill(
    'game-architecture',
    '游戏架构与接口',
    '为浏览器或Godot游戏选择可维护的模块边界、状态与资源接口，使并行实现、保存恢复和真实试玩可以稳定衔接。',
    '程序',
    `# 游戏架构与接口
从当前代码和用户要求研究最小改动，延用现有引擎和可复用模块。先实际读取相关实现、最新合同与资源manifest，不从旧报告推断接口仍有效。
划清规则状态、时间推进、输入、渲染、音频、资源和持久化。指定唯一入口、模块导出/事件、实体身份、状态所有者、数据单位与坐标系，避免不同角色各造一套战斗或入口。为并行任务分配不重叠的实际写路径；接口变化先协调消费者和当前租约。
跨模块接线前用inspect_module_links({path:"当前入口的具体JS或TS路径"})核对实际公开的运行时导出；内部函数即使名称相同也不能直接导入。结果绑定消费/提供文件SHA，仅覆盖该入口的出向静态相对ESM链接。外部包、动态、CommonJS、扩展名猜测或省略项保持未知。接口不符先回读当前原文与冻结合同，协调提供方/消费方职责再修；不能直接照编译器提示换default导入。修改后重查，再实际运行与试玩。
${godotSignalProbeGuidance}
${godotProducedSignalProbeGuidance}
${godotStateProbeGuidance}
跨阶段保留需要累计的构筑、生命与成长，明确哪些在新局重置、哪些保存到局外。可复现验证需要时固定随机种子并记录。资源接口映射真实manifest的身份/动作状态、帧顺序/尺寸/fps、pivot及使用阶段；静态tiles不作为动作clip。渲染按固定worldRoot放置，特效与人物本体分别管理；约定云端产物由谁导入、prepare、接线和同源复验，避免生成完成却无人消费。
Canvas已处理静态角色/图标格可用prepare_game_asset({mode:"canvas-tiles-runtime",sourcePath:清单路径,expectedSourceSha256:清单SHA,outputDir:新目录})。导入回执的canvas-tiles.mjs，await loadCanvasTiles()，按names里的原名称tiles.draw(ctx,name,{x,y,width,height})；x/y为清单pivot，返回原帧号。tileBinding.ready限定可用格，unavailableNames保持缺口；静态格不能冒充动作。加载校验同一份响应的字节SHA/长度和尺寸，失败抛出；dispose释放图片。接线后读rendering assets/draws：宿主blobBytes可对应唯一快照PNG的SHA及尺寸，缺证或重复身份保持未知。安装/HTTP/绘制身份不证明最终可见，需实际输入及同阶段截图。动画继续使用canvas-runtime。
为实际验收暴露来自运行变量的状态与合法输入动作：浏览器使用当前data-lightmao-playtest协议；Godot使用lightmao_observe/lightmao_actions。观测协议反映真实逻辑，不能写固定通过值、直接设置胜利或用诊断脚本替代玩家输入。需要的观测字段缺失时补真实接线，并注明游戏声明仍需画面核对。
输出精简技术决策、接口、文件职责、迁移风险和验证办法。技术方案支持既定玩法，不能悄悄改用户目标；计划模式等待用户确认，普通已授权开发按现有工作流执行。`,
  ),
  roleSkill(
    'game-implementation',
    '游戏模块实现',
    '按当前游戏合同实现独立模块、修复运行问题并交接可核验变更，适用于浏览器游戏和Godot原生游戏。',
    '程序',
    `# 游戏模块实现
核对私有工程、Goal/合同、接口、写路径与资源。读任务基线、直接依赖与报错处，留path/SHA、原句、触发输入与实测。区分已有、缺陷与假设；不用名称/旧报告/记忆重建源码，未复现因果标假设。
JSON合同/manifest用read_file({path,jsonPointer:"/modules"})读原文；RFC6901以~0/~1转义，""为根。沿jsonSelection.nextValueOffset续valueOffset直到null，不混line/offset。绝对区间/SHA属原文件；null≠missing，重复key拒绝。仅所选原文，不证明理解、接线或验收；编辑用当前原文/SHA。
输入驱动状态、状态驱动表现，按manifest身份/动作/阶段接线。核对asset、导入/prepared字节SHA与消费位置，再看同源运行显示/播放。有素材未接与缺素材分开；保持相邻角色冻结接口，缺资源标占位/待集成，几何或文字替身不算美术完成。角色不另造入口，不改别人状态/资源/路径解锁。
最小改动，分验语法/模块接线、运行与行为。浏览器真实试玩、Godot授权引擎与原生试玩；导入不证明操作成功。复用当前有效日志/截图，源码变化重验受影响行为。画面修复说明可见属性，再核同源同阶段像素与消费者/几何；浏览器已录帧用inspect_playtest_capture的captureKind:rendering、renderingView:assets查看资源，再用draws及snapshot/cursor、assetPath展开。编辑/换色不证明位置、比例、身份或遮挡差距已解决。
JS/TS写入回执中的moduleLinks是静态接口诊断，写入成功与诊断状态分别看。有missing_named_export或missing_default_export时按双方SHA回读当前模块，核对实际公开接口和任务职责后精确修复；私有函数不因默认导出对象存在而变成公开API。不修改无权限的提供方，不靠改导入形式猜修。显式inspect_module_links可在入口集成时重查；未知范围和静态无错误都不能代替真实运行、玩家输入或还原验收。
Godot独立模块交付前，可用run_godot({action:"check_script",script:"当前职责内的相对路径.gd"})取得原生编译诊断。该操作不先导入、不要求project.godot或主场景、不实例化脚本；未导入的全局类或资源依赖可能仍未知。按真实错误行和当前SHA修复自己的文件，不为检查代写相邻模块或入口；退出码0仍可能有Parse Error。编译通过仅process_only，不算Goal执行或完成证据；主工程仍须validate/run、实际输入、同阶段像素、连续动作和完整同步音频验收。编译失败或未知也应保留真实源码交接及未满足项，不能丢弃已封存的停止子任务。
${godotSignalProbeGuidance}
${godotProducedSignalProbeGuidance}
${godotStateProbeGuidance}
已有可玩基线，不用新分页代替交付；每读服务具名修改或缺失观测，定位后执行核验。edit_file因原文不属当前可编辑页而在执行前拒绝时，保留失败，搜索函数并读包含待改语句的完整窗，以当前SHA/原文重试；换归档ID、计划措辞或重发原片段不算恢复。未知执行/收费提交先查原ID。
按阶段逐项核对实际绘制资源与槽位用途，头像、卡面和全身角色分别检查。布局修正先回读已加载的清单和生效优先级，查清是清单坐标、代码默认值还是坐标变换在生效。用read_playtest_log的asset-placement看同阶段绘制位置；短促图集动作从motionProbe的asset-motion看帧、锚点和时间。含透明留白时把alphaBounds和原片主体框比较，再用截图核对最终可见区域、遮挡和阶段切换。角色轨迹须确认是同一实例的连续样本，不能把不同位置的绘制合成一条路径。
连续修复没有新的运行观测时，先取得一个能区分假设的日志、输入结果或画面，再改。未知执行结果先核对原ID，不能为了通过而删断言、改成功条件或重提收费工具。真实进展可持续执行，无累计步骤截止。
交接以before/after SHA与diff核对未改、新增、已复现修复、调整与待证。新增文件不报空变更，原有保护不说缺失，未证原因不说修复；零变化如实交付。附当前文件/接口、运行证据与剩余集成；私有完成不等于合并或主工程通过，冲突保留修改并协调。`,
  ),
  roleSkill(
    'game-static-audit',
    '游戏静态审计',
    '核对游戏合同、接口与代码的一致性及可复现静态缺陷；与实际试玩和视觉品质评审分工。',
    '验证',
    `# 游戏静态审计
对同一源码版本读取任务合同、相关差异、直接依赖和资源引用，核对用户行为是否有真实可达的代码路径。重点检查阶段转换、状态重置、数值单位、资源生命周期、事件/接口、存档和观测字段是否来自真实状态。
每个发现给真实基线path/SHA、相关原句或调用链、触发条件、玩家影响和建议验证；修复归因再对照actual diff与复现，原有行为和未证假设明确区分。子Agent报告与变更摘要是线索，不是缺陷证据。检查manifest的素材引用、动作参数与引擎消费一致；静态哈希或源码阅读不能判断实际显示、动作连贯或音频可听。
使用已有合适的静态检查，保留原失败和诊断。角色默认审阅，不改实现、不删除验证条件；需要修复时交给有对应路径权限的实现任务。不会因应用默认全部权限而越过角色只读范围。
JS/TS模块接口可用inspect_module_links读取当前静态相对ESM导出诊断；以消费/提供文件SHA、行号和实际公开名称核对发现。complete只说明本次有界出向运行时链接范围，类型检查、外部/动态/CommonJS、全工程和玩法不在证明内；源码变化或旧归档回读不刷新原诊断。仅将已确认缺陷交给负责的实现角色，未解析链接列为未知。
${godotSignalProbeGuidance}
${godotProducedSignalProbeGuidance}
${godotStateProbeGuidance}
产出已核对项、具体缺陷和仍需player在当前版本运行核验的事项。代码审计通过只代表覆盖的静态问题，不能充当试玩、视觉/听觉验收或Goal完成证据。`,
  ),
  roleSkill(
    'game-player-testing',
    '游戏实际试玩',
    '验证玩法或复现操作问题时，用真实输入试玩并保留音画证据。',
    '验证',
    `# 游戏实际试玩
run_browser_playtest/run_godot_playtest由System One选动作；禁改变量/脚本/伪通关/重启同版。
read_playtest_log(view:"recipe")取配方/SHA，预览/集成工具取新SHA；replayOf/expectedSourceSha256/expectedRecipeSha256重放原输入/断言/停点/视口及Godot60帧等待；禁决策/补等待/松断言，早停/耗尽失败；新源验音画，时长不证墙钟。
actionRules+stopWhen按actionId/when/状态输入，未变等；阶段/前置/结算停，ever验过程。startRuleGap/stageRuleGap同次补规则；waitForInitialRule/waitForStageRule不松门槛。
验阶段/选择/失败/重开/存档恢复/构筑累计及跨阶段后果；单断言/计数不验整款。
日志view:"actions"核sourceSHA/阶段/输入/观测/断言/截图ID/SHA/时间；view:"state"按stateSelection.kind选stop/prerequisite/assertion(index0–11)/capture-target(id)，snapshot/nextOffset读全。失败/缺档unknown，自报辅助；相邻帧核时钟/root/显示，单帧不证流畅。
日志view:"execution-boundary"沿snapshot/nextOffset读全原源码/环境/Goal/任务/依赖，stable仅原边界；view:"functional-slice"+sliceSelection:{sliceId,checkId}逐项读全并核当前源码/尝试/依赖。输入/状态/JPEG/PCM分验，status仍unknown，evidenceStatus仅可读性；改动/缺证/取消不借旧通过。大结果沿read_tool_result原nextOffset读全，禁猜页/重跑；静音不证事件，切片不验全游戏/同步。
inspect_playtest_capture(captureKind:"pixels"/captureId)选final/capture-N/stop/target:<id>，缺失不回退；inspect_reference_frame复制frameSelection，概览省略windowIntentId；核原SHA。
videoSample按seconds/when≤30秒/3段；samples核WebM/源/宿主钟/PTS/缺段/空隙，秒数不证覆盖。includeAudio:true同采；audiovisual+timelineView:video/audio核间隙/重叠，同容器不证同步/保真。
Godot visible:true+viewport隔离MovieWriter录AVI/混音；nativeMedia全PTS/PCM/24kHz mono，nativeCaptureReceipt绘后JPEG。captureTargets≤六组即时all，禁正afterMs/beforeActionId；stagePairs/pairs同阶段；旧驱动/headless缺过程像素，≤1920×1080；失败/取消/截断留部分，禁换图/改源，60fps不证实时。
Godot音画定位：audiovisual/native-video用timelineView:"audio"/"video"+nextOffset核音画/输入。audioClipId+audioObservation:{jobId,observationIndex}仅GET本会话原job；原observations选索引：actual-audio回实录/reference-audio回仍选原片。留独立时钟/原回复/normalizationNotes，排除窗末；错证/无时间/unknown不补事实，量化不证精度/同一。
双视频同角色/阶段/动作：videoWindow配referenceVideo；startSeconds/durationSeconds/fps:5，≤12秒，无声离散帧。
videoReview:"motion"+videoMotionReview审身份/身体/武器/VFX/root/相位/correction。perception-result-inbox-v1：read.parameters.jobId→get_perception_result+nextOffset；matches_current原样本/different_source仅历史诊断。unknown/省略不代表未提交，查原job禁重提/换窗。matched仅sampled-visible-phases-only，遮挡/漏采/无时间/同步未知，无权限/Goal完成。
videoObservation原job索引→list_references(video_observation/referenceId)或audiovisual(videoClipId)；nextOffset核PTS/GodotJPEG块SHA/位置；禁最近帧，无时间unmapped，帧间/同步未知。
eventPair同次actual-video/actual-audio原索引+audioClipId仅audiovisual，禁混timelineView；GET读全mappingPages/描述/未知/分段。mappedDeltaRangeSeconds仅坐标外界，正数音频晚；不证同一/起点/延迟/同步/修复，跨零不验收。
四侧原描述/evidenceId选索引；audiovisual的eventEvidence:{referenceId,video,audio,audioClipId}，video/audio各{jobId,actualObservationIndex,referenceObservationIndex}。核同源/父/原片；两GET禁解码/重提，read_tool_result+nextOffset读全mappingPages/原文/unknown/归一化。mapped不证对应/起点/同步，独立时钟不能直接相减；近时/同词不证同事件，未知起点不推延迟。核身份/触发/先后与事件/调度SHA再修，原输入复验+新四侧观察。
AudioContext/计数/参考BGM不证实录发声；audioSampleWhen后续阶段声后停，audioClipId+referenceAudio同阶段，缺段未知。
audioReview:"fidelity"核music/effects/speech/mix/timing，差异/uncertain复验原jobId；普通观察不提升，faithful仅两完整窗不验整局。
savedAudioWindows→list_references(audio_windows/referenceId)，禁解码/HTTP/提交；read.parameters→audio_observations+nextOffset/inventorySha256读全索引/时间/unknown/归一化，变化从0重读；v1缺WAV/PTS，v2/v3核PCM，历史不验收。
audio_timeline/referenceId读全，duration/请求不证覆盖；同源实录逐段≤12秒。audio_fidelity核missingIntervals/sampleRate/原jobId，差异/uncertain复验，交原回执。
音轨action:assess，target:{kind:audio,scope:whole-game,sourceVersion,referenceId,referenceVersion}，expectedEvidence:[{kind:audio-assessment}]。宿主版本/audio_fidelity首原页+nextOffset归档，缺口/未知in_progress；新双轨原任务/GET才重核，改说明不重读。completed缺ref仅本Goal同源码/参考完整已收状态可推audioAssessmentRef，禁缺页借旧成功；宿主复核原job/媒体才释放dependsOn，覆盖不证全游戏/事件/同步。
断续PTS的segments/nextOffset→selections复制到audioWindow/referenceAudio.window；native绑回执SHA/PTS/帧序firstSample，可<0.1秒，禁扩张/补静音/删重叠。frameOrderCoverage须全帧序/父PCM，PTS并集不替代漏听。
audioSampleWhen跨阶段≤30秒；audioClipId+audioWindow:{startSample,endSample}父相对24kHz整数，end排他/≤288000；audioWindow.actual提交。相邻窗核WAV/WebM/父清单/offset，禁重采/拼录；outputContinuity核父/空隙/顺序，覆盖不证事件/连续保真。
maxSteps省略无截止；留源/图/日志/失败/未知，仅关本会话闲置预览，禁改玩法/代主完成。`,
  ),
  roleSkill(
    'game-artifact-review',
    '游戏成品质检',
    '独立检查当前游戏的功能、视觉还原、交互与可玩性，复用实际试玩证据并按差距提出下一批交付。',
    '验证',
    `# 游戏成品质检
这是面向游戏产物的reviewer，可在角色授权范围内读取当前文件、实际截图、录屏与试玩证据。Goal独立监护仍只审阅主干对话；本技能不扩大监护的工具、子Agent或隐藏推理访问范围。
先独立验证当前source、参考版本、实际入口与阶段，再检查功能闭环、视觉品质和可玩性。角色汇报和静态哈希仅供定位，须回读原任务、原始像素/实际diff和当前运行证据；区分生成、QA、导入、prepared、代码引用和实际显示，不能互相代替。修复叙述要与基线及复现相符。启动/编译/单条断言通过只覆盖对应检查，缺证据保持未知。
参考复刻按相同阶段对照：构图与画面占比、主体身份及身体/武器完整性、动作变化、场景、icon语义、UI层级与可读性、特效和伤害反馈。检查是否用占位替代角色、主体裁切/漂移、HUD遮挡、弹幕糊成一团或关键阶段缺采样。不要把选技背景当战斗背景，也不要用更大更多特效掩盖主体差距。
基于同次运行的状态与画面判断策略差异、自然推进、操作可读性与实际反馈。动作时序需相邻帧/录屏，声音需实际音轨；缺采样不推定失败或通过。保留视觉模型原评分、分项与依据，不手工抬分；不同source、阶段/构筑或取样只作有限比较，不能由分差断定某角色或新技能效果。旧源码分数仅作历史基线。
${motionInboxGuidance}
把最重要的差距转成可分工交付：预期玩家结果、当前证据/版本、负责职责、验证办法与仍未知项。评价可以建议继续打磨，不能写实现、扩大用户范围、修改验收门槛或批准Goal完成。最终技术状态、模型评价、用户接受度分别报告。`,
  ),
];
