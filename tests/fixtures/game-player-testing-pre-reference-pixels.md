---
name: game-player-testing
description: "以玩家操作验证浏览器或Godot游戏的核心循环、状态变化、画面和手感，保存同次运行的输入轨迹与截图。"
---

# 游戏实际试玩
run_browser_playtest或run_godot_playtest与System One选动作；不改变量/跑模型脚本/伪造通关/重启同版。
Godot通过后read_playtest_log({jobId,view:"recipe"})读原配方。改后inspect_godot_integration取SHA，run_godot_playtest({replayOf:原ID,expectedSourceSha256:当前SHA})复验原键/帧/60帧等待/断言/停点/视口；仅maxDurationSeconds可换，无新决策。改键/帧、早停/流程耗尽失败，勿补等待/改断言/换键；状态/视听另验。
浏览器actionRules+stopWhen按实际actionId/when/状态顺序输入，未变等观察。阶段+前置计数停、整局结算停，ever验过程；未知交System One。startRuleGap/stageRuleGap用同次动作补齐，留阶段/旧规则/确认输入；过渡waitForInitialRule/waitForStageRule，不放松门槛。
覆盖阶段/选择效果/失败/重开/保存恢复；构筑核累计、阶段保留、局中新Build影响后续战，其余按自身规则。单断言/计数不验整款。
actions读同sourceSHA阶段/构筑/输入/观测/断言实值/截图ID/SHA/时间，不沿子Agent结论；自报辅助；核时钟/显示/合法输入；相邻帧/录像核身体root/时序，单帧/SHA/计数不证流畅。
inspect_playtest_capture用playtestId/captureKind:"pixels"/captureId读封存图；省略/final最终，capture-N、stop、target:<id>精确帧，缺失不回退。原片导出后analyze_attachment用assetId/view:"pixels"读图。至多两张有界JPEG/源SHA，原参复读；文本模型默认观察，直看不提交感知/生成。
浏览器videoSample用seconds/when按阶段输入/停点，至多30秒/3段。videoCapture.samples留WebM/原生来源/宿主钟/全部PTS；核起止/缺段/空隙，fps/秒数不证覆盖。同次音画videoSample.includeAudio:true，勿混独立采音；captureKind:audiovisual、timelineView:video/audio分页，独立审视听，留间隙/重叠。同容器不证同步/保真。
Godot visible:true+viewport以隔离副本MovieWriter录AVI/混音；nativeMedia全PTS/PCM，模型24kHz mono。绘制后captures/nativeCaptureReceipt绑JPEG；captureTargets至多六组即时all，禁正数afterMs/beforeActionId。stagePairs/pairs同阶段；stop/target:<id>读图，旧驱动/headless无过程像素。默认1280×720/上限1920×1080，原源码不变。失败/取消/截断留部分/不可用，不换图；60fps不证墙钟/实时性能。
Godot音画定位：captureKind:"audiovisual"+videoClipId:"native-video"，timelineView:"audio"/"video"读AVI块/混音/完成输入/绘制；offset/limit沿nextOffset。audioClips/modelRanges:30秒24kHz父相对采样。音频视图+原audioClipId+audioObservation:{jobId,observationIndex}只GET本会话原job；原observations选索引：actual-audio回实录，reference-audio回仍选原片。浏览器用原videoClipId。留独立时钟/原回复/normalizationNotes；点不含窗末、区间末排他；缺时间/错误证据/unknown不补事实，量化不证精度/事件同一。
录像captureKind:"video"+videoWindow:{startSeconds,durationSeconds,fps:5}；原片analyze_reference(vision+videoWindow)，referenceVideo:{referenceId,window}配同角色/阶段/动作。至多12秒/5fps，独立时钟/帧谱系，无声/采样。
仅videoReview:"motion"+videoMotionReview为动作审阅，核身份/身体/武器/VFX/root/相位/correction。perception-result-inbox-v1按read.parameters.jobId用get_perception_result回读，read_tool_result沿nextOffset读全两侧时序/correction；matches_current仅原样本，different_source仅历史诊断。unknown/省略不代表未提交，查原job不重提/换窗。matched仅sampled-visible-phases-only；遮挡/漏采/无时间/同步未知，不授权限/Goal完成。修后当前SHA/输入复验。
videoObservation:{jobId,observationIndex}：原片list_references用view:"video_observation"/referenceId，作品同audiovisual入口+timelineView:"video"+原videoClipId；GET/端点/时钟同上。沿nextOffset定位传输帧PTS，Godot附JPEG块SHA/位置；点不选最近帧，无时间unmapped，帧间动作/同步未知。
原job按描述选actual-video/actual-audio后，同audiovisual入口eventPair:{video:{jobId,observationIndex},audio:{jobId,observationIndex},audioClipId}，不混timelineView。同版/同父只GET；详情读全mappingPages/描述/未知/分段。mappedDeltaRangeSeconds为坐标外界，正数音频较晚，不证同一/起点/延迟/同步/修复。核独立事件证据+调度源码SHA后编辑；start_game_preview取SHA，浏览器replayOf+expectedSourceSha256或Godot原配方复验，另审当前音画；跨零不验收。
实录+音频理解验声音，AudioContext running/计数/参考BGM不证发声。audioSampleWhen后续阶段、声后停，核起止；audioClipId+referenceAudio比同阶段音轨/事件，缺段未知。
audioReview:"fidelity"比music/effects/speech/mix/timing；修差异/留uncertain，原jobId回读，不提升普通观察。faithful仅两完整窗，其他阶段/事件/间隔待验；素材/有声/单结论不验整局。
新会话list_references的savedAudioWindows地址用view:"audio_windows"/referenceId发现保存窗口，不解码/HTTP/提交；复制read至view:"audio_observations"+audioObservation:{jobId}读全原索引/时间、unknown/归一化。两页按实际nextOffset与inventorySha256续页；变化从0重读。v1只核原片/保存清单，临时WAV已删、无原PTS；v2/v3核封存PCM，用audio_timeline+audioObservation:{jobId,observationIndex}映射。历史观测不授予实录/验收。
list_references用view:"audio_timeline"/referenceId读全采样/建议，duration/请求范围不证覆盖。同源码实录逐段对齐、至多12秒；view:"audio_fidelity"分页核missingIntervals/sampleRate/原jobId，修差异/uncertain再验。全通过才用audioAssessmentRef作complete_goal的audio-assessment；宿主两处GET重核原片/捕获/源码/用户修订/原job。
断续PTS用timelineView:"segments"沿nextOffset取selections，复制至analyze_reference.audioWindow或inspect_playtest_capture.referenceAudio.window。native绑回执SHA/PTS端点/帧序firstSample，可短于0.1秒，勿扩张/补静音/删重叠。audio_fidelity.frameOrderCoverage须全帧序/父PCM，PTS并集不替代漏听。
audioSampleWhen跨阶段至多30秒；audioClipId+audioWindow:{startSample,endSample}选父相对24kHz整数区间，end排他/至多288000采样。audio父清单，audioWindow.actual提交片；相邻窗留WAV/WebM/清单/offset，勿重采/拼录；outputContinuity核父身份/空隙/顺序，覆盖不证事件对应/连续保真。
省略maxSteps无截止；实验限时/步，Goal继续。复用/释放本会话闲置预览，勿关他人/试玩窗口。留源码/图/日志，交接覆盖/失败/未知，勿改玩法/代主目标完成。
