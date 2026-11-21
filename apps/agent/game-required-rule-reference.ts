import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { perceptionResult, type PerceptionJob, type ReferenceMedia } from '../../packages/shared/perception.ts';
import { requiredRuleHash, requiredRuleDigest } from './game-required-rule-source.ts';
import { authenticatePerceptionOriginalArchive } from './perception-original-archive.ts';
import { perceptionNativeOriginalsProtocol } from '../../packages/shared/perception-originals.ts';

export interface RequiredRuleReferenceCandidate {
  referenceId: string;
  origin: 'overview' | 'still-window' | 'audio-window' | 'video-window' | 'invalid-window';
  originIndex: number;
  original: unknown;
  jobId?: string;
  purpose?: 'vision' | 'audio';
}
export interface RequiredRuleReferenceReceipt {
  httpStatus: number;
  responseText: string;
}
type RecordedArchive = ReturnType<typeof authenticatePerceptionOriginalArchive>;
export interface RequiredRuleReferenceEvidence {
  protocol: 'lightmao-required-rule-reference-originals-v1';
  backendSha256: string;
  sources: Array<{ referenceId: string; status: 'authenticated' | 'unavailable';
    sourceSha256?: string; reason?: string; original?: unknown }>;
  candidates: Array<RequiredRuleReferenceCandidate & {
    status: 'authenticated' | 'unavailable'; reason?: string;
    inputValidation?: string;
    receipt?: RequiredRuleReferenceReceipt & { responseSha256: string };
    providerArchive?: {
      status: 'unavailable' | RecordedArchive['status'];
      reason?: string;
      receipt?: { ref: string; httpStatus: number; responseSha256: string; responseBytes: number };
      originals?: RecordedArchive;
      nativeRecordPresent?: boolean;
    };
  }>;
  /** An HTTP job receipt binds the backend's reported output SHA. It is not
   * an independently authenticated provider request/response archive. */
  providerArchiveValidation: 'not-authenticated' | 'recorded-archives-authenticated';
  responseEnvelopeValidation: 'not-archived' | 'not-authenticated' | 'complete-native-response-authenticated';
}
const object = (raw: unknown): Record<string, unknown> | undefined =>
  raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown> : undefined;

/** Enumerate raw selected-reference addresses BEFORE compatibility filtering.
 * A corrupt, old-version, unsubmitted or duplicate row remains a candidate. */
export function requiredRuleReferenceCandidates(
  store: Pick<Store, 'list'>, owner: string, reference: Pick<ReferenceMedia, 'id' | 'analyses'>,
): RequiredRuleReferenceCandidate[] {
  const rows: RequiredRuleReferenceCandidate[] = [];
  for (const [originIndex, original] of (reference.analyses || []).entries()) {
    const row = object(original);
    rows.push({ referenceId: reference.id, origin: 'overview', originIndex, original,
      ...(typeof row?.jobId === 'string' ? { jobId: row.jobId } : {}),
      ...(row?.purpose === 'vision' || row?.purpose === 'audio' ? { purpose: row.purpose } : {}) });
  }
  for (const kind of ['reference-window-observation-intent', 'video-observation-intent']) {
    // Sort full original rows, not only accepted job IDs. Stable duplicate
    // positions are retained even when they address the same backend job.
    const originals = store.list(kind, owner).filter(raw => object(raw)?.referenceId === reference.id)
      .toSorted((a, b) => requiredRuleHash(a).localeCompare(requiredRuleHash(b)));
    for (const [originIndex, original] of originals.entries()) {
      const row = object(original)!;
      const purpose = kind === 'video-observation-intent' ? 'vision' : row.purpose;
      const origin = kind === 'video-observation-intent' ? 'video-window'
        : purpose === 'vision' ? 'still-window' : purpose === 'audio' ? 'audio-window' : 'invalid-window';
      rows.push({ referenceId: reference.id, origin, originIndex, original,
        ...(typeof row.jobId === 'string' ? { jobId: row.jobId } : {}),
        ...(purpose === 'vision' || purpose === 'audio' ? { purpose } : {}) });
    }
  }
  return rows;
}

export interface RequiredRuleReferenceHost {
  store: Pick<Store, 'list'>;
  owner: string; projectId: string; selectedReferenceIds: readonly string[]; backendSha256: string;
  get: (id: string) => ReferenceMedia;
  authenticateSource: (reference: ReferenceMedia, signal: AbortSignal) => Promise<void>;
  authenticateInputs: (reference: ReferenceMedia, candidate: RequiredRuleReferenceCandidate,
    job: PerceptionJob | undefined, signal: AbortSignal) => Promise<string>;
  /** Only GET an existing address. No revalidation, decoder, repair or POST. */
  readReceipt: (jobId: string, signal: AbortSignal) => Promise<RequiredRuleReferenceReceipt>;
  /** Exact original GET retained separately so media bytes do not overwhelm
   * the bounded source extraction packet. The archive itself stays readable. */
  readArchive: (jobId: string, signal: AbortSignal) => Promise<RequiredRuleReferenceReceipt & { ref: string }>;
}

/** Host originals are read twice around GETs and once before return. Failed
 * inputs are retained as gaps; successful rows cannot hide selected failures. */
export async function loadRequiredRuleReferenceEvidence(host: RequiredRuleReferenceHost, signal: AbortSignal) {
  const ids = [...new Set(host.selectedReferenceIds)].sort();
  if (ids.length > 8) throw Error('必需规则参考超过8份；未截断');
  const references: Array<{ ownerId: string; media: ReferenceMedia }> = [];
  const perceptions: Array<{ ownerId: string; job: PerceptionJob }> = [];
  const evidence: RequiredRuleReferenceEvidence = {
    protocol: 'lightmao-required-rule-reference-originals-v1', backendSha256: host.backendSha256,
    sources: [], candidates: [], providerArchiveValidation: 'not-authenticated',
    responseEnvelopeValidation: 'not-archived',
  };
  const pins: Array<{ media: ReferenceMedia; candidates: RequiredRuleReferenceCandidate[] }> = [];
  for (const id of ids) {
    signal.throwIfAborted();
    let media: ReferenceMedia | undefined;
    try {
      media = structuredClone(host.get(id));
      if (media.id !== id || media.projectId !== host.projectId || media.status !== 'ready')
        throw Error('原参考记录不属于当前ready项目范围');
      await host.authenticateSource(media, signal);
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : '原参考无法认证';
      evidence.sources.push({ referenceId: id, status: 'unavailable',
        reason, ...(media ? { original: media } : {}) });
      for (const candidate of requiredRuleReferenceCandidates(host.store, host.owner, media || { id }))
        evidence.candidates.push({ ...candidate, status: 'unavailable', reason });
      continue;
    }
    const candidates = requiredRuleReferenceCandidates(host.store, host.owner, media);
    pins.push({ media, candidates });
    references.push({ ownerId: host.owner, media });
    evidence.sources.push({ referenceId: id, status: 'authenticated', sourceSha256: media.sha256 });
    for (const candidate of candidates) {
      signal.throwIfAborted();
      let receipt: RequiredRuleReferenceEvidence['candidates'][number]['receipt'];
      try {
        if (!candidate.jobId || !z.uuid().safeParse(candidate.jobId).success || !candidate.purpose)
          throw Error('原任务地址/模态无效或尚未提交');
        const before = await host.authenticateInputs(media, candidate, undefined, signal);
        const raw = await host.readReceipt(candidate.jobId, signal);
        if (typeof raw.responseText !== 'string' || Buffer.byteLength(raw.responseText) > 1_000_000)
          throw Error('原后端GET回复超过边界；未截断');
        receipt = { ...raw, responseSha256: requiredRuleDigest(raw.responseText) };
        if (!Number.isInteger(raw.httpStatus) || raw.httpStatus < 200 || raw.httpStatus >= 300)
          throw Error('原后端任务GET失败');
        const job = JSON.parse(raw.responseText) as PerceptionJob;
        if (!job || job.id !== candidate.jobId || job.projectId !== host.projectId ||
          job.purpose !== candidate.purpose || job.sourceVersion !== media.sha256 ||
          job.referenceVersion !== undefined || job.status !== 'completed' ||
          !z.string().regex(/^[a-f0-9]{64}$/u).safeParse(job.outputSha256).success)
          throw Error('原后端任务未完成或来源/模态/输出SHA不符');
        perceptionResult.parse(job.result);
        if (job.visualScore !== undefined || job.assetPromptReview !== undefined ||
          job.audioFidelityReview !== undefined || job.videoMotionReview !== undefined ||
          job.result?.scores !== undefined || job.result?.assetPromptReview !== undefined ||
          job.result?.audioFidelityReview !== undefined || job.result?.videoMotionReview !== undefined)
          throw Error('原参考任务混入实现评审或评分');
        const after = await host.authenticateInputs(media, candidate, job, signal);
        if (before !== after) throw Error('原任务GET期间保存输入变化');
        let providerArchive: NonNullable<RequiredRuleReferenceEvidence['candidates'][number]['providerArchive']> =
          { status: 'unavailable' };
        try {
          const raw = await host.readArchive(candidate.jobId, signal);
          providerArchive.receipt = { ref: raw.ref, httpStatus: raw.httpStatus,
            responseSha256: requiredRuleDigest(raw.responseText), responseBytes: Buffer.byteLength(raw.responseText) };
          if (raw.httpStatus !== 200) throw Error('原模型档案GET不可用');
          const packet = JSON.parse(raw.responseText);
          if (packet.protocol === perceptionNativeOriginalsProtocol &&
            (packet.responseEnvelope === 'native-record-present' ||
              packet.records?.some((row: any) => row.kind === 'perception-native-response')))
            providerArchive.nativeRecordPresent = true;
          providerArchive = { ...providerArchive,
            status: 'recorded-archives-authenticated',
            originals: authenticatePerceptionOriginalArchive(raw.responseText, host.owner, job) };
          if (await host.authenticateInputs(media, candidate, job, signal) !== after)
            throw Error('原模型档案GET期间保存输入变化');
        } catch (error) {
          signal.throwIfAborted();
          providerArchive = { status: 'unavailable',
            ...(providerArchive.nativeRecordPresent ? { nativeRecordPresent: true } : {}),
            ...(providerArchive.receipt ? { receipt: providerArchive.receipt } : {}),
            reason: error instanceof Error ? error.message : '原模型档案无法认证' };
        }
        const previous = perceptions.find(row => row.job.id === job.id);
        if (previous && requiredRuleHash(previous.job) !== requiredRuleHash(job))
          throw Error('同一原后端任务返回冲突原件');
        if (!previous) perceptions.push({ ownerId: host.owner, job });
        evidence.candidates.push({ ...candidate, status: 'authenticated', inputValidation: after, receipt, providerArchive });
      } catch (error) {
        signal.throwIfAborted();
        evidence.candidates.push({ ...candidate, status: 'unavailable', ...(receipt ? { receipt } : {}),
          reason: error instanceof Error ? error.message : '原观察来源无法认证' });
      }
    }
  }
  for (const pin of pins) {
    signal.throwIfAborted();
    if (requiredRuleHash(host.get(pin.media.id)) !== requiredRuleHash(pin.media) ||
      requiredRuleHash(requiredRuleReferenceCandidates(host.store, host.owner, pin.media)) !== requiredRuleHash(pin.candidates))
      throw Error('必需规则读取期间原参考或完整任务索引变化；未交付快照');
    await host.authenticateSource(pin.media, signal);
    // Authenticate every accepted input again, including unobserved frames.
    for (const row of evidence.candidates.filter(row =>
      row.referenceId === pin.media.id && row.status === 'authenticated')) {
      const job = perceptions.find(item => item.job.id === row.jobId)!.job;
      if (await host.authenticateInputs(pin.media, row, job, signal) !== row.inputValidation)
        throw Error('必需规则最终交付前原保存输入变化');
      if (row.providerArchive?.status === 'recorded-archives-authenticated') {
        const raw = await host.readArchive(job.id, signal);
        if (raw.httpStatus !== 200 ||
          requiredRuleDigest(raw.responseText) !== row.providerArchive.receipt?.responseSha256)
          throw Error('必需规则最终交付前原模型保存档案变化');
      }
    }
    await host.authenticateSource(pin.media, signal);
    if (requiredRuleHash(requiredRuleReferenceCandidates(host.store, host.owner, pin.media)) !== requiredRuleHash(pin.candidates))
      throw Error('必需规则最终交付前完整任务索引变化');
  }
  signal.throwIfAborted();
  if (evidence.candidates.length && evidence.sources.every(row => row.status === 'authenticated') &&
    evidence.candidates.every(row => row.status === 'authenticated' &&
      row.providerArchive?.status === 'recorded-archives-authenticated'))
    evidence.providerArchiveValidation = 'recorded-archives-authenticated';
  if (evidence.providerArchiveValidation === 'recorded-archives-authenticated' &&
    evidence.candidates.every(row =>
      row.providerArchive?.originals?.responseEnvelopeValidation === 'complete-native-response-authenticated'))
    evidence.responseEnvelopeValidation = 'complete-native-response-authenticated';
  else if (evidence.candidates.some(row => row.providerArchive?.nativeRecordPresent))
    evidence.responseEnvelopeValidation = 'not-authenticated';
  if (Buffer.byteLength(JSON.stringify(evidence)) > 480000)
    throw Error('完整原参考任务回执超过规则提取边界；未截断');
  return { references, perceptions, hostReferenceEvidence: evidence };
}
