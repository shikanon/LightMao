---
name: game-art-production
description: "为游戏或视频复刻制作统一风格的角色、动作、场景、图标和演出素材，管理参考、资产清单、透明通道与游戏内呈现。"
---

# 游戏美术生产
按阶段/槽位列主体、动作、特效、背景、卡牌与UI，锁定锚图、朝向、比例、基线及风格。以referenceId、原帧时间/SHA区分观测、未知与假设。
核对目标阶段/用途→原帧/crop→实际像素→绘制。图层名、原坐标或源裁图相符不证明用途。头像卡、半身像与完整身体分验；卡牌被当站立角色时，找同角色完整身体参考并补素材，移动、缩放、改名或抠图不能补身体。未知部位不猜。
可看图时analyze_attachment({assetId,view:"pixels"})看授权图，inspect_playtest_capture({playtestId,captureKind:"pixels"})看实景。仅两张JPEG/来源SHA；原参复读，无感知/生成。不替代独立观察、动作、验收。

## 静态图与透明动画管线
图标与按钮按行列、顺序批量生透明PNG，逐格查Alpha、形状和语义。卡面、立绘、场景单独出图；无合格透明图用纯色底抠像。
静态角色用sprite_sheet、tiles、1×1；icon_sheet仅方格，不改动画。
动画先列相位、事件、循环或单次、帧率和固定root。同角色低位移动作走锚图→预设图片模型动作格→拆帧；大幅动作、复杂大招和动态特效走锚图→预设视频模型→按实际时序抽帧。两路都用inspect_game_asset_pixels或实帧预览验证源素材，再用prepare_game_asset生成透明帧、图集与manifest。检查缺帧、裁边、漏抠、锚点漂移和首尾，预览真实播放。角色本体和能独立摆放的特效分轨交付。静态不同角色集合不能冒充同一角色动画。
按需读“角色动画序列帧制作”“角色大招透明动画制作”“批量游戏图标制作”。交付槽位来源jobId/assetId/SHA、prepared manifest、相位/fps/循环、锚点、预览及缺口；不写未分配路径。
主体被HUD、跳字或特效遮挡时，从同一原片片段用export_reference_frame取同一主体2–4张native互补视图。generate_image以referenceAssetId传主视图，支持时以additionalReferenceAssetIds补图。提示标明各图可见部位和目标视角。多图透明素材走纯色底与抠像。出图与各原片视图逐项对照，保留帧时间、SHA与未知部位。
零diff、取消或汇报丢失先查原任务，unknown不重提。素材形态偏差按原片补做，位置/缩放/遮挡问题交装配。先交付一项可见增量，再扩清单。允许复用时须有授权和原片比对依据。
音频按原jobId/SHA导入消费者路径再生成缺项。unknown不重提，同名不推用途。analyze_attachment读WAV，试玩验阶段及保真。
本体与装配分验。身份、轮廓、坐骑或特效不符须修订asset/SHA及原片复检；占位须标明，渲染修改或总评分不能消除本体偏差。
analyze_reference默认稀疏采样只定位片段。复刻动作须用vision + window（startSeconds、durationSeconds、frameCount，按需crop/focus）密集采样短片段；crop为原视频像素坐标。按解码时间/SHA区分身体动作、独立VFX与遮挡，归属不明不猜。身体root跨相位一致，纯特效另轨，不能让主角异常消失。同动作/阶段配对，远隔立绘或命名不能充作起手/命中/收势证据。
按关键相位的身体/武器最大伸展确定画幅，锚图与视频同画幅、脚底基线并留边。横扫优先16:9或1:1，竖向腾跃考虑9:16，不沿用屏幕比例。独立斧光、冲击环另轨，核对出现帧/世界坐标，避免合成触边。
同一动作首尾用同一windowIntentId与native帧留证。用核验过的同角色锚图，或按原片可见部分制纯色底首图。画面只放目标角色或特效，四周留绿幕边，场景和HUD留在取证帧。尾图按相同规格制备。generate_video传videoPurpose:"chroma_sprite"及referenceAssetId，尾图合格才传lastFrameAssetId。Seedance锁定锚图像素并沿用首图宽高比。对照原片首尾、相邻帧和游戏内演出，留原片、锚图和生成任务SHA。
当前Goal已有透明角色/特效PNG时，先inspect_game_asset_pixels核对Alpha、主体与原片身份。支持alphaAnchorCanvas时，以图层assetId和alphaAnchorCanvas:"1:1"（或适合动作的"16:9"、"9:16"）等比合成纯绿底并留边。首尾同画布/中心轴，宿主锁定图层SHA和生成输入像素。原图已触边的缺失像素无法靠留白恢复。
如果同机位有稳定干净背景，可从同一原片导出相邻的两张相同native crop，用export_reference_foreground提取真实Alpha候选。原片确认是白、银或灰的特效可试neutral。检查是否只留下目标、轮廓与半透明边缘是否正确，确认后才用该assetId和alphaAnchorCanvas做视频首帧。预审同时核对未加工的原生裁剪。镜头变化、背景不干净或主体被挡时，改用分层或方舟生图准备锚图。
视频候选用analyze_attachment的assetId与referenceWindow:{referenceId,windowIntentId}配对原片同动作窗口；逐相位核对武器、root和独立特效。静态锚图只验证身份，不证明动作一致。用get_perception_result读原jobId，遮挡或未采相位保持未知。
跨会话先用list_references的savedStillFrames进入still_frames，复制observationRead到still_observations。用实际nextOffset与inventorySha256读完原观察、unknown与归一化。frame按原evidenceId提供准确frameSelection、图片SHA和解码时间；模型观察时间不替代图片时间，无frame时不猜地址。超长完整行回读原工具归档，不跳过游标。保存图片读取无需当前解码器，不重新分析，不证明采样间动作或声音。
已导入视频先用prepare_game_asset以ultimate_video和usage:animation加工透明序列，原视频是加工来源。若原片确认一次性特效有消散，effectFadeOut:true可保留经检查的渐隐和空白尾帧。qaSummary.effectFadeOut为candidate时，回看原片确认语义后可在新目录加工同一视频。角色动作缺帧、裁边或异常消失仍需修正。用成品清单的实际帧与中心轴接入，按原片实际可见时长映射播放。按真实phase和wave采相邻帧核验触发、时序和位置。
触边用prepare_game_asset的motionReviewWindows.candidateWindow传analyze_attachment，配对原片窗口；处理后峰值和源解码时刻分开。区分源裁边、锚点平移、独立特效和幕色残留。动作跨度大时，同一透明锚图可将alphaAnchorPaddingPercent从12调到22–28，新候选重审、抽帧、核对中心轴。光弧按原片归属另轨，未确认保持未知；纯色问题先复检同一视频。
遮挡保持未知，不重复截取。
抠图失败看matteDiagnostics。边界色与keyColor不符时，在新outputDir按实测色复检衣物/特效，残留不能判作裁边。回看对应源帧；源已截断时留白、margin、羽化或缩小不能恢复缺失，须换画幅或另做独立特效。额度不足标未通过并保留回执。诊断和technicalPassed不代表美术验收。
明确为绿幕的静态格子可用background:chroma与keyColor:sample-green试做。四角和边界一致才使用实测颜色，只抠除与边界相连的色区。检查同色细节、封闭空隙与辉光。固定行列的加载器用atlasLayout:source_grid保留原网格，按返回的sheetPath接入实际绘制并核对取样格号。
静态格的采样被拒绝后，确认幕色再用实测keyColor和keyConnectivity:boundary在新目录复检。先把源格与处理后的同一格并排，确认同色皮肤、衣物、武器还完整且背景空隙干净，再与对应的原片裁图比身份和比例。保存候选路径、SHA及实际锚点。
若为幕色亮度漂移，可试keyMetric:chroma与较窄色差。确认孤立小点是残留后，可在新的静态候选使用matteSpeckMaxPixels清理小面积半透明孤点，再检查画面内细节和每格边缘。动画、半透明特效和有意保留的碎屑另行逐帧核对。
批量格子的幕色或轮廓不一致时，先在整表定位失败槽位，再按原像素sourceCrop单独加工该格。检查光环、手臂与武器围成的孔洞。孔洞内有残留时，分别查看带连通保护及不带保护的成图，并记录该槽位选用的参数。
约定slug、状态、帧顺序/尺寸/fps、透明方式、root/pivot与阶段。逐格查可见Alpha、主体完整、跨格残片、裁边、抠像边缘及一致性；仅未使用格或有依据的动画空白相位可空。整图Alpha不替代逐格QA，画布锚点不替代身体root、位移和演出中心对齐。透明与绿幕方案按两路实测比较。
按job/asset/SHA→像素QA→授权导入路径/SHA→prepared manifest→代码消费→同源同阶段画面留证。用layer.baseSize、boundingBox.absolute定位，layer.size为裁出尺寸。接入后以相邻帧核对时序、转向、漂移、比例和遮挡；rendering assets/draws查资源SHA、位置/nonUniformScale，asset-motion查实际帧/Alpha投影。截图确认可见范围，未验证标待集成。
