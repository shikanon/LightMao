import type { AgentGoal, AgentPlan, PlaytestJob, Run } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import { goalDigest } from './long-horizon.ts';
import { planDependencyProblems, planCompletionBinding, planStepDefinitionHash, planStepInput } from './structured-plan.ts';
import { savedEventPackets, eventPacketReadArgs, eventReadClaimKey } from './event-plan-observation.ts';
import { videoObservationIntentSchema } from './video-observation.ts';

/** Original lookup only: no network, decoding, capture, input or acceptance. */
export function eventResultReadFocus(o: {
  store: Pick<Store, 'get' | 'list'>; ownerId: string; projectId: string; sessionId: string; runId: string;
  sourceVersion: string; backendSha256?: string; goal?: AgentGoal; plan?: AgentPlan;
  runIds: ReadonlySet<string>;
  references: readonly Pick<ReferenceMedia, 'id' | 'projectId' | 'status' | 'sha256'>[];
}) {
  const absent = (reason: string) => ({ reasons: [reason], focus: undefined });
  const raw = o.plan?.steps.find(s => s.status === 'in_progress');
  if (raw?.action !== 'observe') return absent('event-observe-step-missing');
  const g = o.goal, p = o.plan;
  if (!g || g.status !== 'active' || g.currentRunId !== o.runId || !g.contractHash ||
    g.projectId !== o.projectId || g.sessionId !== o.sessionId ||
    g.runtime?.sourceVersion !== o.sourceVersion || !g.runtime.environmentVersion ||
    p?.goalId !== g.id || p.contractHash !== g.contractHash ||
    p.projectId !== o.projectId || p.sessionId !== o.sessionId)
    return absent('current-plan-binding-missing');
  const parsed = planStepInput.safeParse(raw);
  if (!parsed.success) return absent('event-plan-step-invalid');
  const step = parsed.data;
  const dependencies = planDependencyProblems(raw, p.steps, planCompletionBinding(g));
  if (dependencies.length) return { reasons: ['event-plan-dependency-incomplete',
    ...dependencies.map(p => `dependency:${p.dependencyId}:${p.reason}`)], focus: undefined };
  if (step.target?.sourceVersion !== o.sourceVersion) return absent('event-plan-source-mismatch');
  const packet = step.target.eventPacket!;
  const original = savedEventPackets(o.store, { ...o, goalId: g.id })
    .find(a => a.packet.inventorySha256 === packet.inventorySha256 &&
      goalDigest(a.address.target) === goalDigest(step.target));
  if (!original) return absent('event-original-packet-unavailable');
  const reference = o.references.find(r => r.id === step.target!.referenceId);
  if (!reference || reference.projectId !== o.projectId || reference.status !== 'ready' ||
    reference.sha256 !== step.target.referenceVersion)
    return absent('event-reference-version-mismatch');
  const videoRows = o.store.list('video-observation-intent', o.ownerId)
    .filter((r: any) => r.jobId === packet.eventEvidence.video.jobId);
  const video = videoRows.length === 1 ? videoObservationIntentSchema.safeParse(videoRows[0]) : undefined;
  const audioRows = o.store.list<any>('playtest-audio-observation-intent', o.ownerId)
    .filter(r => r.jobId === packet.eventEvidence.audio.jobId);
  const audio = audioRows.length === 1 ? audioRows[0] : undefined;
  const playtest = o.store.get<PlaytestJob>('playtest', packet.playtestId, o.ownerId);
  const sameRun = (id: string) => o.runIds.has(id) &&
    o.store.get<Run>('run', id, o.ownerId)?.goalId === g.id;
  if (!video?.success || !audio || !playtest || !o.backendSha256 ||
    video.data.backendSha256 !== o.backendSha256 || video.data.mode !== 'playtest' ||
    video.data.ownerId !== o.ownerId || video.data.projectId !== o.projectId ||
    video.data.sessionId !== o.sessionId || !sameRun(video.data.runId) ||
    video.data.sourceVersion !== o.sourceVersion || video.data.playtestId !== packet.playtestId ||
    video.data.clipId !== packet.videoClipId || video.data.referenceId !== reference.id ||
    video.data.referenceVersion !== reference.sha256 ||
    video.data.inputSha256 !== original.packet.observations.actualVideo.inputSha256 ||
    audio.ownerId !== o.ownerId || audio.projectId !== o.projectId || audio.sessionId !== o.sessionId ||
    !sameRun(audio.runId) || audio.sourceVersion !== o.sourceVersion ||
    audio.audio?.playtestId !== packet.playtestId ||
    audio.reference?.referenceId !== reference.id || audio.reference?.sample?.sourceSha256 !== reference.sha256 ||
    (packet.eventEvidence.audioClipId && audio.audio?.clipId !== packet.eventEvidence.audioClipId) ||
    playtest.projectId !== o.projectId || playtest.sessionId !== o.sessionId ||
    playtest.sourceSha256 !== o.sourceVersion || !playtest.runId || !sameRun(playtest.runId) ||
    !playtest.endedAt || !['passed', 'failed'].includes(playtest.status))
    return absent('event-original-scope-or-seal-mismatch');
  const eventRead = {
    goalId: g.id, contractHash: g.contractHash, environmentVersion: g.runtime.environmentVersion,
    stepId: step.id, definitionHash: planStepDefinitionHash(step), packet,
    referenceId: reference.id, referenceVersion: reference.sha256,
    originalsSha256: goalDigest({ video: video.data, audio, playtest, reference, archiveSha256: original.detail.sha256 }),
  };
  // Rephrasing, renaming steps or changing plan revision cannot repeat the
  // same original read. Host calibration may GET it separately, without
  // reopening an executable candidate or granting progress.
  const key = eventReadClaimKey(g, o.sourceVersion, packet.inventorySha256);
  const args = eventPacketReadArgs(packet);
  const focus: GoalExecutionFocus = {
    key, sourceVersion: o.sourceVersion, planRevision: p.revision, eventRead,
    tools: ['inspect_playtest_capture'], editable: [], contextPages: [],
    text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion: o.sourceVersion,
      planRevision: p.revision, action: 'observe', target: step.target,
      expectedEvidence: step.expectedEvidence, eventRead,
      next: { tool: 'inspect_playtest_capture', parameters: args },
      instruction: '只回读这个原四侧包。按详情引用读完原描述、未知、归一化和全部映射页，再提交宿主观察交付校准。mapped不证明对应、起点或同步；本步骤只核原页交付，不修复源码、不新建或重提任务。',
      executesTool: false, grantsAcceptance: false, progressGranted: false,
    }).replaceAll('<', '\\u003c'),
  };
  return { reasons: [] as string[], focus };
}
