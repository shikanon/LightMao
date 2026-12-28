import { z } from 'zod';
import { decodePng } from '../../packages/shared/rgba-png.ts';
import { criteriaSchema } from '../../packages/shared/visual-review-protocol.ts';

export const visualToolNames = [
  'capture_visual_output',
  'inspect_visual_frame',
  'review_visual_output',
  'create_visual_experiment',
  'compare_visual_candidates',
  'promote_visual_candidate',
  'request_visual_preference',
  'read_visual_reviews',
] as const;
export type VisualToolName = (typeof visualToolNames)[number];

// Only the caller chooses visual checks. Inputs are validated by the capture
// schema and follow the actual artifact through rechecks and comparisons.
export const visualChecksSchema = z
  .object({
    responsive: z.boolean().optional(),
    interaction: z.enum(['click', 'key', 'both', 'any']).optional(),
    visibleChange: z.boolean().optional(),
    maxLoadMs: z.number().positive().finite().optional(),
    allPages: z.boolean().optional(),
    reference: z.boolean().optional(),
    review: z.boolean().optional(),
    solidColor: z.boolean().optional(),
  })
  .strict();
export type VisualChecks = z.infer<typeof visualChecksSchema>;

export function visualCriteriaFor(
  path: string,
  checks: VisualChecks,
  extra: string[] = [],
  hasReference = false,
) {
  const kind = /\.(pdf|pptx)$/i.test(path)
    ? '幻灯片的核心结论是否醒目，阅读顺序、图文关系、字号和页边界是否清晰'
    : /\.html?$/i.test(path)
      ? '当前视口中核心内容与操作是否清晰，布局有无遮挡、截断或拥挤'
      : '主体是否突出，构图、留白、比例与色彩是否服务于用户意图';
  const focus = [
    ...(checks.interaction ? ['关键控件标签与背景是否清晰可辨，是否有截断、遮挡或溢出'] : []),
    ...(checks.responsive ? ['分别检查窄屏和宽屏的内容主次、可读性及关键操作位置'] : []),
  ];
  return criteriaSchema.parse(
    [
      ...new Set([
        '交付物在可见范围内是否满足用户明确的内容、用途及风格要求',
        kind,
        ...(hasReference
          ? [
              '按适用项对照参考与实物的光影方向和明暗层次、空间纵深与遮挡、材质质感、色彩及构图。区分允许的改编与未覆盖部分',
            ]
          : []),
        ...extra,
        ...focus,
      ]),
    ].slice(0, 8),
  );
}

export function frameMetrics(png: Buffer) {
  const { width, height, data } = decodePng(png);
  const step = Math.max(1, Math.ceil(Math.sqrt((width * height) / 65536)));
  let n = 0,
    total = 0,
    sumSquares = 0,
    dark = 0,
    light = 0;
  for (let y = 0; y < height; y += step)
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4,
        a = data[i + 3] / 255;
      const v =
        (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722) * a + 255 * (1 - a);
      n++;
      total += v;
      sumSquares += v * v;
      if (v < 7) dark++;
      if (v > 248) light++;
    }
  const mean = total / n;
  return {
    mean: Math.round(mean * 10) / 10,
    contrast: Math.round(10 * Math.sqrt(Math.max(0, sumSquares / n - mean * mean))) / 10,
    nearBlackPercent: Math.round((1000 * dark) / n) / 10,
    nearWhitePercent: Math.round((1000 * light) / n) / 10,
  };
}
