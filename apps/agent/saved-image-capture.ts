import { isDeepStrictEqual } from 'node:util';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import {
  finalAssessmentCapturePhase, maxPlaytestCaptureTargets, maxRetainedPlaytestCaptures,
  playtestCaptureTargetIdPattern,
} from './assessment-sampling.ts';

const object = (v: unknown): Record<string, any> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : undefined;
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const sampleId = (v: unknown): v is string =>
  typeof v === 'string' && /^capture-\d{1,12}$/u.test(v);
const target = new RegExp('^target:(' + playtestCaptureTargetIdPattern + ')$', 'u');

/** Join the native image tool's locator to its original saved pixels. It may
 * describe a failed experiment or old source; this binding grants no quality
 * verdict. Original screenshot bytes are separate from model transport bytes.
 * Legacy final results omit capture metadata, so use only native saved final
 * SHA/time plus the already authenticated original image intent. */
export function boundSavedImageCapture(
  job: PlaytestJob, args: Record<string, unknown>, value: Record<string, unknown>,
  original: { sha256: string; bytes: number },
) {
  const selector = args.captureId ?? 'final';
  if (typeof selector !== 'string' ||
    !sha(job.sourceSha256) || value.sourceVersion !== job.sourceSha256 ||
    value.playtestId !== job.id || args.playtestId !== job.id ||
    !sha(original.sha256) || !Number.isSafeInteger(original.bytes) || original.bytes <= 0 ||
    value.imageBytes !== original.bytes ||
    job.captures && (!Array.isArray(job.captures) || job.captures.length > maxRetainedPlaytestCaptures))
    return;
  let selected = selector, evidence: Record<string, any> | undefined;
  if (selector === 'stop') {
    evidence = object(job.stopEvidence?.match);
    if (!job.stopWhen || !evidence || !isDeepStrictEqual(value.stageEvidence, job.stopEvidence) ||
      value.captureTarget !== undefined) return;
  } else if (target.test(selector)) {
    const targetId = target.exec(selector)![1];
    if (!Array.isArray(job.captureTargets) || job.captureTargets.length > maxPlaytestCaptureTargets) return;
    const matches = job.captureTargets.filter(t => t.id === targetId);
    evidence = object(matches[0]?.evidence);
    if (matches.length !== 1 || !evidence || value.captureTarget !== selector ||
      !isDeepStrictEqual(value.stageEvidence, evidence)) return;
  } else if (selector !== 'final' && !sampleId(selector)) return;
  if (evidence) {
    if (evidence.provenance !== 'game-declared-untrusted' ||
      evidence.sourceSha256 !== job.sourceSha256 || !sha(evidence.captureSha256) ||
      typeof evidence.observationId !== 'string' || !evidence.observationId ||
      value.stageProvenance !== 'game-declared-untrusted' ||
      value.selectedCaptureId !== evidence.captureId ||
      (evidence.captureId !== 'final' && !sampleId(evidence.captureId))) return;
    selected = evidence.captureId;
  } else if (value.stageEvidence !== undefined || value.captureTarget !== undefined ||
    value.stageProvenance !== undefined) return;
  if (value.selectedCaptureId !== undefined && value.selectedCaptureId !== selected) return;
  const returned = object(value.capture);
  let seconds: number | undefined, phase: string | undefined;
  if (selected === 'final') {
    if (job.screenshotSha256 !== original.sha256 ||
      job.finalCaptureSeconds !== undefined && !time(job.finalCaptureSeconds) ||
      evidence && (evidence.captureKind !== 'final-png' ||
        evidence.captureSha256 !== job.screenshotSha256)) return;
    seconds = job.finalCaptureSeconds;
    phase = finalAssessmentCapturePhase(job);
    if (returned && (returned.id !== 'final' || returned.sha256 !== original.sha256 ||
      returned.bytes !== original.bytes || returned.sourceSha256 !== job.sourceSha256 ||
      returned.seconds !== seconds || returned.phase !== phase)) return;
    if (value.capture !== undefined && !returned) return;
  } else {
    const matches = job.captures?.filter(c => c.id === selected) || [];
    const saved = matches[0];
    if (matches.length !== 1 || !saved || !returned ||
      !isDeepStrictEqual(returned, saved) ||
      saved.sha256 !== original.sha256 || saved.bytes !== original.bytes ||
      saved.sourceSha256 !== job.sourceSha256 || !time(saved.seconds) ||
      evidence && (evidence.captureKind !== 'sample-jpeg' ||
        evidence.captureSha256 !== saved.sha256 ||
        evidence.observationId !== saved.observationId)) return;
    seconds = saved.seconds;
    phase = saved.phaseProvenance === 'game-declared-untrusted' ? saved.phase : undefined;
  }
  return {
    playtestId: job.id, id: selected, sha256: original.sha256,
    ...(seconds !== undefined ? { seconds } : {}),
    ...(evidence ? { requestedSelector: selector } : {}),
    ...(typeof phase === 'string' ? {
      declaredPhase: phase, phaseProvenance: 'game-declared-untrusted' as const,
    } : {}),
  };
}
