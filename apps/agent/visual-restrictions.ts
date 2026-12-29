import type { TaskConstraint } from '../../packages/shared/task-requirements.ts';
import { unquotedInstructions } from '../../packages/shared/general-request-mode.ts';

type Target = string | { objective: string; constraints?: TaskConstraint[] };
function restricted(target: Target, action: TaskConstraint['action'], direct: RegExp) {
  if (typeof target !== 'string') {
    const rule = target.constraints?.findLast((r) => r.action === action);
    if (rule?.value === 'forbid') return true;
    // Do not let a previously declared preview outlive a user's later veto.
    if (rule?.value === 'require' && action === 'preview') {
      const position = target.objective.lastIndexOf(rule.quote);
      if (position >= 0) return direct.test(unquotedInstructions(target.objective.slice(position)));
    }
  }
  // Before the first response the host must already honour direct media
  // restrictions. Only match the specific object, never an arbitrary verb.
  return direct.test(unquotedInstructions(typeof target === 'string' ? target : target.objective));
}
const deny = '(?:禁止|无需|不需要|不必|不要|不用|勿|别|不得|不允许|不准|不要再|不许)\\s*';
const preview = new RegExp(
  deny +
    '(?:预览|本地预览|运行预览|渲染|截图|打开网页|打开页面|运行页面|运行项目|运行程序)|只写代码|(?:do not|don.t|never) (?:preview|render|screenshot|open the page)|code only',
  'iu',
);
const upload = new RegExp(
  deny +
    '(?:(?:将|把)?(?:图片|图像|截图|画面|照片)(?:上传|外传|发给|发送)|(?:上传|发送|外传)(?:任何|这些|相关|我的|这张|本地|网页)?(?:图片|图像|截图|画面|照片|附件|文件|资料|数据|到云端|$|[，。；,;\\s])|传图|外发|发给模型)|仅本地|只在本地|本地分析|离线完成|(?:do not|don.t|never|no) (?:upload|send)(?: (?:images?|photos?|screenshots?|files?)|$|[.,])|offline only|local only',
  'iu',
);
const paid = new RegExp(deny + '(?:付费|计费|云端评审)|no paid', 'iu');
const review = new RegExp(
  deny + '(?:评审|视觉评审|视觉验收|对比)|跳过视觉评审|(?:do not|don.t|skip|no) (?:visual )?review',
  'iu',
);
export const visualPreviewForbidden = (target: Target) => restricted(target, 'preview', preview);
export const noVisualUpload = (target: Target) => restricted(target, 'sendImages', upload);
export const visualLocalOnly = (target: Target) =>
  noVisualUpload(target) || restricted(target, 'cloudReview', paid);
export const reviewRestricted = (target: Target) =>
  visualLocalOnly(target) ||
  visualPreviewForbidden(target) ||
  restricted(target, 'cloudReview', review);
