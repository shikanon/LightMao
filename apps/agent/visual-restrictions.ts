import type { TaskConstraint } from '../../packages/shared/task-requirements.ts';
import { z } from 'zod';

type Target = string | { objective: string; constraints?: TaskConstraint[] };
export function restricted(target: Target, action: TaskConstraint['action']) {
  return (
    typeof target !== 'string' &&
    target.constraints?.findLast((r) => r.action === action)?.value === 'forbid'
  );
}

export const visualPreviewForbidden = (target: Target) => restricted(target, 'preview');
export const noVisualUpload = (target: Target) => restricted(target, 'sendImages');
export const visualLocalOnly = (target: Target) =>
  noVisualUpload(target) || restricted(target, 'cloudReview');
export const reviewRestricted = (target: Target) =>
  visualLocalOnly(target) || visualPreviewForbidden(target);

export const imagePolicyPrompt =
  'currentUser 是按时间排列的用户原话数组。逐条判断是否明确限制或重新允许向当前模型发送图片，返回最后一个明确要求，后续无关补充不抵消先前要求。区分引用、示例、其他文件类型、外部发布和用户实际要求。只返回 JSON，sendImages 取 forbid、require 或 unspecified。明确要求时必须附 quote，逐字引用对应原句。';
const imagePolicy = z
  .object({
    sendImages: z.enum(['forbid', 'require', 'unspecified']),
    quote: z.string().optional(),
  })
  .strict();
export function imageInstruction(raw: unknown, texts: string[]) {
  const { sendImages, quote } = imagePolicy.parse(raw);
  if (sendImages === 'unspecified') return;
  if (!quote?.trim() || !texts.some((text) => text.includes(quote)))
    throw Error('图片要求缺少本次用户原话。');
  return { action: 'sendImages' as const, value: sendImages, quote };
}
