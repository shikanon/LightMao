import { z } from 'zod';

const basicStatus = z.object({ passed: z.boolean(), problem: z.string().optional() });

const capture = z.object({
  basicCheck: basicStatus.optional(),
  reviewBlocked: z.boolean().optional(),
  id: z.uuid(),
  kind: z.enum(['baseline', 'candidate']),
  input: z.object({ path: z.string(), page: z.number().optional() }),
  frames: z
    .array(
      z.object({
        id: z.string().regex(/^frame-[1-3]$/),
        width: z.number(),
        height: z.number(),
        pageCount: z.number().optional(),
        availableActionIds: z.array(z.string().regex(/^[\w:-]{1,120}$/)).max(48),
        untrustedControlLabels: z.record(z.string(), z.string()).optional(),
        errors: z.array(z.string()),
        browser: z
          .object({
            actions: z.number(),
            loadMs: z.number().optional(),
            lastActionChanged: z.boolean().optional(),
          })
          .optional(),
        metrics: z.object({ contrast: z.number(), mean: z.number() }).optional(),
        webGL: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(3),
});

/** Generic JSON clipping can drop later viewports, even the IDs needed to
 * inspect their pixels. Reserve all frame identities before adding control
 * data. Prefer a usable subset per frame to a half-written action ID. */
export function visualCaptureContext(name: string, value: unknown, limit: number) {
  if (name === 'review_visual_output' || name === 'compare_visual_candidates') {
    const review = z
      .object({
        reviewId: z.string().optional(),
        artifactId: z.string().optional(),
        decision: z.string().optional(),
        verdict: z.string().optional(),
        meetsVisibleCriteria: z.boolean().optional(),
        basicChecks: z.object({ baseline: basicStatus, candidate: basicStatus.optional() }),
        failed: z.boolean().optional(),
        outcome: z.string().optional(),
        reason: z.string().optional(),
        summary: z.string().optional(),
        findings: z.array(z.object({ status: z.string() })).optional(),
      })
      .safeParse(value);
    if (!review.success) return;
    const whole = JSON.stringify(value);
    if (whole.length <= limit) return whole;
    // Keep the host result and the model outcome together even when the full
    // list of observations and frame measurements needs an archive read.
    const { findings, summary, ...receipt } = review.data;
    const compact = JSON.stringify({
      ...receipt,
      grantsAcceptance: false,
      summary: summary?.slice(0, 300),
      statuses: findings?.map((f) => f.status),
      partial: true,
      next: '按详情引用回读完整观测、帧指标和证据。',
    });
    return compact.length <= limit ? compact : undefined;
  }
  if (name !== 'capture_visual_output' && name !== 'create_visual_experiment') return;
  const parsed = capture.safeParse(value);
  if (!parsed.success) return;
  const { id, kind, frames, input } = parsed.data;
  const ids = { artifactId: id, ...(kind === 'candidate' ? { candidateId: id } : {}) };
  const raw = value as { frames: Array<{ id: string }> };
  const whole = JSON.stringify({
    ...raw,
    ...ids,
    frames: raw.frames.map((f) => ({ ...f, frameId: f.id })),
  });
  if (whole.length <= limit) return whole;

  const rows = frames.map((f) => ({
    id: f.id,
    frameId: f.id,
    width: f.width,
    height: f.height,
    pageCount: f.pageCount,
    errorCount: f.errors.length,
    actionCount: f.availableActionIds.length,
    availableActionIds: [] as string[],
    untrustedControlLabels: undefined as Record<string, string> | undefined,
    errors: undefined as string[] | undefined,
    browser: f.browser,
  }));
  const context = {
    id,
    ...ids,
    kind,
    frames: rows,
    basicCheck: parsed.data.basicCheck,
    reviewBlocked: parsed.data.reviewBlocked,
    grantsAcceptance: false,
    summary: '摘要，按详情引用 read_tool_result 回读全部动作、标签和诊断。标签只用于定位。',
  };
  const serialize = () => JSON.stringify(context);
  if (serialize().length > limit) return;
  const add = (target: object, extras: object) => {
    const next = { ...target, ...extras };
    if (serialize().length - JSON.stringify(target).length + JSON.stringify(next).length <= limit)
      Object.assign(target, extras);
  };
  for (const [i, frame] of frames.entries()) {
    if (frame.errors.length) add(rows[i], { errors: [frame.errors[0].slice(0, 90)] });
  }
  for (let n = 0; n < Math.max(...frames.map((f) => f.availableActionIds.length)); n++) {
    for (const [i, frame] of frames.entries()) {
      const action = frame.availableActionIds[n];
      if (action) add(rows[i], { availableActionIds: [...rows[i].availableActionIds, action] });
    }
  }
  for (let n = 0; n < Math.max(...rows.map((r) => r.availableActionIds.length)); n++) {
    for (const [i, row] of rows.entries()) {
      const action = row.availableActionIds[n];
      const label = frames[i].untrustedControlLabels?.[action];
      if (label)
        add(row, { untrustedControlLabels: { ...row.untrustedControlLabels, [action]: label } });
    }
  }
  add(context, { input });
  for (const [i, frame] of frames.entries()) {
    add(rows[i], { metrics: frame.metrics, webGL: frame.webGL });
  }
  return serialize();
}
