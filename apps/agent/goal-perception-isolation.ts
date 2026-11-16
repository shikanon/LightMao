import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { PerceptionInput } from '../../packages/shared/perception.ts';
import type {
  GoalFailureRecoveryRecord,
  GoalOperationQuarantine,
} from './goal-failure-recovery.ts';
import type { PerceptionEffectContext } from './perception-effect-boundary.ts';
import { isVisualAssessmentRequestId } from './assessment-sampling.ts';
import { referenceWindowObservationIntentSchema } from './reference-window-contract.ts';
import { videoObservationIntentSchema } from './video-observation.ts';
import {
  attachmentLayerComparisonSchema,
  attachmentLayerComparisonVersion,
} from './attachment-layer-comparison.ts';
import {
  subagentExecutionRuns,
  type SubagentExecutionAttempt,
  SUBAGENT_ATTEMPT_KIND,
} from './subagent-recovery.ts';

type ReadStore = Pick<Store, 'get' | 'list' | 'db'>;
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const hex = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const toolFor = (c: PerceptionEffectContext) =>
  c.kind === 'reference-analysis'
    ? 'analyze_reference'
    : c.kind === 'image-observation' || c.kind === 'playtest-audio-observation' || c.kind === 'playtest-video-observation'
      ? 'inspect_playtest_capture'
      : 'evaluate_game_visuals';
type BoundGoal = { goal: AgentGoal; task?: SubAgentTask };
export function perceptionSubmissionGoal(
  store: ReadStore,
  owner: string,
  input: Pick<PerceptionInput, 'projectId' | 'sessionId' | 'runId'>,
): BoundGoal | undefined {
  if (!input.runId) return;
  const run = store.get<Run>('run', input.runId, owner);
  if (run) {
    if (!run.goalId) return;
    const goal = store.get<AgentGoal>('agent-goal', run.goalId, owner);
    if (
      !goal ||
      run.id !== input.runId ||
      run.workMode !== 'goal' ||
      run.projectId !== goal.projectId ||
      run.sessionId !== goal.sessionId ||
      input.projectId !== goal.projectId ||
      input.sessionId !== goal.sessionId
    )
      throw Error('Perception run does not match its original Goal');
    return { goal };
  }
  const attempt = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, input.runId, owner);
  const task = store.get<SubAgentTask>('subagent-task', attempt?.taskId ?? input.runId, owner);
  if (!task?.goalBinding) return;
  const goal = store.get<AgentGoal>('agent-goal', task.goalBinding.goalId, owner);
  if (
    !goal ||
    task.projectId !== goal.projectId ||
    task.sessionId !== goal.sessionId ||
    task.goalBinding.contractHash !== goal.contractHash ||
    ![goal.projectId, task.id].includes(input.projectId) ||
    typeof input.sessionId !== 'string' ||
    ![goal.sessionId, task.id].includes(input.sessionId) ||
    !subagentExecutionRuns(store, owner, task).has(input.runId)
  )
    throw Error('Perception child does not match its original Goal');
  return { goal, task };
}
type Original = {
  kind: string;
  purpose: 'vision' | 'score' | 'audio';
  source?: string;
  reference?: string;
  originalSha?: string;
  encoded: string[];
  ref: { kind: string; id: string; sha256: string };
};
/** Legacy still-image submissions omitted purpose. Recover only their exact
 * producer identity and image manifest; absence of audio alone is not proof. */
function legacyAttachmentVision(v: Record<string, any>, owner: string) {
  if (
    v.ownerId !== owner ||
    typeof v.projectId !== 'string' || !v.projectId ||
    typeof v.runId !== 'string' || !v.runId ||
    !z.uuid().safeParse(v.assetId).success ||
    !hex(v.sourceSha256) ||
    typeof v.question !== 'string' || !v.question ||
    v.sampledAudios !== undefined ||
    v.referenceMotion !== undefined ||
    v.candidateWindow !== undefined
  ) return false;
  const paired = v.referenceAssetId !== undefined;
  if (paired
    ? !z.uuid().safeParse(v.referenceAssetId).success || !hex(v.referenceSha256)
    : v.referenceSha256 !== undefined) return false;
  const layer = v.layerComparison === undefined
    ? undefined : attachmentLayerComparisonSchema.safeParse(v.layerComparison);
  if (layer && (!paired || !layer.success ||
    layer.data.assetSha256 !== v.sourceSha256 ||
    layer.data.referenceSha256 !== v.referenceSha256)) return false;
  const ids = [
    ...(paired ? ['reference-attachment-' + v.referenceAssetId] : []),
    'actual-attachment-' + v.assetId,
  ];
  if (
    !Array.isArray(v.sampledFrames) ||
    v.sampledFrames.length !== ids.length ||
    !v.sampledFrames.every((f: any, i: number) =>
      f && f.id === ids[i] && f.seconds === 0 && hex(f.sha256) &&
      Number.isSafeInteger(f.bytes) && f.bytes > 0 && f.bytes <= 4 * 1024 * 1024)
  ) return false;
  return v.requestId === 'attachment:' + v.id && v.id === hash(JSON.stringify([
    owner, v.projectId, v.assetId, v.sourceSha256, v.question,
    ...(paired ? [v.referenceAssetId, v.referenceSha256, 'visible-comparison-v1'] : []),
    ...(layer ? [attachmentLayerComparisonVersion, v.layerComparison] : []),
  ]));
}
function original(
  store: ReadStore,
  owner: string,
  goal: AgentGoal,
  q: GoalOperationQuarantine,
): Original | undefined {
  const request = q.requestId;
  if (!request || q.kind !== 'perception' || q.paths?.length) return;
  let kind: string, key: string, purpose: Original['purpose'];
  if (/^image-observation:[a-f0-9]{64}$/u.test(request)) {
    kind = 'image-observation-intent';
    key = request.slice('image-observation:'.length);
    purpose = 'vision';
  } else if (/^playtest-audio-observation:[a-f0-9]{64}$/u.test(request)) {
    kind = 'playtest-audio-observation-intent';
    key = request.slice('playtest-audio-observation:'.length);
    purpose = 'audio';
  } else if (isVisualAssessmentRequestId(request)) {
    kind = 'visual-assessment-intent';
    key = request;
    purpose = 'score';
  } else if (/^comparison:game-comparison-v1:[a-f0-9]{64}$/u.test(request)) {
    kind = 'visual-comparison-intent';
    key = request;
    purpose = 'vision';
  } else if (/^attachment:[a-f0-9]{64}$/u.test(request)) {
    kind = 'attachment-perception-intent';
    key = request.slice('attachment:'.length);
    purpose = 'vision';
  } else if (/^reference:[a-f0-9-]{36}:(vision|audio)$/u.test(request)) {
    kind = 'reference-media';
    key = request.split(':')[1];
    purpose = request.endsWith(':audio') ? 'audio' : 'vision';
  } else if (/^reference-window:[a-f0-9]{64}$/u.test(request)) {
    kind = 'reference-window-observation-intent';
    key = request.slice('reference-window:'.length);
    purpose = 'vision';
  } else if (/^video-observation:[a-f0-9]{64}$/u.test(request)) {
    kind = 'video-observation-intent';
    key = request.slice('video-observation:'.length);
    purpose = 'vision';
  } else return;
  const row = store.db
    .prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
    .get(kind, owner, key) as { data: string } | undefined;
  if (!row) return;
  const v = JSON.parse(row.data);
  const video = kind === 'video-observation-intent' ? videoObservationIntentSchema.safeParse(v) : undefined;
  if (video && (!video.success || video.data.id !== key || video.data.ownerId !== owner)) return;
  const window = kind === 'reference-window-observation-intent'
    ? referenceWindowObservationIntentSchema.safeParse(v)
    : undefined;
  if (window) {
    if (!window.success) return;
    purpose = window.data.purpose;
  }
  if (
    v.id !== key ||
    (v.ownerId !== undefined && v.ownerId !== owner) ||
    (v.requestId !== undefined && v.requestId !== request)
  )
    return;
  const privateTask =
    typeof v.sessionId === 'string'
      ? store.get<SubAgentTask>('subagent-task', v.sessionId, owner)
      : undefined;
  const taskScope =
    !!privateTask &&
    privateTask.goalBinding?.goalId === goal.id &&
    privateTask.projectId === goal.projectId &&
    privateTask.sessionId === goal.sessionId;
  const scopedProject =
    v.projectId === goal.projectId ||
    (v.projectId === undefined && v.sessionId === goal.sessionId) ||
    (taskScope && v.projectId === privateTask!.id);
  const scopedSession = v.sessionId === goal.sessionId || kind === 'reference-media' || taskScope;
  if (!scopedProject || !scopedSession) return;
  if (v.runId) {
    const bound = perceptionSubmissionGoal(store, owner, {
      projectId: v.projectId ?? goal.projectId,
      sessionId: v.sessionId,
      runId: v.runId,
    });
    if (bound?.goal.id !== goal.id) return;
  }
  if (kind === 'attachment-perception-intent') {
    if (v.purpose === undefined) {
      if (!legacyAttachmentVision(v, owner)) return;
      purpose = 'vision';
    } else {
      if (!['vision', 'audio'].includes(v.purpose)) return;
      purpose = v.purpose;
    }
  } else if (v.purpose !== undefined && v.purpose !== purpose) return;
  const marker =
    kind === 'visual-assessment-intent' || kind === 'visual-comparison-intent'
      ? store.get<any>(
          kind === 'visual-assessment-intent' ? 'visual-assessment' : 'visual-comparison',
          key,
          owner,
        )
      : undefined;
  if (
    marker &&
    (marker.id !== key || (marker.projectId !== undefined && marker.projectId !== goal.projectId))
  )
    return;
  const source =
    v.sourceVersion ??
    v.sourceSha256 ??
    (kind === 'reference-media' ? v.sha256 : marker?.sourceSha256);
  const bare = q.id.startsWith('perception:') ? q.id.slice('perception:'.length) : undefined;
  const originalJobs = [
    v.jobId,
    marker?.jobId,
    ...(Array.isArray(v.analyses)
      ? v.analyses.filter((a: any) => a.purpose === purpose).map((a: any) => a.jobId)
      : []),
  ].filter((id): id is string => typeof id === 'string');
  if (
    !bare ||
    (bare !== request && !originalJobs.includes(bare)) ||
    (q.receiptRef !== undefined && q.receiptRef !== bare && q.receiptRef !== request)
  )
    return;
  const reference = v.referenceVersion ?? v.referenceSha256 ?? marker?.referenceSha256;
  const encoded: string[] = [];
  if (hex(v.transport?.encoded?.sha256)) encoded.push(v.transport.encoded.sha256);
  if (Array.isArray(v.imageProvenance))
    for (const image of v.imageProvenance)
      if (hex(image?.encoded?.sha256)) encoded.push(image.encoded.sha256);
  if (kind === 'playtest-audio-observation-intent') {
    if (hex(v.audio?.sha256)) encoded.push(v.audio.sha256);
    if (hex(v.reference?.sample?.audio?.sha256)) encoded.push(v.reference.sample.audio.sha256);
  }
  if (window?.success) {
    if (window.data.purpose === 'audio') encoded.push(window.data.sample.audio.sha256);
    else encoded.push(...window.data.sample.frames.map((f) => f.sha256));
  }
  if (video?.success) encoded.push(...video.data.expectedManifest.map((item) => item.sha256));
  return {
    kind: video?.success && video.data.mode === 'reference' ? 'reference-video-observation-intent' : kind,
    purpose,
    source: hex(source) ? source : undefined,
    reference: hex(reference) ? reference : undefined,
    originalSha: video?.success ? video.data.originalSha256 : hex(v.sha256) ? v.sha256 : undefined,
    encoded,
    ref: { kind, id: key, sha256: hash(row.data) },
  };
}
function domain(context: PerceptionEffectContext, input: PerceptionInput) {
  const request = input.requestId;
  if (input.videos) {
    return /^video-observation:[a-f0-9]{64}$/u.test(request) && input.purpose === 'vision' &&
      !input.frames.length && !input.audios.length && hex(context.originalSha256) &&
      hex(input.sourceVersion) &&
      (context.kind === 'reference-analysis'
        ? input.videos.length === 1 && input.videos[0].id === 'reference-video' &&
          input.sourceVersion === context.originalSha256 && !input.referenceVersion
        : context.kind === 'playtest-video-observation' && input.videos[0].id === 'actual-video' &&
          (input.videos.length === 1 ? !input.referenceVersion :
            input.videos.length === 2 && input.videos[1].id === 'reference-video' && hex(input.referenceVersion)));
  }
  if (context.kind === 'reference-analysis')
    return (
      (/^reference:[a-f0-9-]{36}:(vision|audio)$/u.test(request) &&
        request.endsWith(':' + input.purpose) &&
        input.purpose !== 'score') ||
      (/^reference-window:[a-f0-9]{64}$/u.test(request) &&
        input.purpose === 'vision' &&
        hex(context.originalSha256) &&
        context.originalSha256 === input.sourceVersion &&
        input.frames.length >= 2 &&
        input.frames.length <= 12 &&
        !input.audios.length &&
        input.frames.every(
          (f, i) =>
            f.id === 'reference-motion-' + i && (!i || f.seconds > input.frames[i - 1].seconds),
        )) ||
      (/^reference-window:[a-f0-9]{64}$/u.test(request) &&
        input.purpose === 'audio' &&
        hex(context.originalSha256) &&
        context.originalSha256 === input.sourceVersion &&
        !input.frames.length &&
        input.audios.length === 1 &&
        input.audios[0].id === 'reference-audio' &&
        input.audios[0].format === 'wav' &&
        input.audios[0].durationSeconds <= 12 + 1 / 24000)
    );
  if (context.kind === 'image-observation')
    return (
      /^image-observation:[a-f0-9]{64}$/u.test(request) &&
      input.purpose === 'vision' &&
      input.frames.length === 1 &&
      !input.audios.length &&
      hex(context.originalSha256)
    );
  if (context.kind === 'playtest-audio-observation') {
    const [actual, reference] = input.audios;
    return (
      /^playtest-audio-observation:[a-f0-9]{64}$/u.test(request) &&
      input.purpose === 'audio' &&
      !input.frames.length &&
      hex(context.originalSha256) &&
      ((input.audios.length === 1 && input.referenceVersion === undefined) ||
        (input.audios.length === 2 &&
          hex(input.referenceVersion) &&
          actual.id === 'actual-audio' &&
          actual.format === 'wav' &&
          reference.id === 'reference-audio' &&
          reference.format === 'wav' &&
          reference.durationSeconds <= 12 + 1 / 24000))
    );
  }
  if (context.kind === 'visual-assessment')
    return (
      isVisualAssessmentRequestId(request) &&
      input.purpose === 'score' &&
      !!input.frames.length &&
      !input.audios.length
    );
  return (
    context.kind === 'visual-comparison' &&
    /^comparison:game-comparison-v1:[a-f0-9]{64}$/u.test(request) &&
    input.purpose === 'vision' &&
    !!input.frames.length &&
    !input.audios.length
  );
}
function originalDomain(kind: string): PerceptionEffectContext['kind'] | 'attachment' {
  if (kind === 'video-observation-intent') return 'playtest-video-observation';
  if (kind === 'reference-video-observation-intent') return 'reference-analysis';
  return kind === 'reference-media' || kind === 'reference-window-observation-intent'
    ? 'reference-analysis'
    : kind === 'image-observation-intent'
      ? 'image-observation'
      : kind === 'playtest-audio-observation-intent'
        ? 'playtest-audio-observation'
        : kind === 'visual-assessment-intent'
          ? 'visual-assessment'
          : kind === 'visual-comparison-intent'
            ? 'visual-comparison'
            : 'attachment';
}
/** Called with the actual canonical draft before intent commit/HTTP. The old
 * quarantine remains unchanged. Authority here covers this submission only. */
export function goalPerceptionSubmissionPolicy(o: {
  store: ReadStore;
  owner: string;
  binding: BoundGoal;
  recovery: GoalFailureRecoveryRecord | undefined;
  input: PerceptionInput;
  context: PerceptionEffectContext;
}) {
  const {
    store,
    owner,
    binding: { goal, task },
    recovery,
    input,
    context,
  } = o;
  const deny = (reason: string, q?: GoalOperationQuarantine) => ({
    allowed: false as const,
    reason,
    quarantineId: q?.id,
  });
  const current = store.get<AgentGoal>('agent-goal', goal.id, owner);
  if (
    !current ||
    current.contractHash !== goal.contractHash ||
    !goal.contractHash ||
    current.projectId !== goal.projectId ||
    current.sessionId !== goal.sessionId ||
    !['active', 'reviewing'].includes(current.status) ||
    ['unknown', 'exhausted'].includes(current.creditState?.status ?? '') ||
    ['blocked', 'budget_limited'].includes(current.runtime?.action ?? '') ||
    // Settled closes recovery coordination, not the still-running Goal. Keep
    // its quarantines below: settlement never authorizes replay of an unknown
    // paid request, nor bypasses current credit, stop or integrity checks.
    (recovery && !['active', 'settled'].includes(recovery.state.status)) ||
    recovery?.state.holdKind
  )
    return deny('当前目标、积分或恢复权限不允许新的感知提交');
  if (!task) {
    const run = store.get<Run>('run', input.runId!, owner);
    if (
      current.status !== 'active' ||
      current.currentRunId !== input.runId ||
      run?.status !== 'running'
    )
      return deny('新的感知提交不属于当前运行中的主Agent');
  } else {
    const freshTask = store.get<SubAgentTask>('subagent-task', task.id, owner);
    if (
      !freshTask ||
      JSON.stringify(freshTask) !== JSON.stringify(task) ||
      freshTask.userStop ||
      freshTask.cancellation ||
      !['queued', 'running'].includes(freshTask.status)
    )
      return deny('子任务已停止、归属已变化或不再执行');
  }
  const rootProject = store.get<{ access: string; status: string }>(
    'project',
    goal.projectId,
    owner,
  );
  if (
    !rootProject ||
    !['read', 'write'].includes(rootProject.access) ||
    rootProject.status === 'archived'
  )
    return deny('目标项目访问权限已变化');
  const project = store.get<{ access: string; status: string }>('project', input.projectId, owner);
  if (!project || !['read', 'write'].includes(project.access) || project.status === 'archived')
    return deny('感知提交的项目访问权限已变化');
  if (
    recovery &&
    (recovery.goalId !== goal.id ||
      recovery.ownerId !== owner ||
      recovery.projectId !== goal.projectId ||
      recovery.sessionId !== goal.sessionId ||
      recovery.contractHash !== goal.contractHash)
  )
    return deny('感知隔离凭据不属于当前目标');
  if (!domain(context, input)) return deny('实际感知请求与宿主操作种类不一致');
  const checked: { quarantineId: string; origin: Original['ref']; reason: string }[] = [];
  for (const q of recovery?.state.quarantines ?? []) {
    if (q.requestId === input.requestId || q.intentKey === input.requestId)
      return deny('原感知请求仍未核对，只能读取原回执，未重发', q);
    if (q.kind !== 'perception' && !q.toolNames.includes(toolFor(context))) continue;
    const old = original(store, owner, goal, q);
    if (!old) return deny('未知感知请求的原始归属或内容不完整，不能证明本次提交独立', q);
    let reason: string | undefined;
    if (old.purpose !== input.purpose) reason = 'different_modality_or_purpose';
    else if (originalDomain(old.kind) !== context.kind) reason = 'different_host_operation';
    else if (old.source && hex(input.sourceVersion) && old.source !== input.sourceVersion)
      reason = 'different_verified_source';
    else if (
      old.reference &&
      hex(input.referenceVersion) &&
      old.reference !== input.referenceVersion
    )
      reason = 'different_verified_reference';
    else if (
      context.kind === 'image-observation' ||
      context.kind === 'playtest-audio-observation' ||
      context.kind === 'playtest-video-observation'
    ) {
      const hashes = [
        ...input.frames.map((f) => hash(Buffer.from(f.data, 'base64'))),
        ...input.audios.map((a) => hash(Buffer.from(a.data, 'base64'))),
        ...(input.videos || []).map((video) => hash(Buffer.from(video.data, 'base64'))),
      ];
      const same =
        (old.originalSha && old.originalSha === context.originalSha256) ||
        old.encoded.some((s) => hashes.includes(s));
      if (
        !same &&
        old.originalSha &&
        hex(context.originalSha256) &&
        old.originalSha !== context.originalSha256
      )
        reason = 'different_actual_media';
    } else if (
      (context.kind === 'visual-comparison' ||
        (context.kind === 'reference-analysis' &&
          old.kind === 'reference-window-observation-intent')) &&
      old.encoded.length
    ) {
      const hashes = input.frames.map((f) => hash(Buffer.from(f.data, 'base64'))).sort();
      if (JSON.stringify([...old.encoded].sort()) !== JSON.stringify(hashes))
        reason =
          context.kind === 'reference-analysis'
            ? 'different_actual_reference_frames'
            : 'different_actual_comparison_frames';
    }
    if (!reason)
      return deny('同一源码/参考或同一实际媒体的原请求仍未知，不能换ID绕过原请求核验', q);
    checked.push({ quarantineId: q.id, origin: old.ref, reason });
  }
  return {
    allowed: true as const,
    protocol: 'goal-perception-effect-isolation-v1' as const,
    requestId: input.requestId,
    inputSha256: hash(JSON.stringify({ ...input, requestId: undefined })),
    checked,
    oldRequestsResolved: false as const,
    oldFeesAssessed: false as const,
    grantsCompletion: false as const,
  };
}
