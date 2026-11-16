import { z } from 'zod';

export const videoMotionReviewVersion = 'game-video-motion-v1' as const;
export const videoMotionReviewScope = 'sampled-visible-phases-only' as const;
export const videoMotionCriteria = ['identity', 'body', 'weapon', 'vfx', 'root-motion', 'timing'] as const;
export const videoMotionPhases = ['context', 'windup', 'release', 'trajectory', 'impact', 'recovery'] as const;
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const text = z.string().trim().min(1).max(600);
const video = z.object({
  codec: z.literal('h264'), width: z.number().int().positive(), height: z.number().int().positive(),
  frameCount: z.number().int().min(2).max(1800), modelSamplingFps: z.number().min(.2).max(5),
  timelineSha256: sha, audioCaptured: z.literal(false),
}).strict();
const clip = z.object({
  evidenceId: z.enum(['actual-video', 'reference-video']), originalSha256: sha,
  windowManifestSha256: sha, sha256: sha, bytes: z.number().int().positive().max(4 * 1024 * 1024),
  offsetSeconds: z.number().finite().min(0).max(86400),
  durationSeconds: z.number().finite().positive().max(12.25),
  clock: z.enum(['source-pts', 'fixed-engine-time']), video,
}).strict();
export const videoMotionReviewContextSchema = z.object({
  version: z.literal(videoMotionReviewVersion), scope: z.literal(videoMotionReviewScope),
  projectId: z.uuid(), sessionId: z.uuid(), referenceId: z.uuid(), playtestId: z.uuid(),
  clipId: z.string().regex(/^(?:video-[0-2]|native-video)$/u),
  sourceVersion: sha, referenceVersion: sha, parentManifestSha256: sha,
  actual: clip.extend({ evidenceId: z.literal('actual-video') }),
  reference: clip.extend({ evidenceId: z.literal('reference-video'), clock: z.literal('source-pts') }),
}).strict().refine(c => c.reference.originalSha256 === c.referenceVersion &&
  c.actual.bytes + c.reference.bytes <= 4 * 1024 * 1024 &&
  (c.clipId === 'native-video') === (c.actual.clock === 'fixed-engine-time'),
'双视频审阅来源、原时钟或合计字节不符');
export type VideoMotionReviewContext = z.infer<typeof videoMotionReviewContextSchema>;
export const videoMotionReviewBindingSchema = z.object({
  version: z.literal(videoMotionReviewVersion), contextSha256: sha,
}).strict();
export type VideoMotionReviewBinding = z.infer<typeof videoMotionReviewBindingSchema>;

const span = z.object({
  evidenceId: z.enum(['actual-video', 'reference-video']),
  phase: z.enum(videoMotionPhases),
  visibility: z.enum(['visible', 'occluded', 'not-sampled']),
  description: text, timeBasis: z.enum(['clip-relative', 'source-absolute']),
  startSeconds: z.number().finite().nonnegative().optional(),
  endSeconds: z.number().finite().nonnegative().optional(),
}).strict().refine(s => (s.startSeconds === undefined) === (s.endSeconds === undefined) &&
  (s.visibility !== 'visible' || s.startSeconds !== undefined) &&
  (s.startSeconds === undefined || s.endSeconds! >= s.startSeconds),
'可见相位须有时间依据；无法定位的遮挡/漏采不补造时间，单端点或倒置无效');
const spans = z.array(span).min(1).max(6).refine(items =>
  new Set(items.map(s => s.phase)).size === items.length &&
  items.filter(s => s.startSeconds !== undefined).every((s, i, timed) =>
    !i || s.startSeconds! >= timed[i - 1].startSeconds!),
'同一动作的相位不重复且保持各自原顺序');
export const videoMotionReviewResultSchema = z.object({
  version: z.literal(videoMotionReviewVersion), scope: z.literal(videoMotionReviewScope),
  decision: z.enum(['matched', 'revise', 'uncertain']),
  correspondence: z.object({
    status: z.enum(['established', 'uncertain']), confidence: z.number().min(0).max(1),
    reason: text, actual: span, reference: span,
  }).strict(),
  criteria: z.array(z.object({
    criterion: z.enum(videoMotionCriteria), status: z.enum(['matched', 'different', 'uncertain']),
    confidence: z.number().min(0).max(1), reason: text,
    actual: spans, reference: spans, correction: text.optional(),
  }).strict()).length(6),
  uncertainties: z.array(text).max(8),
}).strict().superRefine((r, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (new Set(r.criteria.map(c => c.criterion)).size !== 6) issue('六项动作维度须各出现一次');
  const pair = (actual: z.infer<typeof span>[], reference: z.infer<typeof span>[]) => {
    if (actual.some(s => s.evidenceId !== 'actual-video') ||
      reference.some(s => s.evidenceId !== 'reference-video')) issue('动作对照须分别绑定实际与参考视频');
  };
  const correspondence = r.correspondence;
  pair([correspondence.actual], [correspondence.reference]);
  if (correspondence.status === 'established' && (correspondence.confidence < .85 ||
    [correspondence.actual, correspondence.reference].some(s => s.visibility !== 'visible')))
    issue('同主体同动作对应须有可见依据，遮挡或低置信度保持uncertain');
  for (const c of r.criteria) {
    pair(c.actual, c.reference);
    if (c.status === 'different' && !c.correction) issue('可见动作偏离必须给具体修正建议');
    if (c.status === 'different' && (!c.actual.some(s => s.visibility === 'visible') ||
      !c.reference.some(s => s.visibility === 'visible'))) issue('遮挡或漏采本身不能替代两侧可见动作偏离');
    if (c.status === 'matched' && (c.confidence < .85 ||
      [...c.actual, ...c.reference].some(s => s.visibility !== 'visible') ||
      c.actual.map(s => s.phase).join() !== c.reference.map(s => s.phase).join() ||
      correspondence.status !== 'established')) issue('动作匹配不能带漏采、遮挡、相位不对应或未知主体');
  }
  const different = r.criteria.some(c => c.status === 'different'),
    uncertain = correspondence.status === 'uncertain' || r.criteria.some(c => c.status === 'uncertain') ||
      r.uncertainties.length > 0;
  if (r.decision === 'matched' && (different || uncertain)) issue('采样相位匹配不能删除偏离或未知');
  if (r.decision === 'revise' && !different) issue('revise须指出可见动作差距');
  if (r.decision === 'uncertain' && !uncertain) issue('uncertain须保留无法确认的动作事项');
});
export type VideoMotionReviewResult = z.infer<typeof videoMotionReviewResultSchema>;
/** Compact host projection of the original verdict. It grants only the
 * declared sampled phases; unlisted phases remain unknown. */
const visiblePhases = z.array(z.enum(videoMotionPhases)).min(0).max(6).refine(items =>
  new Set(items).size === items.length, '可见相位不重复');
export const videoMotionAssessmentSchema = z.object({
  contextSha256: sha, playtestId: z.uuid(),
  clipId: z.string().regex(/^(?:video-[0-2]|native-video)$/u), parentManifestSha256: sha,
  decision: z.enum(['matched', 'revise', 'uncertain']),
  correspondence: z.enum(['established', 'uncertain']),
  uncertaintiesCount: z.number().int().min(0).max(8),
  criteria: z.array(z.object({
    criterion: z.enum(videoMotionCriteria), status: z.enum(['matched', 'different', 'uncertain']),
    actualVisiblePhases: visiblePhases, referenceVisiblePhases: visiblePhases,
  }).strict()).length(6),
}).strict().superRefine((m, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (new Set(m.criteria.map(c => c.criterion)).size !== 6) issue('动作投影须保留全部六维');
  if (m.decision === 'matched' && (m.correspondence !== 'established' || m.uncertaintiesCount !== 0 ||
    m.criteria.some(c => c.status !== 'matched' || !c.actualVisiblePhases.length ||
      c.actualVisiblePhases.join() !== c.referenceVisiblePhases.join())))
    issue('动作匹配投影不能丢弃偏离、未知或相位缺失');
});
export type VideoMotionAssessment = z.infer<typeof videoMotionAssessmentSchema>;
type Manifest = readonly {
  id: string; kind: string; sha256: string; bytes: number; seconds: number;
  durationSeconds?: number; video?: z.infer<typeof video>;
}[];

export function assertVideoMotionManifest(context: VideoMotionReviewContext, scope: {
  projectId: string; sessionId?: string; sourceVersion?: string; referenceVersion?: string;
}, manifest: Manifest) {
  if (scope.projectId !== context.projectId || scope.sessionId !== context.sessionId ||
    scope.sourceVersion !== context.sourceVersion || scope.referenceVersion !== context.referenceVersion ||
    manifest.length !== 2) throw Error('动作审阅的范围或双视频数量不符');
  for (const c of [context.actual, context.reference]) {
    const m = manifest.find(m => m.id === c.evidenceId);
    if (!m || m.kind !== 'video' || m.sha256 !== c.sha256 || m.bytes !== c.bytes ||
      m.seconds !== c.offsetSeconds || m.durationSeconds !== c.durationSeconds ||
      JSON.stringify(m.video) !== JSON.stringify(c.video)) throw Error('动作审阅与实际双视频清单不符');
  }
}

/** Only declared clip-relative clocks are translated. No nearest-frame
 * alignment, inferred synchronization, score or whole-action acceptance. */
export function normalizeVideoMotionResult(result: VideoMotionReviewResult, manifest: Manifest, notes: string[]) {
  if (manifest.length !== 2 || manifest.some(m => m.kind !== 'video'))
    throw Error('动作审阅缺少双视频输入');
  const items = [
    { span: result.correspondence.actual, path: 'correspondence.actual' },
    { span: result.correspondence.reference, path: 'correspondence.reference' },
    ...result.criteria.flatMap((c, i) => (['actual', 'reference'] as const).flatMap(side =>
      c[side].map((span, j) => ({ span, path: `criteria[${i}].${side}[${j}]` })))),
  ];
  for (const { span: s, path } of items) {
    const m = manifest.find(m => m.id === s.evidenceId);
    if (!m || m.durationSeconds === undefined) throw Error('动作相位引用了不存在的视频');
    if (s.startSeconds === undefined && s.endSeconds === undefined) continue;
    if (s.startSeconds === undefined || s.endSeconds === undefined) throw Error('动作相位不能只有单端点时间');
    if (s.timeBasis === 'clip-relative') {
      s.startSeconds += m.seconds; s.endSeconds += m.seconds; s.timeBasis = 'source-absolute';
      notes.push(`videoMotionReview.${path}: explicit clip-relative + offset ${m.seconds} to source-absolute`);
    }
    if (s.startSeconds < m.seconds - 1e-9 || s.endSeconds > m.seconds + m.durationSeconds + 1e-9 ||
      s.endSeconds < s.startSeconds) throw Error('动作相位时间超出各自实际视频范围');
  }
}

export const videoMotionReviewGuidance =
  '本次是独立双视频动作审阅。在公共字段外必须输出videoMotionReview，version:"game-video-motion-v1"，' +
  'scope:"sampled-visible-phases-only"，decision:"matched|revise|uncertain"。这里只审阅有界可见相位，绝不认证逐帧、完整动作、实时性能、全游戏或音画同步。' +
  '先以实际可见造型、对象和动作确认同主体/同动作/同阶段，不能凭命名、屏幕位置、等时长、游戏自报状态或question断定对应。' +
  'correspondence:{status:"established|uncertain",confidence,reason,actual,reference}，两侧各一个相位观测；主体/动作无法确认时uncertain。' +
  'criteria恰好六项identity/body/weapon/vfx/root-motion/timing，各一次；每项{criterion,status:"matched|different|uncertain",confidence,reason,actual:[],reference:[],correction?}。' +
  '两侧各1–6个相位观测，格式{evidenceId,phase,visibility,description,timeBasis,startSeconds,endSeconds}。actual仅actual-video，reference仅reference-video；' +
  'phase为context/windup/release/trajectory/impact/recovery，不补造缺少的相位；visibility为visible/occluded/not-sampled。每侧同一相位不重复且按自己的时间顺序。' +
  '所有相位时间用clip-relative从各自片段0秒开始，严格在该视频durationSeconds内，宿主分别加原偏移；不把两片起止设成相等或推定同步。' +
  '无法定位的occluded/not-sampled相位须省略startSeconds与endSeconds，不补造事件时间；visible相位须有实际可见时间依据。' +
  'description描述各自看见的主体身份、身体姿态、武器、独立特效、主体root轨迹及动作阶段顺序/间隔。移动须确认是同一实例，特效归属不明保持uncertain。' +
  '短促起手/命中可能在最多5fps间丢失，遮挡和漏采用相应visibility及uncertain，不能把未知当一致或确定差异。' +
  'different必须写具体correction，指向待修身体/武器/独立VFX/锚点/时间参数及相位，不能仅说提高质量。' +
  'matched须两侧同相位可见、主体动作对应established且confidence至少0.85；decision:matched还须六项均matched且uncertainties为空。' +
  '有实际差距用revise并保留其他uncertain；无可确认差距但有关键未知用uncertain。uncertainties为最多8项非空字符串。' +
  '为原4096输出预算，每维优先1–2个关键相位，description/reason/correction各尽量不超过60字；公共observations只写关键独立观察。未列相位仍未知，不授予完整相位覆盖。';
