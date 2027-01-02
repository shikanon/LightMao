import { taskDetails } from './tool-feedback.ts';
import { Type } from 'typebox';
import { previewSourceReceipt } from './preview-diagnostic-source.ts';
import {
  maxPlaytestCaptureTargets,
  playtestCaptureTargetIdPattern,
} from './assessment-sampling.ts';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { PlaytestJob, PlaytestMotionProbe } from '../../packages/shared/types.ts';
import {
  captureTargetsInput,
  PlaytestNotStarted,
  playtestDurationInput,
  playtestVideoSampleInput,
  playtestRuntimeSummary,
  playtestStartFailure,
  type PlaytestService,
  type ReplayBuild,
  type NativeReplayBuild,
} from './playtests.ts';
import { playtestCondition, playtestFieldPattern } from './playtest-conditions.ts';
import { placementAtlas, playtestAssetPlacement } from './playtest-asset-placement.ts';
import { playtestResourcePath } from './playtest-resources.ts';
import { motionProbeInput } from './playtest-motion.ts';
import { originalPlaytestStateSelection } from './playtest-original-state.ts';
import type { PlaytestExecutionContext } from './playtest-execution-boundary.ts';
import { functionalSliceCheckSelection } from './game-functional-slice-evidence.ts';
import { functionalSliceReaderFailure } from './game-functional-slice-refusal.ts';
const replayInput = z
  .object({
    replayOf: z.uuid(),
    expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    expectedRecipeSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    maxDurationSeconds: playtestDurationInput.optional(),
    captureTargets: captureTargetsInput.optional(),
    audioSampleSeconds: z.number().int().min(0).max(30).optional(),
    audioSampleWhen: z.array(playtestCondition).min(1).max(12).optional(),
    videoSample: playtestVideoSampleInput.optional(),
    motionProbe: motionProbeInput.optional(),
  })
  .strict();
const nativeReplayInput = z.object({
  replayOf: z.uuid(),
  expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  expectedRecipeSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  maxDurationSeconds: playtestDurationInput.optional(),
}).strict();
const conditionParameters = {
  field: Type.String({
    pattern: playtestFieldPattern,
    description: '相对于已观测state的路径，例如phase、player.hp、units.0.hp、lineup.3；数字为当前数组下标。按实际观测的身份/顺序选下标，顺序可能变化时同时守卫units.0.id；不支持表达式、负数或前导零下标。value:null检查实际空槽，缺项不匹配。',
  }),
  op: Type.Union(['eq', 'ne', 'gte', 'lte', 'truthy'].map((op) => Type.Literal(op))),
  value: Type.Optional(
    Type.Union([Type.String({ maxLength: 300 }), Type.Number(), Type.Boolean(), Type.Null()]),
  ),
};
const timingParameter = Type.Optional(
  Type.Union([Type.Literal('final'), Type.Literal('ever')], {
    description: 'final 检查终态，ever 保留真实过程中首次满足的观测。跨阶段历史条件用 ever。',
  }),
);
const stopWhenParameters = (maxHold: number) =>
  Type.Optional(
    Type.Object(
      {
        all: Type.Array(Type.Object(conditionParameters, { additionalProperties: false }), {
          minItems: 1,
          maxItems: 12,
          description:
            '全部条件必须在同一条当前观测同时满足。用 after 要求先经过指定阶段，用 timing=ever 的断言验证已结束阶段的状态。',
        }),
        after: Type.Optional(
          Type.Array(Type.Object(conditionParameters, { additionalProperties: false }), {
            minItems: 1,
            maxItems: 12,
            description:
              '前置条件必须在同一条更早的观测同时满足。例如先在 after 观测 result=win，再等 all 的 phase=lineup，初始阵容不会提前触发停点。',
          }),
        ),
        holdMs: Type.Optional(Type.Integer({ minimum: 0, maximum: maxHold })),
      },
      { additionalProperties: false },
    ),
  );
export function createPlaytestTools(options: {
  service: PlaytestService;
  owner: string;
  project: string;
  session: string;
  run: string;
  token: string;
  allowed: string[];
  runs: Set<string>;
  authorize: () => Promise<void>;
  authorizeGodot: () => Promise<void>;
  onQualityGap?: () => void;
  executionContext?: PlaytestExecutionContext;
  defaultViewport?: { width: number; height: number };
  defaultMotionProbe?: (expectedSourceSha256?: string) => PlaytestMotionProbe | undefined;
}): AgentTool[] {
  const result = (value: unknown, failed = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    details: taskDetails(value,failed),
  });
  const checkedResult = (final: PlaytestJob, value: unknown) => {
    const reply = result(value, final.status !== 'passed');
    // Only a finished playtest with real input and explicit assertions can
    // support a method trial. Opening the preview is not a quality check.
    if (!final.completionReason || !final.sourceSha256 || !(final.inputActions > 0) ||
        !final.assertions?.length || final.executionBoundary?.status === 'unknown') return reply;
    const passed = final.status === 'passed' && final.assertions.every(a => a.passed === true);
    const failed = final.status === 'failed' && final.assertions.some(a => a.passed === false);
    if (!passed && !failed) return reply;
    if (failed) options.onQualityGap?.();
    return { ...reply, details: { ...reply.details,
      playtest: { id: final.id, sourceSha256: final.sourceSha256, status: final.status } } };
  };
  const tools: AgentTool[] = [
    {
      name: 'start_game_preview',
      label: '打开可玩作品预览',
      executionMode: 'sequential',
      description:
        '为当前会话HTML游戏打开独立来源预览；同入口和真实源码SHA复用，源码变化只替换本会话同入口闲置预览，不关闭实际试玩中的窗口。资源占用先list_game_previews，非游戏代码失败。限定工程副本和本地资源，不允许外部网络或Node。返回15分钟有效URL。页面应自包含，不依赖CDN。',
      parameters: Type.Object({ entry: Type.Optional(Type.String({ maxLength: 300 })) }),
      execute: async (callId, raw, signal) => {
        try {
          const args = z
            .object({ entry: z.string().default('index.html') })
            .strict()
            .parse(raw);
          const observedAt = new Date().toISOString();
          const preview = await options.service.createPreview(
            options.owner,
            options.project,
            args.entry,
            options.authorize,
            signal,
            { sessionId: options.session, runId: options.run, purpose: 'agent' },
          );
          return {
            ...result(preview),
            details: { previewSource: previewSourceReceipt({
              ownerId: options.owner, projectId: options.project,
              sessionId: options.session, runId: options.run,
            }, callId, raw, preview, observedAt) },
          };
        } catch (e) {
          return result(playtestStartFailure(e), true);
        }
      },
    },
    {
      name: 'list_game_previews',
      label: '查看本会话作品预览',
      description:
        '只读列出当前项目/会话的预览、真实sourceSHA、busy/canClose和资源用量。不会关闭其他会话或重放试玩；资源占用不是游戏代码错误。',
      parameters: Type.Object({ includeInactive: Type.Optional(Type.Boolean()) }),
      execute: async (_, raw, signal) => {
        try {
          signal?.throwIfAborted();
          await options.authorize();
          const args = z
            .object({ includeInactive: z.boolean().default(false) })
            .strict()
            .parse(raw);
          return result({
            previews: options.service.listPreviews(
              options.owner,
              options.project,
              options.session,
              args.includeInactive,
            ),
            resource: options.service.previewResources(
              options.owner,
              options.project,
              options.session,
            ),
            note: '仅列当前会话；关闭闲置预览只释放服务器，不删除历史源码、截图或日志。',
          });
        } catch (error) {
          return result(playtestStartFailure(error), true);
        }
      },
    },
    {
      name: 'close_game_preview',
      label: '关闭本会话闲置预览',
      executionMode: 'sequential',
      description:
        '只关闭当前项目/会话的指定闲置previewId；正在实际试玩或准备中的预览拒绝关闭，其他会话/owner资源不能关闭。保留历史截图、日志和源码版本；run_browser_playtest会自动复用/管理自身预览。',
      parameters: Type.Object({ previewId: Type.String() }),
      execute: async (_, raw, signal) => {
        try {
          signal?.throwIfAborted();
          await options.authorize();
          const args = z.object({ previewId: z.uuid() }).strict().parse(raw);
          return result(
            await options.service.closePreview(options.owner, args.previewId, {
              projectId: options.project,
              sessionId: options.session,
            }),
          );
        } catch (error) {
          return result(playtestStartFailure(error), true);
        }
      },
    },
    {
      name: 'run_browser_playtest',
      label: '真实浏览器试玩',
      executionMode: 'sequential',
      prepareArguments: (raw: unknown) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.hasOwn(raw, 'motionProbe'))
          return raw;
        const { expectedSourceSha256 } = raw as { expectedSourceSha256?: unknown };
        const probe = options.defaultMotionProbe?.(
          typeof expectedSourceSha256 === 'string' ? expectedSourceSha256 : undefined,
        );
        return probe ? { ...raw, motionProbe: probe } : raw;
      },
      description:
        '连续画面用videoSample:{seconds:1~30,when?:条件数组}捕获最多3段本窗口真实视频，when全部满足才开启、离开时收取。原始WebM及全部解码PTS保留在videoCapture.samples，captureKind:video可以选片段并送视觉模型。默认录像不含声音；与独立audioCapture有各自宿主时钟，不证明同步。' +
        '要对照同一次事件的音画，传videoSample.includeAudio:true；同一受控WebContents的画面和混音由一个MediaRecorder写入同一WebM，总容器仍至多4MiB/30秒，原音轨PCM/PTS保留，audioCapture.samples为同父24kHz衍生。不再启动独立采音，不能混用audioSampleWhen或不同audioSampleSeconds。用inspect_playtest_capture的captureKind:audiovisual只读分页原始视频PTS/音频帧与模型采样映射，再分别video/audio审阅事件；同容器不证明语义同步。' +
        '修复后的复验优先传{replayOf:本会话已封存通过的试玩ID,expectedSourceSha256:当前完整源码SHA,expectedRecipeSha256?:原配方SHA}。read_playtest_log(view:recipe)回读实际命令配方。按原点击坐标、文本、选项、物理键和持续时间、滚动、固定等待的顺序和次数执行；输入前仍核对当前控件，不重新选规则或调用决策/填字模型。定义不符、提前停点、命令耗尽就失败，不追加输入。旧档无命令配方时拒绝；旧规则参数只用于诊断。复用原断言、停点、入口和视口，可另传maxDurationSeconds（30~900秒）、captureTargets、audioSampleSeconds、audioSampleWhen、videoSample、motionProbe。命令持续时间相同不证明墙钟间隔、画面、动作或声音相同。工程SHA变化时不会启动。普通试玩填写goal和assertions。短促动画传本版本的motionProbe:{manifestPath,manifestSha256}，用read_playtest_log的asset-motion视图回读真实图集帧、单帧文件和时序；与截图分开取证。' +
        '在独立Electron渲染器中用Jev式动态操作/目标决策自动试玩本地HTML游戏。已知玩法可用actionRules和stopWhen复测。规则when匹配已观察字段，只执行当前已观察actionId的点击或按键，同一守卫状态只执行一次。未传actionRules时由方舟System One选择操作和目标，TYPE_TEXT由独立文本模型填写。执行前核对真实节点、版本、遮挡，不执行模型脚本或selector。Canvas游戏应在<script type="application/json" data-lightmao-playtest>维护{state:{score,phase,...},actions:[{id,label,key,holdMs}]}，key支持A–Z、0–9、UP/DOWN/LEFT/RIGHT/SPACE/ENTER/ESCAPE/SHIFT，holdMs20~500；输入使用真实游戏键盘事件。也支持在唯一可见的Canvas data-lightmao-playtest属性中发布相同对象或带actions的平铺状态，须在每次阶段变化时更新。Canvas按键或纯画布界面用当前实际截图辅助决策，read_playtest_log可查帧编号。若按键后截图已切换、game_state仍旧，检查是否在状态变化时更新data-lightmao-playtest，再用新源码复验。传至少一项有意义断言，例如score>=1、phase=won；结果直接给lastObservedState、每项assertion.observed和runtimeSummary。浏览器直接观测图片尺寸/溢出、2D画布小样本、视频与时间进展；可选<script type="application/json" data-lightmao-diagnostics>提供有界entities/buildStats/clocks诊断，单独标game-declared-untrusted，不能自报通过。已有bootError字符串会作为同版不可信启动线索保留，失败本地HTTP路径只证明响应失败；按完整路径检查源码，修改后重新试玩，归档回读不更新旧版本。诊断只提示问题，技术通过不代表高可玩性。省略maxSteps不设固定步数截止；可显式指定正整数用于短实验。maxDurationSeconds设单次实验30~900秒，默认180秒，时长到达只返回最后实际证据/未完成，不会终止主Goal。默认每段12秒、最多3段真实游戏输出采音，按观测阶段变化或窗口结束切段，音轨另存到audioCapture.samples；audioSampleSeconds可设0关闭或1~30秒，每段/总媒体有界但不限制Goal。主机外放仍静音，音轨有字节不等于音质合格；用inspect_playtest_capture的captureKind:audio理解实际音轨。阶段标签仅用于定位，不能证明实际音频内容。结果未知不自动重复输入。断言timing省略或final只验最终观测；ever只锁存实际过程中首次满足的原生观测证据，不能由最终值倒推。stopWhen.all使用同一组field/op/value安全比较，宿主命中就停止后续决策和输入并保存stopEvidence；模型DONE不能代替指定停点。游戏自报状态仅game-declared-untrusted，阶段匹配不是视觉验收；用inspect_playtest_capture的captureId:"stop"查看匹配帧，省略仍是final。浏览器holdMs可设0~5000毫秒，仅无输入观测，不冻结游戏；驻留抽样中条件失效就失败，不谎报稳定命中。',
      parameters: Type.Object({
        replayOf: Type.Optional(
          Type.String({
            format: 'uuid',
            description: '本会话已通过的规则试玩ID。复用原配方，无需重写动作或断言。',
          }),
        ),
        expectedSourceSha256: Type.Optional(
          Type.String({
            pattern: '^[a-f0-9]{64}$',
            description: '来自当前预览回执的完整工程SHA；replayOf必填，普通首次试玩也可绑定。源码已变化时不启动。',
          }),
        ),
        expectedRecipeSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$',
          description: 'replayOf 时绑定原实际命令配方 SHA；变化就拒绝创建试玩。' })),
        entry: Type.Optional(Type.String()),
        goal: Type.Optional(
          Type.String({ maxLength: 3000, description: '首次或自定义试玩必填。' }),
        ),
        maxSteps: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
        maxDurationSeconds: Type.Optional(Type.Integer({ minimum: 30, maximum: 900 })),
        motionProbe: Type.Optional(Type.Object({
          manifestPath: Type.String({ minLength: 1, maxLength: 400 }),
          manifestSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        }, { additionalProperties: false })),
        audioSampleSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 30 })),
        videoSample: Type.Optional(Type.Object({
          seconds: Type.Integer({ minimum: 1, maximum: 30 }),
          includeAudio: Type.Optional(Type.Boolean()),
          when: Type.Optional(Type.Array(Type.Object(conditionParameters, { additionalProperties: false }), {
            minItems: 1, maxItems: 12,
          })),
        }, { additionalProperties: false })),
        audioSampleWhen: Type.Optional(
          Type.Array(Type.Object(conditionParameters, { additionalProperties: false }), {
            minItems: 1,
            maxItems: 12,
            description:
              '对照音频时按已观测的游戏字段选择采音范围。全部条件满足才开启真实采音，离开范围即收取本段。采样条件不改变试玩动作或停点。省略沿用阶段变化采音。',
          }),
        ),
        captureTargets: Type.Optional(
          Type.Array(
            Type.Object(
              {
                id: Type.String({ pattern: '^' + playtestCaptureTargetIdPattern + '$' }),
                all: Type.Array(Type.Object(conditionParameters, { additionalProperties: false }), {
                  minItems: 1,
                  maxItems: 12,
                }),
                afterMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 })),
                beforeActionId: Type.Optional(Type.String({
                  pattern: '^[\\w:-]{1,120}$',
                  description: '精确匹配配方中的规则actionId。在该输入前先取此目标的真实截图。仅适用于当前同时满足截图条件、会等待玩家输入的阶段。',
                })),
              },
              { additionalProperties: false },
            ),
            {
              minItems: 1,
              maxItems: maxPlaytestCaptureTargets,
              description:
                '整局中最多保留六组命名截图。按已观测字段和值的真实类型填写all，首次匹配时保存。取战斗波次截图须同时匹配已观测的phase和wave。返回observedPhase，阶段仍须看实际截图。afterMs要求条件在多次观测间持续，短暂选技界面省略。若按开始或下一关会离开当前静态阶段，在目标上填beforeActionId（对应规则的actionId），先完成截图再执行该输入；页面继续运行。已有规则试玩可用replayOf覆盖captureTargets。用target:<id>读取。',
            },
          ),
        ),
        stopWhen: stopWhenParameters(5000),
        actionRules: Type.Optional(
          Type.Array(
            Type.Object(
              {
                when: Type.Array(
                  Type.Object(conditionParameters, { additionalProperties: false }),
                  {
                    minItems: 1,
                    maxItems: 12,
                  },
                ),
                actionId: Type.String({
                  pattern: '^[\\w:-]{1,120}$',
                  description:
                    '当前观察到的动作ID。Canvas按键可用声明的ID（例如 pick:0），也可用观测中的完整ID（例如 game:pick:0）。两种写法都必须匹配当前观测。',
                }),
              },
              { additionalProperties: false },
            ),
            {
              minItems: 1,
              maxItems: 32,
              description:
                '规则只执行已观察到的动作，取首条匹配条件。用互斥的阶段或计数区分同阶段的不同输入。开场无覆盖返回startRuleGap，稳定阶段落在编号规则缺口时返回stageRuleGap。输入后观测持续稳定可返回ruleEffectGap，其中shadowedRule指明被首条规则遮蔽的后续可用动作。连续确认输入反复回到同一观测状态时返回循环回执。',
            },
          ),
        ),
        waitForInitialRule: Type.Optional(
          Type.Boolean({
            description:
              '仅规则试玩可用。已知开场会自行进入可操作阶段时设为true，按本次实验时长等待第一条规则。',
          }),
        ),
        waitForStageRule: Type.Optional(
          Type.Boolean({
            description:
              '仅规则试玩可用。已知后续阶段会自动推进或已确认输入有延迟效果时设为true，按本次实验时长等待。',
          }),
        ),
        viewport: Type.Optional(
          Type.Object({
            width: Type.Integer({ minimum: 240, maximum: 1920 }),
            height: Type.Integer({ minimum: 240, maximum: 1920 }),
          }),
        ),
        assertions: Type.Optional(
          Type.Array(
            Type.Object(
              { ...conditionParameters, timing: timingParameter },
              { additionalProperties: false },
            ),
            { minItems: 1, maxItems: 12, description: '首次或自定义试玩必填。' },
          ),
        ),
      }),
      execute: async (id, args, signal) => {
        let startedId: string | undefined;
        try {
          const raw = args as Record<string, unknown>;
          let request: Record<string, unknown> = {
            ...(options.defaultViewport ? { viewport: options.defaultViewport } : {}),
            ...raw,
          };
          let comparison: ReplayBuild | undefined;
          if (Object.hasOwn(raw, 'replayOf')) {
            const { replayOf, expectedSourceSha256, expectedRecipeSha256, ...selection } = replayInput.parse(raw);
            await options.authorize();
            const baseline = options.service.get(options.owner, replayOf);
            if (
              baseline.projectId !== options.project ||
              baseline.sessionId !== options.session ||
              !baseline.runId ||
              (!options.runs.has(baseline.runId) && baseline.runId !== options.run)
            )
              throw new PlaytestNotStarted('PLAYTEST_RECIPE_SCOPE', '浏览器试玩不属于当前会话范围。');
            const recipe = await options.service.browserRecipe(options.owner, replayOf);
            if (!recipe)
              throw new PlaytestNotStarted(
                'PLAYTEST_RECIPE_UNAVAILABLE',
                '历史试玩没有已核验的实际浏览器命令配方。',
              );
            if (expectedRecipeSha256 && expectedRecipeSha256 !== recipe.recipeSha256)
              throw new PlaytestNotStarted('BROWSER_RECIPE_CHANGED', '指定浏览器命令配方 SHA 已变化，未创建试玩。');
            request = { ...recipe.request, ...selection };
            comparison = {
              expectedSourceSha256,
              inputs: { recipe: recipe.original, recipeSha256: recipe.recipeSha256 },
              replay: {
                baselinePlaytestId: replayOf,
                baselineSourceSha256: recipe.sourceSha256,
                change:
                  recipe.sourceSha256 === expectedSourceSha256 ? 'same-source' : 'source-changed',
              },
            };
          } else if (Object.hasOwn(raw, 'expectedRecipeSha256')) {
            throw new PlaytestNotStarted('BROWSER_RECIPE_REQUIRES_REPLAY', 'expectedRecipeSha256 需要 replayOf。');
          } else if (Object.hasOwn(raw, 'expectedSourceSha256')) {
            comparison = {
              expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/).parse(raw.expectedSourceSha256),
            };
            delete request.expectedSourceSha256;
          }
          const job = await options.service.start(
            options.owner,
            options.project,
            options.session,
            { ...request, requestId: options.run + ':' + id },
            options.token,
            options.authorize,
            options.run,
            signal,
            comparison,
            options.executionContext,
          );
          startedId = job.id;
          const final = await options.service.wait(options.owner, job.id, signal);
          return checkedResult(final,
            {
              runtimeSummary: playtestRuntimeSummary(final),
              ...final,
              priorRulePass: options.service.priorRulePass(options.owner, final, options.runs),
              source: final.inputReplay ? 'actual-browser-input-and-verified-recipe' : final.startRuleGap
                ? 'browser-observation-and-action-rules'
                : final.actionRules
                  ? 'actual-browser-input-and-action-rules'
                  : 'actual-browser-input-and-system-one',
              logRef: final.id,
            },
          );
        } catch (e) {
          return result(
            {
              ...playtestStartFailure(e),
              ...(startedId ? { jobId: startedId, outcome: 'unknown' } : {}),
            },
            true,
          );
        }
      },
    },
    {
      name: 'run_godot_playtest',
      label: '使用方舟System One试玩Godot',
      executionMode: 'sequential',
      description:
        '修改后用{replayOf:本会话已通过的Godot试玩ID,expectedSourceSha256:当前完整源码SHA}复验原输入；可额外设maxDurationSeconds，其他目标、断言、停点、视口沿用原配方。用read_playtest_log({jobId,view:"recipe"})核验原配方。复验按实际完成的原生按键ID、物理键、持续帧和固定等待顺序逐项执行，不调用新决策模型。当前动作定义不符、提前停点或流程耗尽就失败，不补输入、不改断言；失败原件保留。固定输入仍不证明相同画面、动作或声音。' +
        '可传expectedSourceSha256绑定inspect_godot_integration的完整sourceSnapshotSha256；实际隔离快照版本不符时不会启动导入、主场景或输入，失败回执保留实际快照SHA。原请求不自动重放，先读取当前版本再决定。' +
        'visible:true同时启动宿主固定MovieWriter：同一原始AVI保存画面与真实混音，最多3600帧/60秒、64MiB，viewport可设宽高240~1920且总像素至多1920×1080。新驱动在完成绘制后观察，从原AVI直接保留对应JPEG；captures.nativeFrame给出原影片身份、观测与帧编号/PTS。captureTargets最多六组即时all条件，用target:<id>读取；正数afterMs和beforeActionId不支持。stop和ever的已保留观测绑定过程截图，缺失不退回final；旧驱动和headless没有该阶段画面。evaluate_game_visuals的stagePairs或pairs可选择这些同源码实景，阶段标签仍是游戏自报。nativeMedia返回封存状态、native-video和audioSamples；失败、取消或超限不会封存成功。inspect_playtest_capture用captureKind:video、videoClipId:"native-video"及videoWindow选固定引擎PTS；captureKind:audio从nativeMedia.audioSamples选audioClipId，并用audioWindow选24kHz整数样本。原始混音保留声道/采样率，模型音轨另转单声道24kHz。固定引擎时间不是墙钟录像或实时性能；同一容器不证明事件音画同步。' +
        '自动战斗、过场或没有可用按键时，决策器可选宿主WAIT：不发送输入，实际推进60个固定引擎帧再观察。无需为等待添加假按键或延长按键。等待计入原有64条驱动命令、3600帧及实验时长预算，不计为真实输入；仍须实际操作并满足断言。' +
        '在已授权Godot的隔离工程副本中保持真实主场景，用方舟System One选择观察到的按键、实际推进引擎帧并验证状态；不是DOM浏览器点击。主场景根节点需提供lightmao_observe()->Dictionary（真实玩法状态如player_x/score/phase）和lightmao_actions()->Array，每项{id,label,key,frames}，key限UP/DOWN/LEFT/RIGHT/W/A/S/D/SPACE/ENTER/ESCAPE/R/E/SHIFT/0–9，frames1~120。固定驱动会注入InputEventKey，不执行模型脚本。visible=true尝试实际原生渲染并保留截图，默认无窗口；原工程不由引擎修改。必须给至少一项有意义状态断言，不能用导入成功冒充试玩通过。省略maxSteps不设固定步数截止；可显式指定正整数用于短实验。maxDurationSeconds设单次实验30~900秒，默认180秒；引擎单阶段仍有120秒子预算。实验时长到达仅返回最后实际证据/未完成，不会终止主Goal；结果未知不自动重放输入。断言timing省略或final只验最终观测；ever只锁存实际过程中首次满足的原生观测证据，不能由最终值倒推。stopWhen.all使用同一组field/op/value安全比较，宿主命中就停止后续决策和输入并保存stopEvidence；模型DONE不能代替指定停点。游戏自报状态仅game-declared-untrusted，阶段匹配不是视觉验收；用inspect_playtest_capture的captureId:"stop"查看匹配帧，省略仍是final。Godot当前只支持holdMs:0；现驱动阻塞等待命令，正数驻留会在创建任务前拒绝。',
      parameters: Type.Object({
        goal: Type.Optional(Type.String({ maxLength: 3000 })),
        replayOf: Type.Optional(Type.String({ format: 'uuid' })),
        expectedRecipeSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$',
          description: '原 read_playtest_log recipeSha256；replayOf 时可绑定，变化则不创建试玩。' })),
        expectedSourceSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        maxSteps: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
        maxDurationSeconds: Type.Optional(Type.Integer({ minimum: 30, maximum: 900 })),
        visible: Type.Optional(Type.Boolean()),
        captureTargets: Type.Optional(Type.Array(Type.Object({
          id: Type.String({ pattern: '^' + playtestCaptureTargetIdPattern + '$' }),
          all: Type.Array(Type.Object(conditionParameters, { additionalProperties: false }), { minItems: 1, maxItems: 12 }),
          afterMs: Type.Optional(Type.Literal(0)),
        }, { additionalProperties: false }), { minItems: 1, maxItems: maxPlaytestCaptureTargets })),
        viewport: Type.Optional(Type.Object({
          width: Type.Integer({ minimum: 240, maximum: 1920 }),
          height: Type.Integer({ minimum: 240, maximum: 1920 }),
        }, { additionalProperties: false })),
        stopWhen: stopWhenParameters(0),
        assertions: Type.Optional(Type.Array(
          Type.Object(
            { ...conditionParameters, timing: timingParameter },
            { additionalProperties: false },
          ),
          { minItems: 1, maxItems: 12 },
        )),
      }, { additionalProperties: false }),
      execute: async (id, args, signal) => {
        try {
          signal?.throwIfAborted();
          const raw = args as Record<string, unknown>;
          let request = raw, replay: NativeReplayBuild | undefined;
          if (Object.hasOwn(raw, 'replayOf')) {
            const { replayOf, expectedSourceSha256, expectedRecipeSha256, maxDurationSeconds } = nativeReplayInput.parse(raw);
            await options.authorizeGodot();
            const baseline = options.service.get(options.owner, replayOf);
            if (baseline.projectId !== options.project || baseline.sessionId !== options.session ||
              !baseline.runId || (!options.runs.has(baseline.runId) && baseline.runId !== options.run))
              throw new PlaytestNotStarted('GODOT_RECIPE_SCOPE', '原生配方不属于当前会话运行范围。');
            const recipe = await options.service.nativeRecipe(options.owner, replayOf);
            if (!recipe) throw new PlaytestNotStarted('GODOT_RECIPE_UNAVAILABLE', '历史原生试玩没有已核验的输入配方。');
            if (expectedRecipeSha256 && expectedRecipeSha256 !== recipe.recipeSha256)
              throw new PlaytestNotStarted('GODOT_RECIPE_CHANGED', '指定原生输入配方 SHA 已变化，未创建试玩。');
            request = { ...recipe.request, expectedSourceSha256,
              ...(maxDurationSeconds === undefined ? {} : { maxDurationSeconds }) };
            replay = { recipe: recipe.original, recipeSha256: recipe.recipeSha256 };
          } else if (Object.hasOwn(raw, 'expectedRecipeSha256'))
            throw new PlaytestNotStarted('GODOT_RECIPE_SCOPE', '配方 SHA 仅可绑定 replayOf，未创建试玩。');
          const job = await options.service.startGodot(
            options.owner,
            options.project,
            options.session,
            { ...request, requestId: options.run + ':' + id },
            options.token,
            options.authorizeGodot,
            options.run,
            replay,
            options.executionContext,
          );
          const final = await options.service.wait(options.owner, job.id, signal);
          return checkedResult(final,
            {
              runtimeSummary: playtestRuntimeSummary(final),
              ...final,
              source: replay ? 'actual-godot-input-and-verified-recipe' : 'actual-godot-input-and-system-one',
              logRef: final.id,
            },
          );
        } catch (e) {
          return result(playtestStartFailure(e), true);
        }
      },
    },
    {
      name: 'read_playtest_log',
      label: '读取自动试玩轨迹',
      description:
        '按实际试玩ID读取当前会话轨迹。view=actions从offset:0开始按决策顺序读整条输入过程，limit为1–8，默认4；nextCursor的offset/snapshot原样续页，offset是决策索引，和raw字符游标分开。每页至多4000 UTF-8字节，返回原提议、实际日志execution、输入前后状态及同源码/观测ID且字节核验的截图链接；WAIT也保留。缺execution不推定执行，截图收集晚于观测、不等于输入瞬间；省略大记录/状态需用record.offset和本页snapshot读raw，不能由断言通过推断完整阶段。' +
        'view=state需stateSelection:{kind:"stop"|"prerequisite"}、{kind:"assertion",index:0~11}或{kind:"capture-target",id:原目标ID}，每页3000字符，以nextOffset/snapshot续读完整原状态档案。核验原请求、确认输入、轨迹和原档字节；缺原档、失败或中断保持unknown。状态始终game-declared-untrusted，历史页不认证当前源码/环境，也不证明画面、声音或整款游戏通过。' +
        'view=execution-boundary分页回读宿主执行前后完整源码索引、环境投影、原Goal/任务/切片/依赖记录及实际运行副本，nextOffset/snapshot原样续读，每页3000字符。stable只证明该次封存的版本边界；缺失、变动、失败或中断仍unknown，不证明当前版本、语义同步或全游戏验收。' +
        'view=functional-slice需sliceSelection:{sliceId,checkId}选择原派工的一项检查。每页3000字符，用nextOffset/snapshot续读；每页重新核验原执行、当前完整源码、Goal/任务/接口/依赖和宿主环境，汇集实际输入、原状态和该检查的JPEG或PCM。evidenceStatus仅表示证据可读性，status始终unknown；原状态不可信，画面或非零PCM不能证明事件身份、音画同步或整款游戏通过。' +
        'view=required-rule-runtime读取整次原试玩证据，每页3000字符，用nextOffset/snapshot续读。不传切片、状态、资源或媒体筛选。保留完整实际源码字节、原请求与轨迹、每次输入及其完整前后声明状态、全部原状态档案、全部已保存画面和声音及PCM。每页重验当前完整源码、Goal、任务、合同、依赖和环境；collected仅表示原证据已收集，语义覆盖仍unknown，未录时段、事件身份和全游戏验收未验证。' +
        'view=recipe读取通过的浏览器规则参数或Godot原生输入配方；Godot逐项保留原按键、持续帧、固定等待及其输入前后观测，用replayOf和当前完整源码SHA复验，不会在读取时执行输入。缺封存配方的历史任务保持不可用。view=resources核对同源码的本地HTTP响应。view=asset-motion读取本轮motionProbe绑定的图集或单帧PNG的实际绘制、覆盖范围、浏览器时间及锚点；用nextOffset和evidenceSha256作为offset和snapshot回读下一页。view=asset-placement传精确assetPath及1–6个已保存的capture-N，返回实际绘制在Canvas内部的归一化位置、尺寸和pivot点。静态图的pivot是相对于单次绘制矩形的0–1坐标，默认底边中心。图集可另传atlas:{manifestPath,manifestSha256}，以试玩快照中实际清单及图集SHA匹配帧号、绘制矩形和帧锚点。图集有逐帧QA时，alphaBounds给出非零Alpha源范围投影，null为空帧，缺字段为未取证，实际遮挡以同阶段画面为准。多位置或多帧样本可能来自不同实例；仍需核对实际画面和角色路径。默认返回诊断末段。view=raw读取原档，每页4000字符。',
      parameters: Type.Object({
        jobId: Type.String(),
        view: Type.Optional(
          Type.Union([
            Type.Literal('diagnostic'),
            Type.Literal('raw'),
            Type.Literal('actions'),
            Type.Literal('resources'),
            Type.Literal('recipe'),
            Type.Literal('state'),
            Type.Literal('execution-boundary'),
            Type.Literal('functional-slice'),
            Type.Literal('required-rule-runtime'),
            Type.Literal('asset-placement'),
            Type.Literal('asset-motion'),
          ]),
        ),
        sliceSelection: Type.Optional(Type.Object({
          sliceId: Type.String({ pattern: '^[A-Za-z][\\w:-]{0,119}$(?![\\s\\S])' }),
          checkId: Type.String({ pattern: '^[A-Za-z][\\w:-]{0,119}$(?![\\s\\S])' }),
        }, { additionalProperties: false })),
        stateSelection: Type.Optional(Type.Union([
          Type.Object({ kind: Type.Literal('stop') }, { additionalProperties: false }),
          Type.Object({ kind: Type.Literal('prerequisite') }, { additionalProperties: false }),
          Type.Object({ kind: Type.Literal('assertion'), index: Type.Integer({ minimum: 0, maximum: 11 }) },
            { additionalProperties: false }),
          Type.Object({ kind: Type.Literal('capture-target'),
            id: Type.String({ pattern: '^' + playtestCaptureTargetIdPattern + '$(?![\\s\\S])' }) },
          { additionalProperties: false }),
        ])),
        assetPath: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
        captureIds: Type.Optional(Type.Array(Type.String({ pattern: '^capture-\\d+$' }), {
          minItems: 1, maxItems: 6, uniqueItems: true,
        })),
        pivot: Type.Optional(Type.Object({
          x: Type.Number({ minimum: 0, maximum: 1 }),
          y: Type.Number({ minimum: 0, maximum: 1 }),
        }, { additionalProperties: false })),
        atlas: Type.Optional(Type.Object({
          manifestPath: Type.String({ minLength: 1, maxLength: 400 }),
          manifestSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        }, { additionalProperties: false })),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
        snapshot: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
      }),
      execute: async (_, raw, signal) => {
        try {
          signal?.throwIfAborted();
          const args = z
            .object({
              jobId: z.uuid(),
              view: z.enum(['diagnostic', 'raw', 'actions', 'resources', 'recipe', 'state', 'execution-boundary', 'functional-slice', 'required-rule-runtime', 'asset-placement', 'asset-motion']).optional(),
              sliceSelection: functionalSliceCheckSelection.optional(),
              stateSelection: originalPlaytestStateSelection.optional(),
              assetPath: z.string().min(1).max(400).optional(),
              captureIds: z.array(z.string().regex(/^capture-\d+$/u)).min(1).max(6)
                .refine((ids) => new Set(ids).size === ids.length).optional(),
              pivot: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict().optional(),
              atlas: z.object({
                manifestPath: z.string().min(1).max(400).refine(playtestResourcePath),
                manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
              }).strict().optional(),
              offset: z.number().int().nonnegative().safe().optional(),
              limit: z.number().int().min(1).max(8).optional(),
              snapshot: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
            })
            .strict()
            .parse(raw);
          const job = options.service.get(options.owner, args.jobId);
          if (job.projectId !== options.project || !job.runId || !options.runs.has(job.runId))
            throw Error('试玩记录不属于当前会话范围');
          if (args.view === 'required-rule-runtime') {
            if (job.sessionId !== options.session || args.sliceSelection || args.stateSelection ||
              args.assetPath !== undefined || args.captureIds || args.pivot || args.atlas || args.limit !== undefined)
              throw Error('完整运行证据只读本会话原试玩，无需任何切片、状态或媒体筛选');
            return result(await options.service.requiredRuleRuntime(options.owner, job.id,
              options.executionContext, args.offset, args.snapshot, signal));
          }
          if (args.view === 'functional-slice') {
            if (job.sessionId !== options.session || !args.sliceSelection || args.stateSelection ||
              args.assetPath !== undefined || args.captureIds || args.pivot || args.atlas || args.limit !== undefined)
              throw Error('切片检查页需要本会话原sliceSelection，无需其他筛选');
            return result(await options.service.functionalSliceCheck(options.owner, job.id, args.sliceSelection,
              options.executionContext, args.offset, args.snapshot, signal));
          }
          if (args.sliceSelection !== undefined) throw Error('sliceSelection需要view=functional-slice');
          if (args.view === 'state') {
            if (job.sessionId !== options.session || !args.stateSelection || args.assetPath !== undefined ||
              args.captureIds || args.pivot || args.atlas || args.limit !== undefined)
              throw Error('原状态页需要本会话试玩和stateSelection，无需资源或动作筛选');
            return result(await options.service.originalState(options.owner, job.id, args.stateSelection,
              args.offset, args.snapshot, signal));
          }
          if (args.stateSelection !== undefined) throw Error('stateSelection需要view=state');
          if (args.view === 'execution-boundary') {
            if (job.sessionId !== options.session || args.assetPath !== undefined ||
              args.captureIds || args.pivot || args.atlas || args.limit !== undefined)
              throw Error('执行边界页只读本会话原记录，无需资源或动作筛选');
            return result(await options.service.originalExecutionBoundary(
              options.owner, job.id, args.offset, args.snapshot));
          }
          if (args.view === 'actions') {
            if (job.sessionId !== options.session || args.assetPath !== undefined ||
              args.captureIds || args.pivot || args.atlas)
              throw Error('动作页只读本会话试玩，无需资源或截图筛选');
            return result(await options.service.traceActions(options.owner, job.id, {
              offset: args.offset ?? 0, limit: args.limit ?? 4, snapshot: args.snapshot,
            }, signal));
          }
          if (args.limit !== undefined) throw Error('limit需要view=actions');
          if (args.view === 'asset-placement') {
            if (
              job.sessionId !== options.session || !args.assetPath ||
              !playtestResourcePath(args.assetPath) || !args.captureIds ||
              args.offset !== undefined || args.snapshot !== undefined || (args.atlas && args.pivot)
            ) throw Error('位置核对需要本会话试玩ID、相对资源路径和已保存的截图编号');
            const atlas = args.atlas && placementAtlas(
              await options.service.readPlacementManifest(
                options.owner, job, args.atlas.manifestPath, args.atlas.manifestSha256,
              ),
              args.atlas.manifestPath, args.atlas.manifestSha256, args.assetPath,
            );
            return result(await playtestAssetPlacement(
              job, args.assetPath, args.captureIds, args.pivot ?? { x: 0.5, y: 1 },
              (id) => options.service.renderingEvidence(options.owner, job.id, id), signal, atlas,
            ));
          }
          if (args.captureIds || args.pivot || args.atlas)
            throw Error('截图编号、pivot和atlas需要view=asset-placement');
          if (args.view === 'asset-motion') {
            if (job.sessionId !== options.session || args.assetPath !== undefined)
              throw Error('动画取证只读本会话试玩已绑定的清单，无需额外素材路径。');
            return result(await options.service.motionTimeline(options.owner, job.id, args.offset, args.snapshot));
          }
          if (args.view === 'recipe') {
            if (
              job.sessionId !== options.session ||
              args.assetPath !== undefined ||
              args.offset !== undefined ||
              args.snapshot !== undefined
            )
              throw Error('规则参数需要本会话试玩ID，无需资源路径或分页参数');
            const native = await options.service.nativeRecipe(options.owner, job.id);
            const browser = native ? undefined : await options.service.browserRecipe(options.owner, job.id);
            const recipe = native
              ? (({ original: _, ...view }) => view)(native)
              : browser ? (({ original: _, ...view }) => view)(browser) : options.service.ruleRecipe(options.owner, job.id);
            return recipe
              ? result(recipe)
              : result({ error: '该试玩没有可回读的已通过规则参数' }, true);
          }
          if (args.view === 'resources') {
            if (args.offset !== undefined || args.snapshot !== undefined)
              throw Error('资源响应核对不接受原档分页参数');
            const resources = options.service.resourceEvidence(options.owner, job.id, args.assetPath);
            const assetWiring = args.assetPath === undefined
              ? await options.service.assetWiringEvidence(options.owner, job.id)
              : undefined;
            return result(assetWiring ? { ...resources, assetWiring } : resources);
          }
          if (args.assetPath !== undefined) throw Error('assetPath需要view=resources或asset-placement');
          if (
            args.view === 'diagnostic' &&
            (args.offset !== undefined || args.snapshot !== undefined)
          )
            throw Error('诊断末段不接受原档分页参数，请使用view=raw');
          return result(
            args.view === 'raw' || (args.offset ?? 0) > 0 || args.snapshot !== undefined
              ? await options.service.trace(
                  options.owner,
                  job.id,
                  args.offset ?? 0,
                  args.snapshot,
                  signal,
                )
              : {
                  ...(await options.service.traceDiagnostic(options.owner, job.id, signal)),
                  priorRulePass: options.service.priorRulePass(options.owner, job, options.runs),
                },
          );
        } catch (e) {
          return result(functionalSliceReaderFailure(e), true);
        }
      },
    },
  ];
  return tools.filter((t) => options.allowed.includes(t.name));
}
