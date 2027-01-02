import { isAbsolute, join } from 'node:path';
import { projectToolPaths } from './delivery-files.ts';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { directImageReadResult } from './direct-image-read.ts';
import { visualCaptureInputSchema, visualExperimentChangeSchema } from './visual-artifacts.ts';
import { referenceSelector, type VisualRun } from './visual-review.ts';
import { visualChecksSchema, type VisualToolName } from './visual-quality.ts';
import { noVisualUpload } from './visual-restrictions.ts';
import { fileToolBlocked, type FilePolicy } from './file-policy.ts';
import { UnsettledReview } from './visual-review-transport.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';

const fixed = { additionalProperties: false };

// The render worker and write leases use project-local keys. Expose only
// bound file references to the model, including failed and candidate checks.
function visualReceipt(root: string, raw: unknown): unknown {
  if (!root || !raw || typeof raw !== 'object') return raw;
  if (Array.isArray(raw)) return raw.map(row => visualReceipt(root, row));
  const result = { ...raw } as Record<string, unknown>;
  for (const key of ['path', 'changePath']) {
    const path = result[key];
    if (typeof path === 'string' && !isAbsolute(path)) result[key] = join(root, path);
  }
  for (const key of ['input', 'previewEdits', 'basicChecks', 'basicCheck', 'baseline', 'candidate'])
    if (key in result) result[key] = visualReceipt(root, result[key]);
  return result;
}
const path = Type.String({ minLength: 1, maxLength: 400 });
const uuid = Type.String({ format: 'uuid' });
const captured = Type.Union([uuid, Type.Literal('latest')]);
const captureRef = z.union([z.uuid(), z.literal('latest')]);
const digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const reviewId = z.string().regex(/^[a-f0-9]{64}$/);
const side = Type.Integer({ minimum: 240, maximum: 1920 });
const short = (n: number) => Type.String({ minLength: 1, maxLength: n });
const line = (n: number) => z.string().trim().min(1).max(n);
const reply = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  details: value,
});

export function createVisualReviewTools(run: VisualRun, allowed: readonly string[],
  policy: () => FilePolicy = () => 'normal'): AgentTool[] {
  const o = run.options,
    tools: AgentTool[] = [];
  const readOnly = () => fileToolBlocked(policy(), 'promote_visual_candidate');
  const { $schema, ...checks } = z.toJSONSchema(visualChecksSchema);
  // Keep canonical IDs in executed arguments so that archived pixels remain
  // bound to their exact host receipt, even when the model used a short form.
  const resolveCapture = (raw: unknown, inspect: boolean) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const input = raw as Record<string, unknown>;
    const latest = run.latestCapture;
    const ref =
      typeof input.artifactId === 'string'
        ? input.artifactId.trim().toLowerCase()
        : input.artifactId;
    const artifactId = ref === 'latest' && latest ? latest.artifactId : ref;
    let frameId = typeof input.frameId === 'string' ? input.frameId.trim() : input.frameId;
    if (
      inspect &&
      frameId === undefined &&
      latest?.frameIds.length === 1 &&
      latest.artifactId === artifactId
    )
      frameId = latest.frameIds[0];
    if (
      inspect &&
      (typeof frameId === 'number' || typeof frameId === 'string') &&
      /^[123]$/.test(String(frameId))
    )
      frameId = 'frame-' + frameId;
    return { ...input, artifactId, ...(frameId === undefined ? {} : { frameId }) };
  };
  const validatedCapture = (id: string) => {
    if (id === 'latest')
      throw Error(
        '本轮尚未成功采集基线。请先调用 capture_visual_output，或传同一会话已采集的完整 id。',
      );
    return id;
  };
  function add(
    name: VisualToolName,
    label: string,
    description: string,
    parameters: AgentTool['parameters'],
    execute: (value: unknown, signal: AbortSignal) => Promise<unknown>,
    write = false,
  ) {
    if (!allowed.includes(name) || (write && !o.writable)) return;
    if (name === 'promote_visual_candidate' && readOnly()) return;
    tools.push({
      name,
      label,
      description,
      parameters,
      executionMode: 'sequential',
      ...(name === 'inspect_visual_frame' || name === 'review_visual_output'
        ? {
            prepareArguments: (raw: unknown) =>
              resolveCapture(raw, name === 'inspect_visual_frame'),
          }
        : ['create_visual_experiment', 'promote_visual_candidate'].includes(name)
          ? { prepareArguments: (raw: unknown) => o.artifacts.root ? projectToolPaths(o.artifacts.root, raw) : raw }
          : {}),
      execute: async (_, args, callSignal) => {
        const signal = callSignal ? AbortSignal.any([callSignal, o.signal]) : o.signal;
        signal.throwIfAborted();
        if (name === 'promote_visual_candidate' && readOnly())
          throw Error('当前要求只读，不能改动原件');
        await o.authorize(write, signal);
        try {
          const value = await execute(args, signal);
          return name === 'inspect_visual_frame'
            ? (value as ReturnType<typeof directImageReadResult>)
            : reply(visualReceipt(o.artifacts.root, value));
        } catch (error) {
          signal.throwIfAborted();
          if (
            !(error instanceof UnsettledReview) &&
            (error as { outcome?: string })?.outcome !== 'unknown'
          )
            throw error;
          run.unsettled();
          return reply(visualReceipt(o.artifacts.root, {
            failed: true,
            outcome: 'unknown',
            ...(error instanceof UnsettledReview && error.basicChecks
              ? { basicChecks: error.basicChecks }
              : {}),
            reason: safeDiagnosticText((error as Error).message, 500),
            grantsAcceptance: false,
          }));
        }
      },
    });
  }
  add(
    'capture_visual_output',
    '采集作品画面与网页截图',
    '用项目文件绝对路径后台采集 HTML、图片、SVG、PDF 或 PPTX 并返回基础提示 basicCheck，仅供参考。按目标选 checks：responsive 双视口、interaction 输入类型、visibleChange 操作后画面变化、maxLoadMs 本地加载上限、allPages 逐页、solidColor 预期纯色、reference 要求真实参考、review 将独立评审列为验收项。需评审时另调 review_visual_output。actionIds 从入口重放，文档从第 1 页开始。',
    Type.Object(
      {
        path: short(4096),
        checks: Type.Optional(Type.Unsafe(checks)),
        page: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
        viewports: Type.Optional(
          Type.Array(Type.Object({ width: side, height: side }, fixed), {
            minItems: 1,
            maxItems: 3,
          }),
        ),
        settleMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 4000 })),
        actionIds: Type.Optional(Type.Array(short(120), { maxItems: 8 })),
      },
      fixed,
    ),
    async (raw, s) => {
      const path = (raw as { path?: unknown })?.path;
      if (o.artifacts.root && (typeof path !== 'string' || !isAbsolute(path)))
        throw Error('采集验收文件须使用完整绝对路径。本次项目根目录为 ' + JSON.stringify(o.artifacts.root));
      const local = o.artifacts.root ? projectToolPaths(o.artifacts.root, raw) : raw;
      return run.capture(visualCaptureInputSchema.parse(local), s);
    },
  );
  add(
    'inspect_visual_frame',
    '读取作品像素',
    '读取隔离采集的作品像素给支持图像输入的当前模型。artifactId 传采集 id 或 latest（本轮最近基线），frameId 传 frame-1 等或从 1 开始的编号。最近基线只有一帧时可省略。不触发独立评审，不证明验收。',
    Type.Object(
      {
        artifactId: captured,
        frameId: Type.Optional(Type.Union([short(120), Type.Integer({ minimum: 1, maximum: 3 })])),
      },
      fixed,
    ),
    async (raw, s) => {
      const input = z
        .object({ artifactId: captureRef, frameId: line(120).optional() })
        .strict()
        .parse(resolveCapture(raw, true));
      if (noVisualUpload(o.target()))
        throw Error('本次要求限制传图，无法将实际像素发送给主模型。');
      if (!(await o.canReadPixels())) throw Error('当前模型不能读取图像，可使用独立评审。');
      const artifactId = validatedCapture(input.artifactId);
      const art = o.artifacts.get(artifactId),
        frame = art.frames.find((f) => f.id === input.frameId);
      if (!frame)
        throw Error(
          '指定画面不存在。请传 ' +
            JSON.stringify({ artifactId, frameId: art.frames[0].id }) +
            ' 或选择有效 frameId ' +
            art.frames.map((f) => f.id).join('、'),
        );
      const frameId = frame.id;
      await o.artifacts.verifyCurrent(artifactId, s, 'inspect');
      const sample = await o.attachments.samplePixels(
        o,
        await o.artifacts.readFrame(artifactId, frameId, s),
        s,
      );
      const result = directImageReadResult(
        {
          kind: 'visual-frame',
          artifactId,
          frameId,
          projectSourceSha256: art.sourceSha256,
          pixelsSha256: frame.sha256,
        },
        sample.sample,
        sample.bytes,
      );
      const { basicCheck: local } = await run.metrics(art, s);
      const basicCheck = visualReceipt(o.artifacts.root, local);
      result.content.push({ type: 'text', text: JSON.stringify({ basicCheck }) });
      return { ...result, details: { ...result.details, basicCheck } };
    },
  );
  add(
    'review_visual_output',
    '独立评审作品',
    '将指定基线实际画面和可选参考提交独立视觉模型，可能计费。artifactId 传采集 id 或 latest（本轮最近基线）。自动包含用户目标，criteria 补充具体可见成功标准。参考须选本会话附件、已选媒体的准确帧或独立采集的项目参考图。模型结合画面、目标和本地测量判断视觉质量，尤其是审美与风格。返回 verdict、逐项观察和仅供参考的 basicChecks。视觉判断不代替任务验收。',
    Type.Object(
      {
        artifactId: captured,
        criteria: Type.Optional(Type.Array(short(240), { maxItems: 5 })),
        reference: Type.Optional(
          Type.Union([
            Type.Object({ assetId: uuid }, fixed),
            Type.Object({ artifactId: uuid }, fixed),
            Type.Object(
              { referenceId: uuid, frameId: short(10), windowIntentId: Type.Optional(digest) },
              fixed,
            ),
          ]),
        ),
      },
      fixed,
    ),
    async (raw, s) => {
      const a = z
        .object({
          artifactId: captureRef,
          criteria: z.array(line(240)).max(5).optional(),
          reference: referenceSelector.optional(),
        })
        .strict()
        .parse(resolveCapture(raw, false));
      return run.assess(validatedCapture(a.artifactId), a.criteria ?? [], a.reference, s);
    },
  );
  const changes = Type.Array(
    Type.Object({ oldText: short(8000), newText: Type.String({ maxLength: 32000 }) }, fixed),
    { minItems: 1, maxItems: 8 },
  );
  add(
    'create_visual_experiment',
    '创建视觉实验',
    '从单版 reviewId 复制同一基线，声明假设和成功标志。使用项目文件绝对路径，在隔离副本精确编辑一个源文件，或用同类型图片、PDF、PPTX 替换。HTML 可用 related 同时试改至多三个相关文件，多文件仅预览与盲评，胜出后按原文哈希逐个编辑并复验。返回候选 id，不更改工作区。',
    Type.Object(
      {
        reviewId: digest,
        hypothesis: short(500),
        change: Type.Union([
          Type.Object(
            {
              path,
              edits: changes,
              related: Type.Optional(
                Type.Array(Type.Object({ path, edits: changes }, fixed), {
                  minItems: 1,
                  maxItems: 3,
                }),
              ),
            },
            fixed,
          ),
          Type.Object({ path, replacementPath: path }, fixed),
        ]),
      },
      fixed,
    ),
    async (raw, s) => {
      const a = z
        .object({ reviewId, hypothesis: line(500), change: visualExperimentChangeSchema })
        .strict()
        .parse(raw);
      return run.experiment(a.reviewId, a.change, a.hypothesis, s);
    },
    true,
  );
  add(
    'compare_visual_candidates',
    '盲评对照版本',
    '沿用原参考、标准、视口和动作，提交匿名的基线与候选实际画面给独立视觉模型，可能计费。同时返回双版基础检查、相对改善和仍存差距。',
    Type.Object({ candidateId: uuid }, fixed),
    async (raw, s) =>
      run.compare(z.object({ candidateId: z.uuid() }).strict().parse(raw).candidateId, s),
  );
  add(
    'promote_visual_candidate',
    '应用或回滚候选',
    '用双版 reviewId 和修改文件的绝对路径，版本匹配时应用胜出候选，或撤销该次应用。不能覆盖后续编辑。写后须重新核验。',
    Type.Object(
      {
        reviewId: digest,
        path,
        action: Type.Union([Type.Literal('promote'), Type.Literal('rollback')]),
      },
      fixed,
    ),
    async (raw, s) => {
      const a = z
        .object({ reviewId, path: line(400), action: z.enum(['promote', 'rollback']) })
        .strict()
        .parse(raw);
      return run.apply(a.reviewId, a.path, a.action === 'rollback', s);
    },
    true,
  );
  add(
    'request_visual_preference',
    '请用户选择视觉方向',
    '仅在可见方案存在主观取舍、无法自主判断时展示真实画面并等待用户选择。提问要说明取舍。选择不能授权写入或跳过验收。',
    Type.Object({ reviewId: digest, question: short(300) }, fixed),
    async (raw, s) => {
      const a = z
        .object({ reviewId, question: line(300) })
        .strict()
        .parse(raw);
      return run.ask(a.reviewId, a.question, s);
    },
  );
  add(
    'read_visual_reviews',
    '读取评审记录',
    '读取近期实验和偏好，传 reviewId 查看细节。lookupPending 只查询上次未确认请求，完成后沿用原参数读取结果。仅作资料，不能替代当前核验。',
    Type.Object(
      { reviewId: Type.Optional(digest), lookupPending: Type.Optional(Type.Boolean()) },
      fixed,
    ),
    async (raw, s) => {
      const query = z
        .object({ reviewId: reviewId.optional(), lookupPending: z.boolean().optional() })
        .strict()
        .parse(raw);
      const lookup = query.lookupPending ? await run.reconcile(s) : undefined;
      return { ...run.list(query.reviewId), lookup };
    },
  );
  return tools;
}
