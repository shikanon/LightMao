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
  /网页|网站|落地页|首页|主页|官网|页面|更好看|太丑|按钮|可读性|对比度|响应式|排版|视觉|海报|幻灯片|美化|配色|插画|设计稿|界面|构图|截图|布局|原型|图表|审美|美术|渲染|大屏|画面|光影|材质|三维|演示文稿|landing page|website|web page|homepage|stylesheet|\b(?:3d|three\.?js|webgl|visual|design|deck|slides?|pptx?|pdf|html|css|svg|layout|dashboard|ui|ux|poster)\b/i.test(
    prompt,
  );

export const visualPreviewForbidden = (prompt: string) =>
  /(?:禁止|无需|不要|不用|勿|别|不得|不允许)(?:(?!上传|外传|发送|提交|共享|分享)[^，。；\n]){0,6}(?:执行|运行|渲染|预览|打开|截图)|只写代码|(?:do not|don't|never) (?:open|preview|run|execute|render|screenshot)|code only/i.test(
    prompt,
  );

export const visualReferenceGoal = (prompt: string) =>
  !/(?:不(?:需要|要|用)|无需|禁止).{0,4}(?:对照|参考|还原|复刻)|without (?:a )?reference/iu.test(
    prompt,
  ) &&
  /参考图|参照图|参考帧|对照附件|参考附件|对照原图|照图还原|(?:对照|参考|照着|仿照).{1,36}(?:光影|配色|构图|材质|画面|布局|视觉风格)|(?:复刻|还原).{0,8}(?:原作|附件|截图|设计稿|参考图)|reference (?:image|frame|screenshot)|(?:按|对照|参考|照着|接近|match).{0,10}(?:截图|原作|附件|原图|参考图|图片|设计稿|screenshot|mockup)/iu.test(
    prompt,
  );

export function visualWork(prompt: string, writtenPath?: string) {
  const editedEntry = !!writtenPath && /\.(?:html?|css|svg)$/i.test(writtenPath);
  if (
    (!editedEntry && !visualTask(prompt)) ||
    visualPreviewForbidden(prompt) ||
    /仅分析|只(?:看|读|检查|评审|点评|给建议|分析|要文字)|(?:不要|禁止|不需要|无需|不用)(?:再)?(?:修改|制作|改动|实现)|仅给建议|(?:read.only|analysis only|do not (?:edit|modify|write))/i.test(
      prompt,
    )
  )
    return false;
  return (
    editedEntry ||
    /制作|生成|创建|开发|优化|改进|实现|设计(?:一|个)|美化|写入|还原|复刻|重做|重构|调整|修改|修复|改(?:得|成|为|一下|下|好)|调(?:大|小|高|低|亮|暗)|放大|缩小|提升|做(?:一|个|出|份|张|套)|build|create|improve|redesign|update|make|implement|recreate|replicate|restyle|fix/i.test(
      prompt,
    )
  );
}

export const reviewRestricted = (prompt: string) =>
  visualLocalOnly(prompt) ||
  visualPreviewForbidden(prompt) ||
  /(?:不(?:用|要|需|必|需要|允许)|禁止|无需|跳过).{0,6}(?:评审|视觉验收|对比)|(?:do not|don't|skip|no) (?:visual )?review/i.test(
    prompt,
  );

export function wantsVisualVerification(prompt: string, explicitOnly = false) {
  if (!visualWork(prompt) || reviewRestricted(prompt)) return false;
  const explicit =
    /(?:视觉|画面|截图|美术|效果|渲染|排版).{0,10}(?:评审|验收|检查|核验|验证|比对|对照|复查|优化|比较)|(?:评审|验收|检查|验证|对比|比对|核验|对照).{0,10}(?:截图|视觉|实际渲染|画面|效果)|visual (?:review|check|verification|comparison)|verify.{0,12}(?:screenshot|render)/i.test(
      prompt,
    );
  if (explicitOnly || explicit) return explicit;
  return (
    visualReferenceGoal(prompt) ||
    everyDocumentPage(prompt) ||
    /视觉还原|高级感|更高级|精致感|更精致|像素级|视觉层次|光影.{0,12}材质|比较.{0,5}(?:方案|改法)|pixel.perfect|match.{0,12}reference/i.test(
      prompt,
    )
  );
}

export const everyDocumentPage = (prompt: string) =>
  /逐页|每一?页|所有页面|each (?:page|slide)|every (?:page|slide)/iu.test(prompt) &&
  /评审|验收|检查|核验|验证|复查|核对|对照|review|verify|check/iu.test(prompt) &&
  /幻灯片|演示文稿|文档|\b(?:pptx?|pdf|slides?|deck)\b/iu.test(prompt);

export const responsiveGoal = (prompt: string) =>
  /响应式|自适应|(?:手机|移动端).{0,12}(?:电脑|桌面|PC)|(?:电脑|桌面|PC).{0,12}(?:手机|移动端)|responsive|mobile.{0,12}desktop|desktop.{0,12}mobile/iu.test(
    prompt,
  );

export const interactionGoal = (prompt: string) =>
  !/(?:禁止|不要|不用|不必|无需|不得|勿|别).{0,6}(?:点击|按键|交互|操作)|(?:do not|never|don't) (?:click|interact|press)/iu.test(
    prompt,
  ) &&
  /(?:验证|核验|验收|测试|检查|确认|实测|确保).{0,12}(?:点击|可点|交互|按键|按钮.{0,6}(?:可用|生效|有效|可操作))|(?:点击|按键).{0,8}(?:后显示|后出现|能切换|生效)|(?:test|verify).{0,15}(?:click|interaction|key press)/iu.test(
    prompt,
  );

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
  const focus = [
    ...(/按钮|文字|对比度|可读|button|legib|readab/i.test(objective)
      ? ['关键文字、控件标签和背景是否清晰可辨，是否有截断、遮挡或溢出']
      : []),
    ...(responsiveGoal(objective) ? ['分别检查窄屏和宽屏的内容主次、可读性及关键操作位置'] : []),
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

export const noVisualUpload = (prompt: string) =>
  /仅本地|只在本地|本地分析|离线完成|(?:不(?:要|得|可|能|允许)?|禁止|无需|别).{0,7}(?:上传|外传|发送(?:图片|截图|画面)|传图|外发|发给模型)|do not (?:upload|send|submit)|no upload|offline only|local only/i.test(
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
