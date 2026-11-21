---
name: game-player-testing
description: "验证真实输入与同源音画，保留试玩证据。"
---

# 游戏实际试玩
run_browser_playtest/run_godot_playtest由System One选动作；禁改变量/脚本/伪通关/重启同版。
read_playtest_log(view:"recipe")取配方/SHA，inspect_godot_integration/start_game_preview取新SHA；原工具replayOf/expectedSourceSha256/expectedRecipeSha256。原输入/断言/停点/视口不改，Godot含60帧等待；禁决策/补等待/松断言，早停/耗尽失败，时长不证墙钟，新源验音画。
actionRules+stopWhen按actionId/when/状态输入，未变等；阶段+前置/整局结算停，ever验过程，未知交System One。startRuleGap/stageRuleGap同次补齐留原规则；waitForInitialRule/waitForStageRule不松门槛。
验阶段/选择/失败/重开/存档恢复/构筑累计及跨阶段后果；单断言/计数不验整款。
日志view:"actions"核sourceSHA/阶段/输入/观测/断言/截图ID/SHA/时间；view:"state"的stateSelection.kind选stop/prerequisite/assertion(index0–11)/capture-target(id)，snapshot/nextOffset读全。自报辅助，失败/缺档unknown；相邻帧核时钟/root/时序/显示，单帧不证流畅。
inspect_playtest_capture(captureKind:"pixels"/captureId)省略/final最终，capture-N/stop/target:<id>指定帧，缺失不回退。inspect_reference_frame复制frameSelection，概览省略windowIntentId；analyze_attachment(assetId/view:"pixels")读附件。原SHA复读，文本模型读观察。
videoSample按seconds/when采阶段≤30秒/3段；samples留WebM/源/宿主钟/PTS，核缺段/空隙不以秒数证覆盖。includeAudio:true同采，audiovisual+timelineView:video/audio核间隙/重叠，同容器不证同步/保真。
Godot visible:true+viewport隔离MovieWriter录AVI/混音；nativeMedia全PTS/PCM/24kHz mono，nativeCaptureReceipt绘后JPEG。captureTargets≤六组即时all，禁正afterMs/beforeActionId；stagePairs/pairs同阶段。旧驱动/headless无过程像素；≤1920×1080，失败/取消/截断留部分，禁换图/改源，60fps不证实时。
audiovisual/native-video用timelineView:"audio"/"video"+nextOffset核音画/输入；audioClips/modelRanges父采样。audioClipId+audioObservation:{jobId,observationIndex}仅GET本会话原job；原observations选索引：actual-audio回实录/reference-audio回仍选原片。留独立时钟/原回复/normalizationNotes，排除窗末；错证/无时间/unknown不补事实，量化不证精度/同一。
双视频同角色/阶段/动作：videoWindow配referenceVideo或analyze_reference(vision)；startSeconds/durationSeconds/fps:5，≤12秒，无声离散帧。
videoReview:"motion"+videoMotionReview审身份/身体/武器/VFX/root/相位/correction。perception-result-inbox-v1：read.parameters.jobId→get_perception_result+nextOffset；matches_current原样本/different_source历史。unknown/省略不代表未提交，查原job禁重提/换窗。matched仅sampled-visible-phases-only，遮挡/漏采/无时间/同步未知，无权限/Goal完成。
videoObservation按原job索引回list_references(video_observation/referenceId)或作品audiovisual(videoClipId)；nextOffset核PTS/GodotJPEG块SHA/位置，禁最近帧，无时间unmapped，帧间/同步未知。
eventPair按同次原job的actual-video/actual-audio索引配audioClipId，仅audiovisual，禁混timelineView；GET读全mappingPages/描述/未知/分段。mappedDeltaRangeSeconds仅坐标外界，正数音频晚；不证同一/起点/延迟/同步/修复，跨零不验收。
四侧双视频/双轨原描述/evidenceId选索引；audiovisual的eventEvidence:{referenceId,video,audio,audioClipId}，video/audio各{jobId,actualObservationIndex,referenceObservationIndex}。同源/父/原片，两GET禁解码/重提；read_tool_result+nextOffset读全mappingPages/原文/unknown/归一化。mapped不证对应/起点/同步，独立时钟不能直接相减；近时/同词不证同事件，未知起点不推延迟。核身份/触发/先后，事件/调度SHA支持才修，原输入复验+新四侧观察。
实录/音频理解验声，AudioContext/计数/参考BGM不证发声；audioSampleWhen后续阶段声后停，audioClipId+referenceAudio同阶段，缺段未知。
audioReview:"fidelity"核music/effects/speech/mix/timing，差异/uncertain复验原jobId；普通观察不提升，faithful仅两完整窗不验整局。
savedAudioWindows→list_references(audio_windows/referenceId)，禁解码/HTTP/提交；read.parameters→audio_observations+nextOffset/inventorySha256读全索引/时间/unknown/归一化，变化重读0；v1缺WAV/PTS，v2/v3核PCM；历史不验收。
audio_timeline/referenceId读全，duration/请求不证覆盖；同源实录逐段≤12秒。audio_fidelity核missingIntervals/sampleRate/原jobId，差异/uncertain复验；通过交audioAssessmentRef/audio-assessment，宿主两GET核原片/捕获/源码/修订/job。
音轨阶段action:assess，target:{kind:audio,scope:whole-game,sourceVersion,referenceId,referenceVersion}，expectedEvidence:[{kind:audio-assessment}]。宿主版本/audio_fidelity首原页+nextOffset归档；缺口/未知in_progress。仅新双轨原任务/GET重核，改说明不重读；completed缺ref只从本Goal已收且源码/参考匹配完整原状态推断audioAssessmentRef，禁损页/缺口借旧成功。宿主GET任务+媒体复核才释放dependsOn，覆盖不证全游戏/事件/同步。
断续PTS的segments/nextOffset→selections复制到audioWindow/referenceAudio.window；native绑回执SHA/PTS/帧序firstSample，可<0.1秒，禁扩张/补静音/删重叠。frameOrderCoverage须全帧序/父PCM，PTS并集不替代漏听。
audioSampleWhen跨阶段≤30秒；audioClipId+audioWindow:{startSample,endSample}父相对24kHz整数，end排他/≤288000；audioWindow.actual提交片。相邻窗留WAV/WebM/父清单/offset禁重采/拼录；outputContinuity核父/空隙/顺序，覆盖不证事件/连续保真。
maxSteps省略无截止，Goal继续；留源/图/日志/覆盖/失败/未知，仅关本会话闲置预览，禁改玩法/代主完成。
