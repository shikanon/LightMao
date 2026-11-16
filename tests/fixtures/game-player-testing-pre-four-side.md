---
name: game-player-testing
description: "验证真实输入与同源音画，保留试玩证据。"
---

# 游戏实际试玩
run_browser_playtest或run_godot_playtest由System One选动作；禁改变量/模型脚本/伪通关/重启同版。
Godot通过后read_playtest_log以view:"recipe"取配方。改后inspect_godot_integration取SHA；run_godot_playtest传replayOf/expectedSourceSha256复验原键/帧/60帧等待/断言/停点/视口；仅改maxDurationSeconds。改键/帧、早停/耗尽失败，不补等待/松断言；状态/视听另验。
浏览器actionRules+stopWhen按actionId/when/状态输入，未变等观察。阶段+前置计数/整局结算停，ever验过程；未知交System One。startRuleGap/stageRuleGap同次补齐，留阶段/旧规则/输入；过渡waitForInitialRule/waitForStageRule，不松门槛。
覆盖阶段/选择效果/失败/重开/保存恢复；构筑核累计/阶段保留/局中新Build影响后续战，其余按本规则。单断言/计数不验整款。
actions读同sourceSHA阶段/构筑/输入/观测/断言/截图ID/SHA/时间，子Agent结论/自报仅辅助；核时钟/显示/合法输入；相邻帧/录像核root/时序，单帧/SHA/计数不证流畅。
inspect_playtest_capture以playtestId/captureKind:"pixels"/captureId读图；省略/final最终，capture-N/stop/target:<id>精确帧，缺失不回退。inspect_reference_frame复制frameSelection读原帧，概览省略windowIntentId，不猜/导出。analyze_attachment以assetId/view:"pixels"看附件。两JPEG/源SHA，原参复读；文本模型读独立观察。
浏览器videoSample以seconds/when按阶段输入/停点≤30秒/3段；videoCapture.samples留WebM/源/宿主钟/PTS，核起止/缺段/空隙，fps/秒数不证覆盖。videoSample.includeAudio:true同次采音；audiovisual+timelineView:video/audio分页审视听/间隙/重叠，同容器不证同步/保真。
Godot visible:true+viewport隔离MovieWriter录AVI/混音；nativeMedia全PTS/PCM，模型24kHz mono。绘后captures/nativeCaptureReceipt绑JPEG；captureTargets≤六组即时all，禁正afterMs/beforeActionId。stagePairs/pairs同阶段；stop/target:<id>读图，旧驱动/headless无过程像素。1280×720/上限1920×1080，不改源；失败/取消/截断留部分/不可用，不换图；60fps不证实时。
Godot音画定位：以audiovisual/native-video与timelineView:"audio"/"video"读AVI/混音/输入/绘制，offset/limit沿nextOffset。audioClips/modelRanges：30秒24kHz父采样。audioClipId+audioObservation:{jobId,observationIndex}仅GET本会话原job；原observations选索引：actual-audio回实录/reference-audio回仍选原片。浏览器原videoClipId；留独立时钟/原回复/normalizationNotes；点/区间排除窗末，错证/无时间/unknown不补事实，量化不证精度/事件同一。
录像video+videoWindow:{startSeconds,durationSeconds,fps:5}；原片analyze_reference(vision+videoWindow)，referenceVideo:{referenceId,window}配同角色/阶段/动作。≤12秒/5fps，独立时钟/帧谱系，无声/采样。
仅videoReview:"motion"+videoMotionReview审身份/身体/武器/VFX/root/相位/correction。perception-result-inbox-v1按read.parameters.jobId用get_perception_result回读，read_tool_result沿nextOffset读全时序；matches_current仅原样本/different_source仅历史诊断。unknown/省略不代表未提交，查原job不重提/换窗。matched仅sampled-visible-phases-only；遮挡/漏采/无时间/同步未知，不授权限/Goal完成。修后当前SHA/输入复验。
videoObservation:{jobId,observationIndex}：原片list_references的video_observation/referenceId，作品audiovisual+timelineView:video/原videoClipId；GET/时钟/端点同上。nextOffset读全PTS，Godot附JPEG块SHA/位置；不选最近帧，无时间unmapped，帧间动作/同步未知。
原job按描述选actual-video/actual-audio；audiovisual的eventPair:{video:{jobId,observationIndex},audio:{jobId,observationIndex},audioClipId}，禁混timelineView。同版/父GET；读全mappingPages/描述/未知/分段。mappedDeltaRangeSeconds是坐标外界，正数音频较晚，不证同一/起点/延迟/同步/修复。核独立事件/调度源码SHA再改；start_game_preview取SHA，浏览器replayOf+expectedSourceSha256或Godot原配方复验，另审音画；跨零不验收。
实录+音频理解验声音，AudioContext running/计数/参考BGM不证发声。audioSampleWhen后续阶段、声后停，核起止；audioClipId+referenceAudio对同阶段音轨/事件，缺段未知。
audioReview:"fidelity"比music/effects/speech/mix/timing；修差异/留uncertain，原jobId回读，普通观察不提升。faithful仅两完整窗，其余阶段/事件/间隔待验；素材/有声/单结论不验整局。
list_references的savedAudioWindows→audio_windows/referenceId，无解码/HTTP/提交；复制read→audio_observations+audioObservation:{jobId}读全索引/时间/unknown/归一化，nextOffset/inventorySha256续页，变化重读0。v1原片/清单，WAV已删/无PTS；v2/v3核PCM，用audio_timeline/观察索引映射；历史不证实录/验收。
list_references以audio_timeline/referenceId读全采样/建议，duration/请求不证覆盖。同源实录逐段对齐≤12秒；audio_fidelity分页核missingIntervals/sampleRate/原jobId，修差异/uncertain复验。全通过才用audioAssessmentRef作complete_goal的audio-assessment；宿主两处GET重核原片/捕获/源码/用户修订/job。
断续PTS沿segments/nextOffset取selections→analyze_reference.audioWindow或inspect_playtest_capture.referenceAudio.window。native绑回执SHA/PTS/帧序firstSample，可<0.1秒，不扩张/补静音/删重叠。audio_fidelity.frameOrderCoverage须全帧序/父PCM，PTS并集不替代漏听。
audioSampleWhen跨阶段≤30秒；audioClipId+audioWindow:{startSample,endSample}为父相对24kHz整数，end排他/≤288000采样。audio父清单/audioWindow.actual提交片；相邻窗留WAV/WebM/清单/offset，勿重采/拼录；outputContinuity核父身份/空隙/顺序，覆盖不证事件/连续保真。
省略maxSteps无截止；实验限时/步，Goal继续。复用/释放本会话闲置预览，勿关他人/试玩。留源/图/日志/覆盖/失败/未知，禁改玩法/代主目标完成。
