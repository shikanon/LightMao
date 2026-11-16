import { createHash } from 'node:crypto';
import { videoObservationIntentSchema, videoManifestSchema, matchesVideoObservationReceipt } from './video-observation.ts';
import { z } from 'zod';
import { videoMotionReviewBindingSchema } from '../../packages/shared/video-motion-review.ts';
import { playtestAudioWindowBindingSchema } from '../../packages/shared/playtest-audio-window.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';
import {
  audioFidelityReviewContextSchema, audioFidelityReviewBindingSchema, assertAudioFidelityManifest,
  type AudioFidelityReviewContext,
} from '../../packages/shared/audio-fidelity-review.ts';
import {
  referenceWindowObservationIntentSchema,
  matchesReferenceWindowReceipt,
  matchesPerceptionAudioManifest,
  referenceAudioManifest,
  playtestAudioReferenceBindingSchema,
  type PlaytestAudioReferenceBinding,
} from './reference-window-contract.ts';
import { audioFrameOrderClockSchema } from '../../packages/shared/audio-frame-order-clock.ts';

const kinds = [
  'attachment-perception-intent',
  'image-observation-intent',
  'visual-assessment-intent',
  'visual-comparison-intent',
  'playtest-audio-observation-intent',
  'reference-window-observation-intent',
  'video-observation-intent',
] as const;
type Kind = (typeof kinds)[number];
const scopeText = z
  .string()
  .min(1)
  .max(128)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s));
const requestText = z
  .string()
  .min(1)
  .max(180)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s));
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const audioSchema = z
  .object({
    id: z.literal('actual-audio'),
    sha256,
    bytes: z
      .number()
      .int()
      .positive()
      .max(4 * 1024 * 1024),
    mime: z.literal('audio/wav'),
    offsetSeconds: z.number().min(0).max(86400),
    durationSeconds: z.number().positive().max(90),
    playtestId: scopeText,
    clipId: z.enum(['audio-0', 'audio-1', 'audio-2']),
    manifestSha256: sha256,
  })
  .strip();
const audioIntentSchema = z
  .object({
    id: sha256,
    ownerId: scopeText,
    projectId: scopeText,
    sessionId: scopeText,
    runId: scopeText,
    purpose: z.literal('audio'),
    requestId: requestText,
    sourceVersion: scopeText,
    sha256,
    audio: audioSchema,
    referenceVersion: sha256.optional(),
    reference: playtestAudioReferenceBindingSchema.optional(),
    audioFidelityReview: audioFidelityReviewContextSchema.optional(),
    actualAudioWindow: playtestAudioWindowBindingSchema.optional(),
  })
  .refine((value) => value.requestId === 'playtest-audio-observation:' + value.id)
  .refine((value) => value.sha256 === value.audio.sha256)
  .refine((value) => value.referenceVersion === value.reference?.sample.sourceSha256)
  .refine((value) => {
    const selected = value.actualAudioWindow;
    if (!selected) return value.audioFidelityReview?.actualWindow === undefined;
    return selected.parent.playtestId === value.audio.playtestId &&
      selected.parent.projectId === value.projectId &&
      selected.parent.clipId === value.audio.clipId &&
      selected.parent.manifestSha256 === value.audio.manifestSha256 &&
      selected.parent.sourceSha256 === value.sourceVersion &&
      selected.actual.sha256 === value.audio.sha256 && selected.actual.bytes === value.audio.bytes &&
      selected.actual.offsetSeconds === value.audio.offsetSeconds &&
      selected.actual.durationSeconds === value.audio.durationSeconds &&
      (!value.audioFidelityReview ||
        JSON.stringify(value.audioFidelityReview.actualWindow) === JSON.stringify(selected));
  })
  .refine((value) => {
    if (!value.audioFidelityReview) return true;
    const reference = value.reference && referenceAudioManifest(value.reference.sample);
    if (!reference) return false;
    try {
      assertAudioFidelityManifest(value.audioFidelityReview, value, [value.audio, reference].map((clip) => ({
        id: clip.id, kind: 'audio', sha256: clip.sha256, bytes: clip.bytes,
        seconds: clip.offsetSeconds, durationSeconds: clip.durationSeconds,
        ...('clock' in clip && clip.clock ? { clock: clip.clock } : {}),
      })));
      return value.audioFidelityReview.playtestId === value.audio.playtestId &&
        value.audioFidelityReview.clipId === value.audio.clipId &&
        value.audioFidelityReview.manifestSha256 === value.audio.manifestSha256 &&
        value.audioFidelityReview.referenceId === value.reference?.referenceId;
    } catch { return false; }
  });
const attachmentAudioSchema = z.array(z.object({
  id: scopeText,
  sha256,
  bytes: z.number().int().positive().max(4_000_000),
  seconds: z.literal(0),
  durationSeconds: z.number().positive().max(90),
}).transform(({ seconds, ...clip }) => ({ ...clip, offsetSeconds: seconds }))).min(1).max(2);
export const comparisonIntentSchema = z
  .object({
    id: requestText.regex(/^comparison:game-comparison-v1:[a-f0-9]{64}$/),
    ownerId: scopeText.optional(),
    projectId: scopeText.optional(),
    sessionId: scopeText,
    runId: scopeText.optional(),
    requestId: requestText.optional(),
    purpose: z.literal('vision').optional(),
    sourceVersion: sha256.optional(),
    referenceVersion: sha256.optional(),
    inputSha256: sha256.optional(),
    coverage: z
      .array(z.object({ id: scopeText, seconds: z.number().min(0).max(86400) }))
      .min(1)
      .max(12),
    imageProvenance: z
      .array(
        z.object({
          id: scopeText,
          seconds: z.number().min(0).max(86400),
          encoded: z.object({ sha256, bytes: z.number().int().positive() }),
        }),
      )
      .min(1)
      .max(12)
      .optional(),
  })
  .refine((value) => value.requestId === undefined || value.requestId === value.id)
  .refine(
    (value) => new Set(value.coverage.map((frame) => frame.id)).size === value.coverage.length,
  )
  .refine(
    (value) =>
      value.imageProvenance === undefined ||
      (value.imageProvenance.length === value.coverage.length &&
        new Set(value.imageProvenance.map((frame) => frame.id)).size === value.coverage.length &&
        value.imageProvenance.every((image) =>
          value.coverage.some((frame) => frame.id === image.id && frame.seconds === image.seconds),
        )),
  );
const receiptSchema = z
  .object({
    id: z.uuid(),
    projectId: scopeText,
    sessionId: scopeText,
    runId: scopeText,
    requestId: requestText,
    purpose: z.enum(['vision', 'audio', 'score']),
    status: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
    inputSha256: sha256,
    sourceVersion: z.string().max(128).optional(),
    referenceVersion: z.string().max(128).optional(),
    audioFidelityReview: audioFidelityReviewBindingSchema.optional(),
    videoMotionReview: videoMotionReviewBindingSchema.optional(),
    inputManifest: z
      .array(
        z.object({
          id: scopeText,
          kind: z.enum(['image', 'audio', 'video']),
          sha256,
          bytes: z.number().int().positive(),
          seconds: z.number().min(0).max(86400),
          durationSeconds: z.number().positive().max(90).optional(),
          video: videoManifestSchema.shape.video.optional(),
          clock: audioFrameOrderClockSchema.optional(),
        }),
      )
      .optional(),
  })
  .strip();
type JobReceipt = z.infer<typeof receiptSchema>;
export function matchesVisualComparisonInputs(
  comparison: z.infer<typeof comparisonIntentSchema>,
  job: Pick<JobReceipt, 'inputSha256' | 'inputManifest'>,
) {
  const frames = job.inputManifest;
  return (
    (comparison.inputSha256 === undefined || job.inputSha256 === comparison.inputSha256) &&
    frames?.length === comparison.coverage.length &&
    comparison.coverage.every((frame) =>
      frames.some(
        (actual) =>
          actual.kind === 'image' && actual.id === frame.id && actual.seconds === frame.seconds,
      ),
    ) &&
    (comparison.imageProvenance === undefined ||
      comparison.imageProvenance.every((image) =>
        frames.some(
          (actual) =>
            actual.id === image.id &&
            actual.sha256 === image.encoded.sha256 &&
            actual.bytes === image.encoded.bytes,
        ),
      ))
  );
}
type Intent = {
  id: string;
  sessionId: string;
  projectId?: string;
  runId?: string;
  requestId?: string;
  jobId?: string;
  state?: string;
  ownerId?: string;
  sourceVersion?: string;
  sourceSha256?: string;
  referenceSha256?: string;
  referenceVersion?: string;
  inputSha256?: string;
  purpose?: string;
  sha256?: string;
  audio?: z.infer<typeof audioSchema>;
  sampledAudios?: unknown;
  reference?: PlaytestAudioReferenceBinding;
  audioFidelityReview?: AudioFidelityReviewContext;
};
export interface PerceptionIntentReceipt {
  id: string;
  intentId: string;
  source: Kind;
  requestId: string;
  jobId?: string;
  status: JobReceipt['status'];
  receiptSource: 'recent_list' | 'exact_job' | 'exact_request' | 'terminal_cache' | 'unresolved';
  reason?:
    | 'invalid_intent'
    | 'intent_changed'
    | 'identity_mismatch'
    | 'conflicting_receipts'
    | 'not_found'
    | 'ambiguous'
    | 'transport_error'
    | 'invalid_receipt';
  inputSha256?: string;
  observedAt: string;
  cachedTerminal: boolean;
}
export interface PerceptionReconciliationInput {
  goalId: string;
  contractHash: string;
  projectId: string;
  sessionId: string;
  /** Trusted current-Goal boundaries, including only eligible child task IDs. */
  sessionsInGoal: ReadonlySet<string>;
  runIds: ReadonlySet<string>;
  /** Authenticated owner/backend list, possibly UI-truncated; never model text. */
  recentJobs: readonly unknown[];
  /** Must be authenticated to this instance's owner/backend and use GET only. */
  get: (path: string, signal: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
}
export interface PerceptionReconciliationResult {
  receipts: PerceptionIntentReceipt[];
  pending: PerceptionIntentReceipt[];
  lookupCount: number;
  cacheHits: number;
}
type BoundIntent = {
  kind: Kind;
  value: Intent;
  requestId: string;
  jobId?: string;
  sourceVersion?: string;
  referenceVersion?: string;
  cacheKey: string;
  valid: boolean;
  comparison?: z.infer<typeof comparisonIntentSchema>;
  window?: z.infer<typeof referenceWindowObservationIntentSchema>;
  attachmentAudio?: z.infer<typeof attachmentAudioSchema>;
};
type Terminal = { job: JobReceipt; observedAt: string };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const terminal = (status: string) => status === 'completed' || status === 'failed';
export function perceptionRecoveryRows(receipts: readonly PerceptionIntentReceipt[]) {
  // An unresolved submission can be quarantined by request ID before its job
  // ID is known. Keep both identities only for an authenticated terminal match.
  return receipts.flatMap((receipt) => {
    const row = { ...receipt };
    return terminal(row.status) && row.id !== row.requestId
      ? [row, { ...row, id: row.requestId }]
      : [row];
  });
}

function sameIdentity(left: JobReceipt, right: JobReceipt) {
  return (
    left.id === right.id &&
    left.projectId === right.projectId &&
    left.sessionId === right.sessionId &&
    left.runId === right.runId &&
    left.requestId === right.requestId &&
    left.purpose === right.purpose &&
    left.inputSha256 === right.inputSha256 &&
    left.sourceVersion === right.sourceVersion &&
    left.referenceVersion === right.referenceVersion
  );
}
function originalInput(intent: Intent) {
  const value = { ...intent } as Record<string, unknown>;
  for (const key of ['jobId', 'state', 'error']) delete value[key];
  return hash(value);
}

/** Read-only reconciliation, not inference, retry, revalidation or acceptance.
 * Terminal cache entries only attest a settled authenticated job identity. They
 * are not a current-source visual score or proof that a game passed validation. */
export class PerceptionIntentReconciler {
  private terminalCache = new Map<string, Terminal>();
  private active = 0;
  private waiting: {
    start: (release: () => void) => void;
    cancel: (error: unknown) => void;
    signal?: AbortSignal;
    aborted: () => void;
  }[] = [];
  private concurrency: number;
  private maxTerminalEntries: number;
  constructor(
    private options: {
      store: Pick<Store, 'get' | 'list'>;
      owner: string;
      backend: string;
      concurrency?: number;
      maxTerminalEntries?: number;
    },
  ) {
    this.concurrency = options.concurrency ?? 4;
    this.maxTerminalEntries = options.maxTerminalEntries ?? 2048;
    if (
      !Number.isInteger(this.concurrency) ||
      this.concurrency < 1 ||
      this.concurrency > 8 ||
      !Number.isInteger(this.maxTerminalEntries) ||
      this.maxTerminalEntries < 1 ||
      this.maxTerminalEntries > 4096
    )
      throw Error('Invalid bounded perception reconciliation policy');
  }
  private release = () => {
    const next = this.waiting.shift();
    if (!next) {
      this.active--;
      return;
    }
    next.signal?.removeEventListener('abort', next.aborted);
    next.start(this.release); // Transfer the permit; do not briefly exceed the ceiling.
  };
  private acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.concurrency) {
      this.active++;
      return Promise.resolve(this.release);
    }
    return new Promise((start, cancel) => {
      const waiter = {
        start,
        cancel,
        signal,
        aborted: () => {
          const at = this.waiting.indexOf(waiter);
          if (at >= 0) this.waiting.splice(at, 1);
          cancel(signal?.reason || new Error('Perception reconciliation aborted'));
        },
      };
      this.waiting.push(waiter);
      signal?.addEventListener('abort', waiter.aborted, { once: true });
      if (signal?.aborted) waiter.aborted();
    });
  }
  private matches(job: JobReceipt, intent: BoundIntent, input: PerceptionReconciliationInput) {
    const audio = intent.value.audio;
    const referenceAudio = intent.value.reference && referenceAudioManifest(intent.value.reference.sample);
    const comparison = intent.comparison;
    const comparisonMatches =
      intent.kind !== 'visual-comparison-intent' ||
      (comparison !== undefined && matchesVisualComparisonInputs(comparison, job));
    const audioMatches =
      intent.kind !== 'playtest-audio-observation-intent' ||
      (audio !== undefined &&
        (intent.value.audioFidelityReview
          ? job.audioFidelityReview?.version === intent.value.audioFidelityReview.version &&
            job.audioFidelityReview.contextSha256 === hash(intent.value.audioFidelityReview)
          : job.audioFidelityReview === undefined) &&
        job.referenceVersion === intent.value.referenceVersion &&
        matchesPerceptionAudioManifest(
          job.inputManifest,
          referenceAudio ? [audio, referenceAudio] : [audio],
        ));
    const attachmentAudioMatches = !intent.attachmentAudio ||
      (job.referenceVersion === intent.referenceVersion &&
        matchesPerceptionAudioManifest(job.inputManifest, intent.attachmentAudio));
    const purpose = intent.window?.purpose ?? (intent.kind === 'visual-assessment-intent'
      ? 'score'
      : intent.kind === 'playtest-audio-observation-intent' || intent.attachmentAudio ? 'audio' : 'vision');
    return (
      job.projectId === input.projectId &&
      job.sessionId === intent.value.sessionId &&
      input.sessionsInGoal.has(job.sessionId) &&
      input.runIds.has(job.runId) &&
      (!intent.value.runId || job.runId === intent.value.runId) &&
      job.requestId === intent.requestId &&
      (!intent.jobId || job.id === intent.jobId) &&
      job.purpose === purpose &&
      audioMatches &&
      attachmentAudioMatches &&
      comparisonMatches &&
      (intent.kind !== 'video-observation-intent' ||
        (videoObservationIntentSchema.safeParse(intent.value).success &&
          matchesVideoObservationReceipt(job, videoObservationIntentSchema.parse(intent.value)))) &&
      (intent.kind !== 'reference-window-observation-intent' ||
        (intent.window !== undefined && matchesReferenceWindowReceipt(job, intent.window))) &&
      (intent.sourceVersion === undefined || job.sourceVersion === intent.sourceVersion) &&
      (intent.referenceVersion === undefined || job.referenceVersion === intent.referenceVersion)
    );
  }
  private collect(input: PerceptionReconciliationInput): BoundIntent[] {
    const goal = this.options.store.get<AgentGoal>('agent-goal', input.goalId, this.options.owner);
    if (
      !goal ||
      goal.contractHash !== input.contractHash ||
      goal.projectId !== input.projectId ||
      goal.sessionId !== input.sessionId ||
      !input.sessionsInGoal.has(input.sessionId)
    )
      throw Error('Perception reconciliation does not match the owned current Goal contract');
    const out: BoundIntent[] = [];
    for (const kind of kinds)
      for (const value of this.options.store.list<Intent>(kind, this.options.owner)) {
        // Preserve the existing root-project boundary. A private child project is
        // not automatically authorized by being mentioned in a task/session set.
        if (
          (value.projectId && value.projectId !== input.projectId) ||
          !input.sessionsInGoal.has(value.sessionId) ||
          (value.runId && !input.runIds.has(value.runId))
        )
          continue;
        const assessment =
          kind === 'visual-assessment-intent' || kind === 'visual-comparison-intent'
            ? this.options.store.get<{
                id: string;
                projectId: string;
                jobId?: string;
                sourceSha256?: string;
                referenceSha256?: string;
              }>(
                kind === 'visual-comparison-intent' ? 'visual-comparison' : 'visual-assessment',
                value.id,
                this.options.owner,
              )
            : undefined;
        const jobId =
          value.jobId ?? (assessment?.projectId === input.projectId ? assessment.jobId : undefined);
        if (kind !== 'visual-comparison-intent' && value.state === 'failed' && jobId === undefined)
          continue; // Existing legacy pre-submission 4xx semantics, not proof for a comparison.
        const requestId =
          value.requestId ??
          (kind === 'image-observation-intent' ? 'image-observation:' + value.id : value.id);
        const sourceVersion =
          value.sourceVersion ??
          value.sourceSha256 ??
          (assessment?.projectId === input.projectId ? assessment.sourceSha256 : undefined);
        const referenceVersion =
          (kind === 'visual-comparison-intent' || kind === 'playtest-audio-observation-intent' || kind === 'video-observation-intent'
            ? value.referenceVersion
            : undefined) ??
          value.referenceSha256 ??
          (assessment?.projectId === input.projectId ? assessment.referenceSha256 : undefined);
        const comparison =
          kind === 'visual-comparison-intent' ? comparisonIntentSchema.safeParse(value) : undefined;
        const window =
          kind === 'reference-window-observation-intent'
            ? referenceWindowObservationIntentSchema.safeParse(value)
            : undefined;
        const attachmentAudio = kind === 'attachment-perception-intent' && value.sampledAudios !== undefined
          ? attachmentAudioSchema.safeParse(value.sampledAudios)
          : undefined;
        const comparisonBindingValid =
          kind !== 'visual-comparison-intent' ||
          (comparison?.success === true &&
            (sourceVersion === undefined || sha256.safeParse(sourceVersion).success) &&
            (referenceVersion === undefined || sha256.safeParse(referenceVersion).success) &&
            (!assessment ||
              (assessment.id === value.id &&
                assessment.projectId === input.projectId &&
                (!value.jobId || !assessment.jobId || value.jobId === assessment.jobId) &&
                (!value.sourceVersion ||
                  !assessment.sourceSha256 ||
                  value.sourceVersion === assessment.sourceSha256) &&
                (!value.referenceVersion ||
                  !assessment.referenceSha256 ||
                  value.referenceVersion === assessment.referenceSha256))));
        const valid =
          scopeText.safeParse(value.id).success ||
          (kind === 'visual-assessment-intent' && requestText.safeParse(value.id).success);
        out.push({
          kind,
          value,
          requestId,
          jobId,
          sourceVersion,
          referenceVersion,
          ...(comparison?.success ? { comparison: comparison.data } : {}),
          ...(window?.success ? { window: window.data } : {}),
          ...(attachmentAudio?.success ? { attachmentAudio: attachmentAudio.data } : {}),
          valid:
            valid &&
            comparisonBindingValid &&
            (kind !== 'reference-window-observation-intent' || window?.success === true) &&
            (kind !== 'video-observation-intent' || videoObservationIntentSchema.safeParse(value).success) &&
            (kind !== 'playtest-audio-observation-intent' ||
              audioIntentSchema.safeParse(value).success) &&
            (attachmentAudio === undefined ||
              (attachmentAudio.success && sha256.safeParse(sourceVersion).success)) &&
            requestText.safeParse(requestId).success &&
            scopeText.safeParse(value.sessionId).success &&
            (value.ownerId === undefined || value.ownerId === this.options.owner) &&
            (value.runId === undefined || scopeText.safeParse(value.runId).success) &&
            (jobId === undefined || z.uuid().safeParse(jobId).success),
          cacheKey: hash([
            this.options.owner,
            this.options.backend,
            input.goalId,
            input.contractHash,
            input.projectId,
            kind,
            value,
            assessment,
          ]),
        });
      }
    return out;
  }
  async reconcile(input: PerceptionReconciliationInput): Promise<PerceptionReconciliationResult> {
    input.signal?.throwIfAborted();
    const intents = this.collect(input),
      receipts: PerceptionIntentReceipt[] = new Array(intents.length);
    const checkedJobs = new Map<string, JobReceipt>();
    let lookupCount = 0,
      cacheHits = 0,
      cursor = 0;
    const unresolved = (
      intent: BoundIntent,
      reason: PerceptionIntentReceipt['reason'],
    ): PerceptionIntentReceipt => ({
      id: intent.requestId,
      intentId: intent.value.id,
      source: intent.kind,
      requestId: intent.requestId,
      ...(intent.jobId ? { jobId: intent.jobId } : {}),
      status: 'unknown',
      receiptSource: 'unresolved',
      reason,
      observedAt: new Date().toISOString(),
      cachedTerminal: false,
    });
    const accepted = (
      intent: BoundIntent,
      job: JobReceipt,
      receiptSource: PerceptionIntentReceipt['receiptSource'],
      observedAt = new Date().toISOString(),
    ): PerceptionIntentReceipt => {
      checkedJobs.set(intent.cacheKey, job);
      return {
        id: job.id,
        intentId: intent.value.id,
        source: intent.kind,
        requestId: job.requestId,
        jobId: job.id,
        status: job.status,
        receiptSource,
        inputSha256: job.inputSha256,
        observedAt,
        cachedTerminal: receiptSource === 'terminal_cache',
      };
    };
    const cache = (intent: BoundIntent, job: JobReceipt) => {
      this.terminalCache.delete(intent.cacheKey);
      if (!terminal(job.status)) return;
      this.terminalCache.set(intent.cacheKey, { job, observedAt: new Date().toISOString() });
      while (this.terminalCache.size > this.maxTerminalEntries)
        this.terminalCache.delete(this.terminalCache.keys().next().value!);
    };
    const parse = (value: unknown, intent: BoundIntent) => {
      if (
        value &&
        typeof value === 'object' &&
        'ownerId' in value &&
        value.ownerId !== this.options.owner
      )
        return undefined;
      const parsed = receiptSchema.safeParse(value);
      return parsed.success && this.matches(parsed.data, intent, input) ? parsed.data : undefined;
    };
    const one = async (intent: BoundIntent): Promise<PerceptionIntentReceipt> => {
      input.signal?.throwIfAborted();
      if (!intent.valid) return unresolved(intent, 'invalid_intent');
      // A Main-session ID alone cannot bind an old comparison to this Goal/run.
      // Keep the original unknown; never infer a Task or resubmit to fill scope.
      if (intent.kind === 'visual-comparison-intent' && !intent.value.runId)
        return unresolved(intent, 'ambiguous');
      const matches = input.recentJobs.filter(
        (value) =>
          !!value &&
          typeof value === 'object' &&
          ((intent.jobId !== undefined && 'id' in value && value.id === intent.jobId) ||
            ('requestId' in value && value.requestId === intent.requestId)),
      );
      let listed: JobReceipt | undefined;
      if (matches.length) {
        if (matches.length !== 1) {
          this.terminalCache.delete(intent.cacheKey);
          return unresolved(intent, 'conflicting_receipts');
        }
        listed = parse(matches[0], intent);
        if (!listed) {
          this.terminalCache.delete(intent.cacheKey);
          return unresolved(intent, 'identity_mismatch');
        }
        if (intent.jobId !== undefined) {
          cache(intent, listed);
          return accepted(intent, listed, 'recent_list');
        }
        // A singleton in a UI-bounded list does not establish global request
        // uniqueness. Only exact lookup (or its prior settled identity) can do so.
        const prior = this.terminalCache.get(intent.cacheKey);
        if (prior && terminal(listed.status) && sameIdentity(prior.job, listed)) {
          cacheHits++;
          cache(intent, listed);
          return accepted(intent, listed, 'recent_list');
        }
        this.terminalCache.delete(intent.cacheKey);
      }
      const prior = this.terminalCache.get(intent.cacheKey);
      if (prior && !listed && this.matches(prior.job, intent, input)) {
        cacheHits++;
        return accepted(intent, prior.job, 'terminal_cache', prior.observedAt);
      }
      const release = await this.acquire(input.signal);
      try {
        input.signal?.throwIfAborted();
        const settled = this.terminalCache.get(intent.cacheKey);
        if (
          settled &&
          this.matches(settled.job, intent, input) &&
          (!listed || (terminal(listed.status) && sameIdentity(settled.job, listed)))
        ) {
          cacheHits++;
          return accepted(intent, settled.job, 'terminal_cache', settled.observedAt);
        }
        const query = new URLSearchParams({
          requestId: intent.requestId,
          projectId: input.projectId,
          sessionId: intent.value.sessionId,
        });
        if (intent.value.runId) query.set('runId', intent.value.runId);
        const path = intent.jobId
          ? '/api/perception/' + encodeURIComponent(intent.jobId)
          : '/api/perception/by-request?' + query.toString();
        lookupCount++;
        const value = await input.get(
          path,
          input.signal
            ? AbortSignal.any([input.signal, AbortSignal.timeout(15000)])
            : AbortSignal.timeout(15000),
        );
        input.signal?.throwIfAborted();
        const job = parse(value, intent);
        if (!job) return unresolved(intent, 'invalid_receipt');
        if (listed && !sameIdentity(job, listed)) {
          this.terminalCache.delete(intent.cacheKey);
          return unresolved(intent, 'conflicting_receipts');
        }
        cache(intent, job);
        return accepted(intent, job, intent.jobId ? 'exact_job' : 'exact_request');
      } catch (error) {
        if (input.signal?.aborted) input.signal.throwIfAborted();
        const status =
          (error as { statusCode?: number; status?: number }).statusCode ??
          (error as { status?: number }).status;
        return unresolved(
          intent,
          status === 404 ? 'not_found' : status === 409 ? 'ambiguous' : 'transport_error',
        );
      } finally {
        release();
      }
    };
    const workers = Array.from({ length: Math.min(this.concurrency, intents.length) }, async () => {
      for (;;) {
        input.signal?.throwIfAborted();
        const index = cursor++;
        if (index >= intents.length) return;
        receipts[index] = await one(intents[index]);
      }
    });
    const settled = await Promise.allSettled(workers);
    input.signal?.throwIfAborted();
    const failure = settled.find((value) => value.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    const current = new Map(
      this.collect(input).map((intent) => [intent.kind + '\0' + intent.value.id, intent]),
    );
    for (const [index, intent] of intents.entries())
      if (current.get(intent.kind + '\0' + intent.value.id)?.cacheKey !== intent.cacheKey) {
        const fresh = current.get(intent.kind + '\0' + intent.value.id),
          job = checkedJobs.get(intent.cacheKey);
        this.terminalCache.delete(intent.cacheKey);
        // A concurrent read-only adapter may attach this exact receipt. All
        // original input fields and the fresh authenticated binding must agree.
        if (
          fresh?.valid &&
          job &&
          originalInput(fresh.value) === originalInput(intent.value) &&
          (!intent.jobId || fresh.jobId === intent.jobId) &&
          this.matches(job, fresh, input)
        )
          cache(fresh, job);
        else receipts[index] = unresolved(intent, 'intent_changed');
      }
    return {
      receipts,
      pending: receipts.filter((value) => !terminal(value.status)),
      lookupCount,
      cacheHits,
    };
  }
}
