import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  PlaytestCondition, PlaytestJob, PlaytestObservationEvidence,
} from '../../packages/shared/types.ts';
import { verifiedArtifactBytes } from './engine-files.ts';
import { playtestConditionMatches } from './playtest-conditions.ts';
import { playtestCaptureTargetIdPattern } from './assessment-sampling.ts';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const pageChars = 3000;
const archiveBytes = 32 * 1024;
function must(value: unknown, reason: string): asserts value {
  if (!value) throw Object.assign(Error(reason), {
    code: 'PLAYTEST_ORIGINAL_STATE_INVALID', statusCode: 409, grantsAcceptance: false,
  });
}
const originalStateSchema = z.object({
  version: z.literal('playtest-observed-state-v1'),
  playtestId: z.string().min(1),
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1).optional(),
  sourceSha256: sha,
  provenance: z.literal('game-declared-untrusted'),
  observationId: z.string().min(1),
  observedAt: z.string().min(1),
  step: z.number().int().nonnegative(),
  state: z.record(z.string(), z.unknown()).nullable(),
  captureTarget: z.object({
    id: z.string().min(1), firstObservationId: z.string().min(1),
    observedForMs: z.number().int().nonnegative(),
  }).strict().optional(),
  note: z.string().max(500),
}).strict();
export const originalPlaytestStateSelection = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('stop') }).strict(),
  z.object({ kind: z.literal('prerequisite') }).strict(),
  z.object({ kind: z.literal('assertion'), index: z.number().int().min(0).max(11) }).strict(),
  z.object({ kind: z.literal('capture-target'),
    id: z.string().regex(new RegExp('^' + playtestCaptureTargetIdPattern + '$(?![\\s\\S])', 'u')) }).strict(),
]);
export type OriginalPlaytestStateSelection = z.infer<typeof originalPlaytestStateSelection>;

/** Host-selected original archive only. No caller-selected paths, expressions,
 * current state, substitute screenshot or reconstructed observation is read. */
function selected(job: PlaytestJob, selection: OriginalPlaytestStateSelection): {
  evidence?: PlaytestObservationEvidence; ref: string; conditions: PlaytestCondition[];
} {
  switch (selection.kind) {
    case 'stop':
      must(job.stopWhen, '原试玩没有声明停点。');
      return { evidence: job.stopEvidence?.match, ref: 'stop-match.json', conditions: job.stopWhen.all };
    case 'prerequisite':
      must(job.stopWhen?.after, '原试玩没有声明前置停点。');
      return { evidence: job.stopAfterEvidence, ref: 'stop-after.json', conditions: job.stopWhen.after };
    case 'assertion': {
      const assertion = job.assertions[selection.index];
      must(assertion, '原试玩没有该编号的断言。');
      return { evidence: assertion.evidence, ref: 'assertion-' + selection.index + '.json',
        conditions: [assertion] };
    }
    case 'capture-target': {
      const target = job.captureTargets?.find(value => value.id === selection.id);
      must(target, '原试玩没有该截图目标。');
      return { evidence: target.evidence, ref: 'capture-target-' + target.id + '.json',
        conditions: target.all };
    }
  }
}

/** Shared physical archive verification. Conditions remain game-declared data;
 * a correctly recorded true condition is not independent gameplay acceptance. */
export async function readOriginalPlaytestStateArchive(
  directory: string, job: PlaytestJob, evidence: PlaytestObservationEvidence | undefined,
  ref: string, conditions: readonly PlaytestCondition[],
) {
  must(new RegExp('^(?:stop-match|stop-after|assertion-(?:[0-9]|1[01])|capture-target-' +
    playtestCaptureTargetIdPattern + ')\\.json$(?![\\s\\S])', 'u').test(ref),
    '原状态档案编号无效。');
  must(evidence && evidence.evidenceRef === ref && evidence.sourceSha256 === job.sourceSha256 &&
    evidence.provenance === 'game-declared-untrusted' &&
    Number.isSafeInteger(evidence.evidenceBytes) && evidence.evidenceBytes > 0 &&
    evidence.evidenceBytes <= archiveBytes && sha.safeParse(evidence.evidenceSha256).success,
  '原状态档案缺少完整绑定或超出有界大小。');
  const bytes = await verifiedArtifactBytes(join(directory, ref), {
    bytes: evidence.evidenceBytes, sha256: evidence.evidenceSha256,
  });
  const parsed = originalStateSchema.safeParse(JSON.parse(bytes.toString('utf8')));
  must(parsed.success, '原状态档案结构无效。');
  const observed = parsed.data;
  must(observed.playtestId === job.id && observed.projectId === job.projectId &&
    observed.sessionId === job.sessionId && observed.runId === job.runId &&
    observed.sourceSha256 === job.sourceSha256 && observed.observationId === evidence.observationId &&
    observed.observedAt === evidence.observedAt && observed.step === evidence.step &&
    Buffer.byteLength(JSON.stringify(observed.state)) <= 24000 &&
    conditions.every(condition => playtestConditionMatches(condition, observed.state ?? undefined)),
  '原状态档案的归属、版本、观察或条件不符。');
  return { bytes, observed, evidence };
}

/** An authenticated original input/trace reader supplies this exact observed
 * state. Hashes alone, model-authored data and a current Goal checkpoint cannot
 * establish this parent relationship. This interface is host-internal. */
export interface OriginalPlaytestStateParent {
  playtestId: string;
  projectId: string;
  sessionId: string;
  runId?: string;
  sourceSha256: string;
  requestSha256: string;
  inputSha256: string;
  traceSha256: string;
  observationId: string;
  state: Record<string, unknown> | null;
}

/** Exact UTF-16 pages of one sealed original observation. Every page rereads
 * original bytes and its authenticated input/trace parent. A failed or partial
 * run remains unknown; no fabricated passed-run recipe is requested for it. */
export async function originalPlaytestStatePage(input: {
  directory: string;
  job: PlaytestJob;
  selection: OriginalPlaytestStateSelection;
  offset?: number;
  snapshot?: string;
  signal?: AbortSignal;
  assertRecordsCurrent: () => void;
  authenticateParent: (observationId: string) => Promise<OriginalPlaytestStateParent>;
}) {
  const { job, signal } = input;
  signal?.throwIfAborted();
  input.assertRecordsCurrent();
  const selection = originalPlaytestStateSelection.parse(input.selection);
  const offset = input.offset ?? 0;
  must(Number.isSafeInteger(offset) && offset >= 0 &&
    (input.snapshot === undefined || sha.safeParse(input.snapshot).success),
  '原状态分页游标或快照无效。');
  const base = {
    protocol: 'playtest-original-state-page-v1' as const,
    playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId,
    runId: job.runId, sourceSha256: job.sourceSha256, selection,
    provenance: 'game-declared-untrusted' as const,
    wholeGameVerified: false as const, grantsPermissions: false as const,
    grantsAcceptance: false as const,
  };
  if (job.status !== 'passed' || !job.endedAt) {
    input.assertRecordsCurrent();
    return { ...base, status: 'unknown' as const, runStatus: job.status,
      reason: 'original-run-not-completely-passed',
      ...(job.error ? { originalError: job.error } : {}) };
  }
  const choice = selected(job, selection);
  if (!choice.evidence) {
    input.assertRecordsCurrent();
    return { ...base, status: 'unknown' as const, runStatus: job.status,
      reason: 'no-sealed-original-state-for-selection' };
  }
  const original = await readOriginalPlaytestStateArchive(
    input.directory, job, choice.evidence, choice.ref, choice.conditions,
  );
  const parent = await input.authenticateParent(original.observed.observationId);
  must(parent.playtestId === job.id && parent.projectId === job.projectId &&
    parent.sessionId === job.sessionId && parent.runId === job.runId &&
    parent.sourceSha256 === job.sourceSha256 &&
    parent.observationId === original.observed.observationId &&
    [parent.requestSha256, parent.inputSha256, parent.traceSha256].every(v => sha.safeParse(v).success) &&
    digest(parent.state) === digest(original.observed.state),
  '原状态档案与实际原请求、输入或轨迹观察不符。');
  const snapshot = hash(original.bytes), text = original.bytes.toString('utf8');
  must((input.snapshot === undefined || input.snapshot === snapshot) && offset <= text.length,
    '原状态快照已变化或分页游标越界。');
  const after = await readOriginalPlaytestStateArchive(
    input.directory, job, choice.evidence, choice.ref, choice.conditions,
  );
  signal?.throwIfAborted();
  input.assertRecordsCurrent();
  must(original.bytes.equals(after.bytes) && digest(parent) === digest(
    await input.authenticateParent(original.observed.observationId)),
  '原状态读取期间档案或实际输入/轨迹父记录已变化。');
  signal?.throwIfAborted();
  input.assertRecordsCurrent();
  const page = text.slice(offset, offset + pageChars);
  const { state: _state, ...binding } = parent;
  return { ...base, status: 'observed' as const, parent: binding,
    original: { ref: choice.ref, sha256: snapshot, bytes: original.bytes.length },
    snapshot, offset, text: page, totalChars: text.length,
    nextOffset: offset + page.length < text.length ? offset + page.length : null };
}
