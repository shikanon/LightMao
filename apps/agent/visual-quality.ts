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

export const visualTask = (prompt: string) =>
  /网页|网站|落地页|页面|排版|视觉|海报|幻灯片|美化|配色|插画|设计稿|界面|构图|截图|布局|原型|图表|审美|美术|渲染|大屏|画面|光影|材质|三维|演示文稿|landing page|website|web page|\b(?:3d|three\.?js|webgl|visual|design|deck|slides?|pptx?|html|css|svg|layout|dashboard|ui|ux|poster)\b/i.test(
    prompt,
  );

export function visualWork(prompt: string) {
  if (
    !visualTask(prompt) ||
    /仅分析|只(?:看|读|检查|评审|点评|给建议|分析|要文字)|不(?:用|要|需|必).{0,7}(?:评审|视觉|截图|修改|制作)|本地分析|do not (?:review|render)/i.test(
      prompt,
    )
  )
    return false;
  return /制作|生成|创建|开发|优化|改进|实现|设计一个|美化|还原|复刻|重做|做(?:一|个|出)|build|create|improve|redesign/i.test(
    prompt,
  );
}

export function wantsVisualVerification(prompt: string) {
  return (
    visualWork(prompt) &&
    !visualLocalOnly(prompt) &&
    /(?:视觉|画面|截图|美术|效果|渲染|排版).{0,10}(?:评审|验收|检查|核验|验证|比对|对照|复查|优化|比较)|(?:评审|验收|检查|验证|对比|比对|核验|对照).{0,10}(?:截图|视觉|实际渲染|画面|效果)|visual (?:review|check|verification|comparison)|verify.{0,12}(?:screenshot|render)/i.test(
      prompt,
    )
  );
}

export function visualCriteriaFor(
  path: string,
  objective: string,
  extra: string[] = [],
  hasReference = false,
) {
  const kind =
    /\.(pdf|pptx)$/i.test(path) || /幻灯片|演示文稿|\b(?:deck|slides?|pptx?)\b/i.test(objective)
      ? '幻灯片的核心结论是否醒目，阅读顺序、图文关系、字号和页边界是否清晰'
      : /\.html?$/i.test(path)
        ? '当前视口中核心内容与操作是否清晰，布局有无遮挡、截断或拥挤'
        : '主体是否突出，构图、留白、比例与色彩是否服务于用户意图';
  return criteriaSchema.parse([
    ...new Set([
      '交付物在可见范围内是否满足用户明确的内容、用途及风格要求',
      kind,
      ...(hasReference
        ? [
            '按适用项对照参考与实物的光影方向和明暗层次、空间纵深与遮挡、材质质感、色彩及构图。区分允许的改编与未覆盖部分',
          ]
        : []),
      ...extra,
    ]),
  ]);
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

export const noVisualUpload = (prompt: string) =>
  /仅本地|只在本地|本地分析|离线完成|(?:不(?:要|得|可|能|允许)?|禁止|无需|别).{0,7}(?:上传|外传|发送图片|传图|发给模型)|do not (?:upload|send|submit)|no upload|offline only|local only/i.test(
    prompt,
  );

export const visualLocalOnly = (prompt: string) =>
  noVisualUpload(prompt) ||
  /(?:不(?:要|得|可|能|允许)?|禁止|无需|别).{0,7}(?:付费|计费|云端评审)|no paid/i.test(prompt);

export function visualOutputPaths(prompt: string) {
  // A reference, example or file listed in a diagnostic is not a delivery.
  const names = new Set<string>();
  for (const clause of prompt.split(/[，。；\n,;]/)) {
    const output = clause.match(
      /(?:写入|交付|保存为|输出到?|创建|生成|修改|重做|实现|create|save as|deliver|write|update)\s*(?:文件\s*)?[`"'“]?([\p{L}\d_./-]+\.(?:html?|svg|png|jpe?g|webp|pdf|pptx))(?=$|[\s`"'”]|[^a-zA-Z\d_./-])/iu,
    );
    if (output) names.add(output[1].replace(/^\.\//, ''));
  }
  return names;
}
