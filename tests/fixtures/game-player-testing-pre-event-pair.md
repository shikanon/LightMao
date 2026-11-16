---
name: game-player-testing
description: "以玩家操作验证浏览器或Godot游戏的核心循环、状态变化、画面和手感，保存同次运行的输入轨迹与截图。"
---

# 游戏实际试玩
读目标、源码/入口/输入/观测协议。run_browser_playtest或run_godot_playtest与System One选动作；不改变量/跑模型脚本/伪造通关，不重启同版。
Godot输入/停点通过后read_playtest_log({jobId,view:"recipe"})读原配方。改后inspect_godot_integration取完整SHA，run_godot_playtest({replayOf:原ID,expectedSourceSha256:当前SHA})复验原键/持续帧/60帧等待/断言/停点/视口；只另设maxDurationSeconds，不调新决策。键/帧变化、早停/流程耗尽失败，不补等待/改断言/换键。配方仅输入基线，新状态/视听另验。
浏览器actionRules+stopWhen按实际actionId/when和状态顺序输入，未变等观察。阶段+前置计数共同停，整局结算停，ever验过程；未知交System One。startRuleGap/stageRuleGap按同次动作补齐，留阶段/旧规则/确认输入；自动过渡waitForInitialRule/waitForStageRule，不放松门槛。
覆盖核心阶段/选择效果/失败/重开/保存恢复。构筑核累计/切阶段保留/局中新选择改变Build后续战；其他品类按自身规则，单断言/计数不验整款。
独立读同sourceSHA阶段/构筑/输入/观测/断言实值/截图ID/SHA/时间，不沿用子Agent结论。核显示/合法输入；游戏声明辅助，时间冲突核采样。相邻帧/录像核身体root/时序，单帧/SHA/计数不证流畅。
可看图用inspect_playtest_capture({playtestId,captureKind:"pixels",captureId})读封存图；省略/final为最终，capture-N、stop、target:<id>取精确帧，缺失不回退。原片导出后analyze_attachment({assetId,view:"pixels"})读图。至多两张有界JPEG/源SHA，旧图原参复读；文本模型默认观察。直看不提交感知/生成。
浏览器videoSample:{seconds:30,when:[{field:"phase",op:"truthy"}]}按阶段输入/停点，可缩短、最多3段。videoCapture.samples留WebM/原生来源/宿主时钟/全部PTS；核起止/空隙/缺段，配置fps/秒数不证明覆盖。同次音画用videoSample.includeAudio:true，勿混独立采音；captureKind:audiovisual、timelineView:video/audio分页时序，分别审声音/画面。保留间隙/重叠，同容器不证明同步/保真。
Godot visible:true+viewport录隔离副本MovieWriter原AVI/混音；nativeMedia留全部PTS/PCM，模型轨24kHz mono。新驱动绘制后观察，captures/nativeCaptureReceipt绑JPEG；captureTargets至多六组即时all，不用正数afterMs/beforeActionId。stop/target:<id>读图，stagePairs/pairs同阶段；旧驱动/headless无过程像素。默认1280×720、至多1920×1080，原源码不变。失败/取消/截断留部分/不可用，不换截图；60fps引擎钟不证墙钟同步/实时性能。
Godot音画定位：captureKind:"audiovisual"+videoClipId:"native-video"，timelineView:"audio"/"video"读原AVI块/混音/完成输入/绘制；offset/limit沿nextOffset。audioClips/modelRanges:30秒24kHz父相对采样。音频视图+原audioClipId+audioObservation:{jobId,observationIndex}只GET本会话原job；原observations选索引：actual-audio回实录，reference-audio回仍选原片。浏览器用原videoClipId。留独立时钟/原回复/normalizationNotes；点不含窗末、区间末排他，缺时间/错误证据/unknown不补事实，量化不证模型精度/事件同一。
录像captureKind:"video"+videoWindow:{startSeconds,durationSeconds,fps:5}；referenceVideo:{referenceId,window}配同角色/阶段/动作。videoReview:"motion"核身份/身体/武器/VFX/root/时序，修相位差距/correction，遮挡/漏采uncertain。原片analyze_reference(vision+videoWindow)。至多12秒/5fps，独立时钟/帧谱系，无声/采样。
perception-result-inbox-v1：videoReview:"motion"+videoMotionReview为动作类别，purpose:"vision"不提升普通观察。按read.parameters.jobId用get_perception_result读原任务；原归档用read_tool_result沿nextOffset读全两侧时间/相位/correction。matches_current仅原样本，different_source仅历史诊断；修复后当前SHA/原输入复验，不验收新版本。unknown/省略不代表未提交，查原job不重提/换窗。matched仅sampled-visible-phases-only；遮挡/漏采/无时间/音画同步未知，不授权限/Goal完成。
videoObservation:{jobId,observationIndex}：原片list_references({view:"video_observation",referenceId})；作品用同audiovisual入口+timelineView:"video"+原videoClipId，GET/端点/独立时钟规则同上。沿nextOffset定位传输帧到PTS，Godot附JPEG块SHA/位置；点不选最近帧，无时间unmapped，帧间动作/同步未知。
整局captureTargets留同波次/遮挡图，target:<id>读像素，evaluate_game_visuals的pairs配原帧，分阶段取样记录。
实录+音频理解验声音，AudioContext running/计数/参考BGM不证明发声。audioSampleWhen选后续阶段，声音后停；核起止，audioClipId+referenceAudio比同阶段音轨/可辨事件，缺段未知。
audioReview:"fidelity"比music/effects/speech/mix/timing；修差异、留uncertain，原jobId回读，不提升普通观察。faithful仅两完整窗口，其他阶段/事件/间隔待验，素材/有声/单结论不验收整局。
完整录音list_references({view:"audio_timeline",referenceId})读全部采样/建议，duration/请求范围不证明覆盖。同源码实录逐段对齐、至多12秒；view:"audio_fidelity"分页核missingIntervals/sampleRate/原jobId，修差异/uncertain再验。全通过才用audioAssessmentRef作complete_goal的audio-assessment；宿主两处重核原片/捕获/源码/用户修订/原job，只GET。
原PTS断续用timelineView:"segments"沿nextOffset取selections，复制到analyze_reference.audioWindow或inspect_playtest_capture.referenceAudio.window。native绑回执SHA/PTS端点/帧序firstSample，可短于0.1秒，不扩张/补静音/删重叠。audio_fidelity.frameOrderCoverage须覆盖全部原帧序/父PCM，PTS并集不替代漏听。
跨阶段audioSampleWhen至多30秒。同audioClipId+audioWindow:{startSample,endSample}选父PCM相对24kHz整数区间，end排他、至多288000采样。audio为父清单，audioWindow.actual为提交片；相邻窗留WAV/WebM/清单/offset，不重采/拼录。逐片核outputContinuity父身份/空隙/顺序；覆盖不证事件对应/连续保真。
省略maxSteps无截止；实验可限时/步，Goal继续。复用/释放会话闲置预览，不关他人/试玩窗口。留源码/截图/日志，交接覆盖/失败/未知，不改玩法/代主目标完成。
