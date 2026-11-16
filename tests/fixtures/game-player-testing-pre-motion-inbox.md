---
name: game-player-testing
description: "以玩家操作验证浏览器或Godot游戏的核心循环、状态变化、画面和手感，保存同次运行的输入轨迹与截图。"
---

# 游戏实际试玩
先读玩家目标、当前源码、唯一入口、输入及观测协议，将验收项映射到真实输入前后状态和关键帧。run_browser_playtest或run_godot_playtest与System One选择实际动作；不改变量、运行模型脚本或伪造节点通关，不为每项重复启动同版。
Godot首次输入与声明式停点通过后，用read_playtest_log({jobId,view:"recipe"})读原配方。修改后inspect_godot_integration取当前完整SHA，run_godot_playtest({replayOf:原试玩ID,expectedSourceSha256:当前SHA})复验原按键、持续帧、60帧等待、断言、停点和视口；只可另设maxDurationSeconds，不调新决策。键/帧定义变化、提前停点或流程耗尽保持失败，不补等待、改断言或换键。配方只作同动作输入基线，新状态与视听仍须验收。
浏览器复测用actionRules和显式stopWhen：从实际试玩/源码取actionId与when，按序匹配状态并输入，状态未变等下一观察。阶段实验以阶段和前置计数共同停点，完整循环在真实结算停，用ever断言关键过程；未知界面交System One。startRuleGap/stageRuleGap按同次实际动作补齐，记录阶段、旧规则和确认输入；自动过渡用waitForInitialRule/waitForStageRule，不放松玩法门槛。
覆盖核心阶段、选择实际效果、失败/重开及保存恢复。技能构筑核对累计、切阶段保留、局中新选择改变Build后继续战斗；其他品类按自身规则。断言来自任务，单计数器不能验收整款游戏。
独立读同sourceSHA的阶段/构筑、输入、观测、断言实值、截图ID/SHA和时间，不沿用子Agent通过结论。核实际资源显示及合法输入动作；游戏声明仅辅助，观测/截图时间冲突先核采样。动画用相邻帧/录像核身体root与时序，单帧、文件SHA和计数器不证明流畅。
可看图模型用inspect_playtest_capture({playtestId,captureKind:"pixels",captureId})读封存实景；省略/final为最终图，capture-N、stop、target:<id>精确取帧，缺失不回退。参考导出后analyze_attachment({assetId,view:"pixels"})读图。最多两张有界JPEG和源SHA，旧图原参复读；文本模型用默认视觉观察。直看不提交感知/生成，也不证明连续动作或声音。
浏览器连续画面用videoSample:{seconds:30,when:[{field:"phase",op:"truthy"}]}，依实际阶段安排输入和停点，可缩短，最多3段。videoCapture.samples保留WebM、原生来源、宿主时钟和全部解码PTS；核实际起止、空隙/缺段，配置fps/秒数不证明覆盖。同次音画用videoSample.includeAudio:true，勿混独立采音；captureKind:audiovisual、timelineView:video/audio分页原时序，再分别审阅声音/画面。间隙、重叠保留，同容器不证明同步/保真。
Godot用visible:true及viewport录制隔离副本MovieWriter原AVI和混音；nativeMedia保留全部PTS/原PCM，模型音轨转24kHz mono。新驱动完成绘制后观察，captures/nativeCaptureReceipt绑定原JPEG；captureTargets最多六组即时all，不用正数afterMs/beforeActionId。stop/target:<id>读实景，stagePairs/pairs同阶段对照；旧驱动/headless无过程像素。默认1280×720、至多1920×1080，原源码不变。失败/取消/截断保留部分/不可用，不以截图替换；60fps固定引擎时间不证明墙钟同步或实时性能。
Godot音画定位用captureKind:"audiovisual"、videoClipId:"native-video"、timelineView:"video"/"audio"及offset/limit只读原AVI块、原混音和完成输入/绘制观测。沿展示nextOffset续页，不跳过省略行。audioClips/modelRanges给出各30秒24kHz父片段相对采样。已有听觉任务用timelineView:"audio"、audioClipId和audioObservation:{jobId,observationIndex}只GET本会话原任务，定位原PCM/AVI字节；点不含窗口末端、区间末端排他，缺时间/错误证据保持未映射。原回复/normalizationNotes保留，量化不证明模型精度或事件同一性。
录像用captureKind:"video"+videoWindow:{startSeconds,durationSeconds,fps:5}；referenceVideo:{referenceId,window}配同角色/阶段/动作。加videoReview:"motion"核身份/身体/武器/VFX/root/时序，相位差距/correction修复，遮挡/漏采uncertain。原片用analyze_reference(vision+videoWindow)。至多12秒/5fps，独立时钟/帧谱系，无声/采样。原job回读，未知不换窗。
已有视频观测用videoObservation:{jobId,observationIndex}：原片在list_references加view:"video_observation"、referenceId；作品在inspect_playtest_capture加captureKind:"audiovisual"、timelineView:"video"和原videoClipId。只GET原任务，逐页定位传输帧到原PTS；Godot附原JPEG块SHA/位置。沿展示nextOffset续页；点不选最近帧，区间末端排他，无时间保持unmapped。两片独立时钟，模型精度/帧间动作/事件同步未知。
整局captureTargets保留同波次、同遮挡画面；target:<id>读像素，evaluate_game_visuals的pairs配对应原帧。不同阶段分开记录并取样。两个捕获时钟不证明整局连续动作或音画语义同步。
听觉须实录与音频理解；AudioContext running、触发计数、参考BGM不证明作品发声。audioSampleWhen选实际后续阶段，声音后停；核各段起止，用audioClipId和referenceAudio比较同阶段两音轨及可辨事件，缺段保持未知。
独立声音保真用audioReview:"fidelity"比较music/effects/speech/mix/timing；差异修复，不能确认保留uncertain，原jobId回读，不提升普通观察。faithful只覆盖两完整窗口，其余阶段/事件/间隔仍待验收；素材、有声或单一结论不代替整局。
完整录音先list_references({view:"audio_timeline",referenceId})读全部原采样/建议；duration/请求范围不证明覆盖。同源码实录逐段对齐，至多12秒；view:"audio_fidelity"分页核missingIntervals、sampleRate与原jobId，差异/uncertain修复复验。全部通过才用audioAssessmentRef作complete_goal的audio-assessment；宿主两处重核原片、捕获、源码、用户修订和原任务，只GET不重发。
原PTS断续时，timelineView:"segments"按nextOffset取selections，复制到analyze_reference.audioWindow或inspect_playtest_capture.referenceAudio.window。native绑定回执SHA、原PTS端点、帧序firstSample，可短于0.1秒，不扩张/补静音/删重叠。audio_fidelity.frameOrderCoverage须覆盖全部原帧序/父PCM，PTS并集不替代漏听。
跨阶段实录用audioSampleWhen至多30秒，声音后停。同audioClipId+audioWindow:{startSample,endSample}选相对父PCM的24kHz整数区间，end排他、至多288000采样。audio为父清单、audioWindow.actual为提交片段；相邻窗保留WAV/WebM/清单/offset，不重采/拼录。逐片对照后核outputContinuity父身份、空隙/顺序；覆盖仍不证明事件对应/连续保真。
省略maxSteps无默认截止；实验可限时/步数，Goal继续。复用/释放本会话闲置预览，不关闭他人/试玩窗口。保留源码、截图、日志，交接覆盖/失败/未知，不改玩法或代主目标完成。
