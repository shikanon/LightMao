import { z } from 'zod';

export const SUBAGENT_DISPOSITION_KINDS = {
  receipt: 'subagent-disposition-receipt',
  head: 'subagent-disposition-head',
  call: 'subagent-disposition-call',
} as const;

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const integer = z.number().int().nonnegative().safe();
const path = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (value) =>
      !/[\\\u0000-\u001f\u007f]/u.test(value) &&
      value
        .split('/')
        .every((part) => part && part !== '.' && part !== '..' && !part.startsWith('.')),
    'A source path must be relative and contain no hidden or traversal segment',
  );

export const subagentDispositionScopeSchema = z
  .object({ ownerId: id, projectId: id, sessionId: id, goalId: id, contractHash: sha })
  .strict();
export type SubagentDispositionScope = z.infer<typeof subagentDispositionScopeSchema>;

export const subagentDispositionDecisionSchema = z.enum([
  'integrate_requested',
  'rework',
  'defer',
  'reject',
]);
export type SubagentDispositionDecision = z.infer<typeof subagentDispositionDecisionSchema>;

const missingEvidence = z
  .string()
  .trim()
  .min(12)
  .max(400)
  .refine(
    (value) =>
      !/^(?:unknown|none|later|todo|not known|未知|待定|以后|暂无|待补证据)[\s.!。]*$/iu.test(
        value,
      ),
    'Name the concrete missing evidence',
  );

/** These are the only model-authored fields. Reason and missingEvidence remain data. */
export const subagentDispositionInputSchema = z
  .object({
    taskId: id,
    decision: subagentDispositionDecisionSchema,
    reason: z.string().trim().min(1).max(1200),
    missingEvidence: z.array(missingEvidence).max(8).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.decision === 'defer' && !value.missingEvidence?.length)
      context.addIssue({
        code: 'custom',
        path: ['missingEvidence'],
        message: 'defer needs concrete missing evidence',
      });
    if (
      value.missingEvidence &&
      new Set(value.missingEvidence).size !== value.missingEvidence.length
    )
      context.addIssue({
        code: 'custom',
        path: ['missingEvidence'],
        message: 'Duplicate missing evidence',
      });
  });
export type SubagentDispositionInput = z.infer<typeof subagentDispositionInputSchema>;

export const subagentCurrentSourceReviewSchema = z.object({
  protocol: z.literal('subagent-current-source-review-v1'),
  ownerId: id, taskId: id, taskSha256: sha,
  originalGoalBinding: z.object({ goalId: id, contractHash: sha }).strict(),
  originalAttemptId: id,
  originalSpecification: z.object({ ref: sha, sha256: sha }).strict(),
  currentGoalHash: sha,
  currentContract: z.object({
    id, goalId: id, sessionId: id, projectId: id, objective: z.string().min(1),
    evidencePolicy: z.enum(['artifact', 'runtime', 'playtest']),
    visualMinScore: integer.max(100), version: integer.positive().max(33),
    previousHash: sha.optional(), provenance: z.enum(['user-request', 'legacy-baseline']),
    createdAt: z.iso.datetime({ offset: true }),
    userConstraints: z.array(z.object({
      text: z.string().min(1).max(6000), at: z.iso.datetime({ offset: true }),
      sourceMessageId: id.optional(),
    }).strict()).max(32), sha256: sha,
  }).strict(),
  lineageSha256: sha,
  updates: z.array(z.object({ ref: sha, sha256: sha }).strict()).max(32),
  currentMainRunId: id, currentMainSourceSha256: sha, currentSourceSha256: sha,
  reviewOnly: z.literal(true), grantsCompatibility: z.literal(false),
  grantsPermissions: z.literal(false), grantsAcceptance: z.literal(false), sha256: sha,
}).strict();

const changedFile = z
  .object({
    path,
    kind: z.enum(['added', 'modified', 'deleted']),
    beforeSha256: sha.nullable(),
    afterSha256: sha.nullable(),
  })
  .strict()
  .refine(
    (file) =>
      file.kind === 'added'
        ? file.beforeSha256 === null && file.afterSha256 !== null
        : file.kind === 'deleted'
          ? file.beforeSha256 !== null && file.afterSha256 === null
          : file.beforeSha256 !== null &&
            file.afterSha256 !== null &&
            file.beforeSha256 !== file.afterSha256,
    'The manifest must describe an actual source change',
  );
const textPage = z
  .object({
    ref: sha,
    sha256: sha,
    path,
    view: z.enum(['diff', 'after']),
    offset: integer,
    end: integer,
    totalChars: integer,
    contentStatus: z.literal('text'),
  })
  .strict()
  .refine(
    (page) => page.end > page.offset && page.end <= page.totalChars,
    'A verified text page must be nonempty',
  );

/** Host-only witness. The schema checks shape and invariants, not source/Trace authenticity.
 * A mandatory host validator must check the real task, original manifest, consumed
 * coverage, current Main/Goal, role, live effects and lease/permission boundaries. */
export const subagentDispositionWitnessSchema = z
  .object({
    version: z.literal(1),
    origin: z.literal('host'),
    taskId: id,
    taskSha256: sha,
    privateSourceSha256: sha,
    taskStatus: z.enum(['reported', 'verified', 'interrupted']),
    roleId: id,
    roleHash: sha,
    roleKind: z.literal('implementer'),
    currentMainRunId: id,
    currentMainSourceSha256: sha,
    // This nested witness includes byte-authenticated normative contracts.
    // Validate its shape without reordering its original JSON properties.
    currentReview: z.custom<z.infer<typeof subagentCurrentSourceReviewSchema>>(
      value => subagentCurrentSourceReviewSchema.safeParse(value).success,
    ).optional(),
    manifest: z
      .object({
        ref: sha,
        sha256: sha,
        totalFiles: integer.positive().max(128),
        files: z.array(changedFile).min(1).max(128),
      })
      .strict(),
    textPages: z.array(textPage).min(1).max(32),
    evidenceRefs: z
      .array(
        z
          .object({
            kind: z.enum(['tool-payload', 'trace-payload', 'subagent-changes']),
            ref: id,
            sha256: sha,
          })
          .strict(),
      )
      .min(1)
      .max(64),
    /** False permits only a non-closing defer for a task with non-source obligations. */
    settlementEligible: z.boolean(),
    coverage: z.literal('source-delivery-decision-only'),
    cloudArtifacts: z.literal('not-assessed'),
    runtimeAcceptance: z.literal('not-assessed'),
    grantsAcceptance: z.literal(false),
    grantsPermissions: z.literal(false),
  })
  .strict()
  .superRefine((value, context) => {
    const paths = value.manifest.files.map((file) => file.path);
    if (value.manifest.totalFiles !== paths.length || new Set(paths).size !== paths.length)
      context.addIssue({
        code: 'custom',
        path: ['manifest'],
        message: 'A complete, unique changed-file manifest is required',
      });
    for (const page of value.textPages)
      if (!paths.includes(page.path))
        context.addIssue({
          code: 'custom',
          path: ['textPages'],
          message: 'Text coverage is outside the changed-file manifest',
        });
    const refs = value.evidenceRefs.map((ref) => ref.kind + '\0' + ref.ref);
    if (new Set(refs).size !== refs.length)
      context.addIssue({
        code: 'custom',
        path: ['evidenceRefs'],
        message: 'Duplicate evidence reference',
      });
  });
export type HostDispositionWitness = z.infer<typeof subagentDispositionWitnessSchema>;

export const subagentDispositionArtifactSchema = z
  .object({ taskId: id, taskSha256: sha, privateSourceSha256: sha })
  .strict();
export type SubagentDispositionArtifact = z.infer<typeof subagentDispositionArtifactSchema>;

export interface SubagentDispositionReceipt {
  version: 1;
  id: string;
  attemptId: string;
  scope: SubagentDispositionScope;
  artifact: SubagentDispositionArtifact;
  sequence: number;
  previous: { id: string; sha256: string } | null;
  callId: string;
  callKey: string;
  input: SubagentDispositionInput;
  inputSha256: string;
  witness: HostDispositionWitness;
  witnessSha256: string;
  at: string;
  dataOnly: true;
  coverage: 'source-delivery-decision-only';
  cloudArtifacts: 'not-assessed';
  runtimeAcceptance: 'not-assessed';
  grantsAcceptance: false;
  grantsPermissions: false;
  filesApplied: false;
  taskStatusChanged: false;
  workerCancelled: false;
  sha256: string;
}
export interface SubagentDispositionHead {
  version: 1;
  id: string;
  scope: SubagentDispositionScope;
  artifact: SubagentDispositionArtifact;
  sequence: number;
  receiptRef: string;
  receiptSha256: string;
  sha256: string;
}
export interface SubagentDispositionRead {
  attemptId: string;
  head: SubagentDispositionHead | null;
  receipt: SubagentDispositionReceipt | null;
  /** Only this immutable source attempt is closed; never external work or acceptance. */
  closed: boolean;
  coverage: 'source-delivery-decision-only';
  cloudArtifacts: 'not-assessed';
  runtimeAcceptance: 'not-assessed';
  grantsAcceptance: false;
  grantsPermissions: false;
}
export interface SubagentDispositionRecord {
  callId: string;
  input: SubagentDispositionInput;
  witness: HostDispositionWitness;
  /** null explicitly means no prior head. Read the verified current head before recording. */
  expectedHeadSha256: string | null;
}
export interface SubagentDispositionRecordResult extends SubagentDispositionRead {
  recordedReceipt: SubagentDispositionReceipt;
  replayed: boolean;
}
export type ValidateDispositionWitness = (
  scope: Readonly<SubagentDispositionScope>,
  input: Readonly<SubagentDispositionInput>,
  witness: Readonly<HostDispositionWitness>,
) => true;
