---
name: game-player-testing
description: "验证真实输入与同源音画，保留试玩证据。"
---

# 游戏实际试玩
run_browser_playtest/run_godot_playtest由System One选动作；禁改变量/模型脚本/伪通关/重启同版。
通过read_playtest_log(view:"recipe")取配方/SHA。改后inspect_godot_integration或start_game_preview取源码SHA；原试玩工具传replayOf/expectedSourceSha256/expectedRecipeSha256。浏览器原点击/文本/选项/物理键/持续时间/滚动/等待，不再决策/填字；Godot原键/帧/60帧等待；保留断言/停点/视口。改输入/早停/耗尽失败，不补等待/松断言；持续时间不证墙钟；新源验音画。
浏览器actionRules+stopWhen按actionId/when/状态输入，未变等。阶段+前置计数/整局结算停，ever验过程；未知交System One。startRuleGap/stageRuleGap同次补齐，留旧规则/输入；waitForInitialRule/waitForStageRule不松门槛。
验阶段/选择效果/失败/重开/保存恢复；构筑核累计/跨阶段保留/新Build影响后续战。单断言/计数不验整款。
actions按sourceSHA核阶段/构筑/输入/观测/断言/截图ID/SHA/时间；自报辅助。核时钟/显示/合法输入，相邻帧核root/时序；单帧/计数不证流畅。
inspect_playtest_capture(captureKind:"pixels"/captureId)读图；省略/final最终，capture-N/stop/target:<id>指定帧，缺失不回退。inspect_reference_frame复制frameSelection，概览省略windowIntentId。analyze_attachment(assetId/view:"pixels")读附件。JPEG/SHA原参复读，不猜；文本模型读独立观察。
videoSample按seconds/when阶段输入/停点≤30秒/3段；videoCapture.samples留WebM/源/宿主钟/PTS，核起止/缺段/空隙，秒数不证覆盖。includeAudio:true同次采音；audiovisual+timelineView:video/audio核间隙/重叠，同容器不证同步/保真。
Godot visible:true+viewport隔离MovieWriter录AVI/混音，nativeMedia全PTS/PCM/24kHz mono。绘后captures/nativeCaptureReceipt绑JPEG；captureTargets≤六组即时all，禁正afterMs/beforeActionId。stagePairs/pairs同阶段；旧驱动/headless无过程像素。1280×720/≤1920×1080；失败/取消/截断留部分，不换图/改源；60fps不证实时。
Godot音画定位：audiovisual/native-video+timelineView:"audio"/"video"沿nextOffset读AVI/混音/输入/绘制。audioClips/modelRanges为父采样。audioClipId+audioObservation:{jobId,observationIndex}仅GET本会话原job；原observations选索引：actual-audio回实录/reference-audio回仍选原片。浏览器原videoClipId；留独立时钟/原回复/normalizationNotes；点/区间排除窗末，错证/无时间/unknown不补事实，量化不证精度/同一。
video+videoWindow配referenceVideo:{referenceId,window}同角色/阶段/动作；analyze_reference(vision+videoWindow)。窗startSeconds/durationSeconds/fps:5，≤12秒；无声/离散帧。
仅videoReview:"motion"+videoMotionReview审身份/身体/武器/VFX/root/相位/correction。perception-result-inbox-v1按read.parameters.jobId用get_perception_result，原归档沿nextOffset读全；matches_current仅原样本/different_source仅历史诊断。unknown/省略不代表未提交，查原job不重提/换窗。matched仅sampled-visible-phases-only；遮挡/漏采/无时间/同步未知，不授权限/Goal完成。
videoObservation:{jobId,observationIndex}：原片list_references(video_observation/referenceId)，作品audiovisual(timelineView:video/原videoClipId)。nextOffset读PTS，Godot附JPEG块SHA/位置；不选最近帧，无时间unmapped，帧间/同步未知。
同次作品原job选actual-video/actual-audio；audiovisual的eventPair:{video:{jobId,observationIndex},audio:{jobId,observationIndex},audioClipId}禁混timelineView。GET读全mappingPages/描述/未知/分段；mappedDeltaRangeSeconds为坐标外界，正数音频较晚，不证同一/起点/延迟/同步/修复；跨零不验收。
四侧按双视频/双音轨原描述/evidenceId选索引；仅playtestId/captureKind:"audiovisual"/videoClipId/eventEvidence:{referenceId,video,audio,audioClipId}，video/audio各{jobId,actualObservationIndex,referenceObservationIndex}。同源码/父/仍选原片，两GET不解码/重提；read_tool_result沿nextOffset读全mappingPages/原文/unknown/归一化。mapped不证对应/起点/对齐/同步，不验收；独立时钟不能直接相减。核身份/触发/先后依据/未知，近时/同词不证同事件。无关/未知起点不推延迟；事件/当前调度源码SHA支持才修，原输入复验后新四侧观察；旧源不验新源。
实录/音频理解验声，AudioContext running/计数/参考BGM不证发声。audioSampleWhen后续阶段、声后停；audioClipId+referenceAudio配同阶段，缺段未知。
audioReview:"fidelity"比music/effects/speech/mix/timing，修差异/留uncertain，原jobId回读；普通观察不提升。faithful仅两完整窗，其余待验；不验整局。
list_references的savedAudioWindows→audio_windows/referenceId，无解码/HTTP/提交；复制read.parameters→audio_observations读全索引/时间/unknown/归一化，nextOffset/inventorySha256续页，变化重读0。v1缺WAV/PTS，v2/v3核PCM/audio_timeline；历史不验收。
audio_timeline/referenceId读全采样，duration/请求不证覆盖。同源实录逐段≤12秒；audio_fidelity核missingIntervals/sampleRate/原jobId，修差异/uncertain复验。全通过交audioAssessmentRef/audio-assessment；宿主两处GET核原片/捕获/源码/修订/job。
音轨阶段用action:assess、target:{kind:audio,scope:whole-game,sourceVersion,referenceId,referenceVersion}、expectedEvidence:[{kind:audio-assessment}]；版本取当前宿主原值。宿主固定调度audio_fidelity首原页；按nextOffset续页/回读归档，缺口或未知保持in_progress。说明改写不重读同一原件；新双音轨原任务/原GET状态才重核。completed省略ref时仅可从本Goal已实际收到、源码/参考匹配的完整原生状态推断原audioAssessmentRef地址；新缺口或受损页不能借旧成功。阶段仍须宿主GET原任务和回读媒体复核，通过后才释放dependsOn；音轨覆盖不证全游戏、事件身份或同步。
断续PTS沿segments/nextOffset取selections，复制到原片audioWindow或实录referenceAudio.window。native绑回执SHA/PTS/帧序firstSample，可<0.1秒，不扩张/补静音/删重叠。audio_fidelity.frameOrderCoverage须全帧序/父PCM，PTS并集不替代漏听。
audioSampleWhen跨阶段≤30秒；audioClipId+audioWindow:{startSample,endSample}为父相对24kHz整数，end排他/≤288000。audioWindow.actual提交片；相邻窗留WAV/WebM/父清单/offset，勿重采/拼录；outputContinuity核父/空隙/顺序，覆盖不证事件/连续保真。
maxSteps省略无截止；实验后Goal继续。释放本会话闲置预览，勿关他人/试玩；留源/图/日志/覆盖/失败/未知，禁改玩法/代主完成。
