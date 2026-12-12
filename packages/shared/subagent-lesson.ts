import { z } from 'zod';

/** A private worker's optional claim. The host resolves its tool reference. */
export const subagentLessonSchema = z
  .object({
    title: z.string().trim().min(2).max(120),
    claim: z.string().trim().min(8).max(1000),
    appliesWhen: z.string().trim().min(2).max(360),
    verifyWith: z.string().trim().min(2).max(360),
    withdrawWhen: z.string().trim().min(2).max(360),
    evidenceRef: z.string().regex(/^[a-f0-9]{64}$/),
    expectedText: z.string().min(8).max(320),
    contraryText: z.string().min(8).max(320).optional(),
  })
  .strict();
export type SubagentLesson = z.infer<typeof subagentLessonSchema>;

/** Bounded data-only preview alongside the normal delivery. The sealed
 * checkpoint supplies the full lesson if Main chooses to select it. */
export function subagentLessonPreview(lesson?: SubagentLesson) {
  if (!lesson) return undefined;
  return {
    title: lesson.title,
    claim: [...lesson.claim].slice(0, 220).join(''),
    appliesWhen: [...lesson.appliesWhen].slice(0, 120).join(''),
    dataOnly: true as const,
  };
}
