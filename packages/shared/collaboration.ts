import { isGameExpertTeam, type ExpertTeamId } from './expert-teams.ts';

export const collaborationCapabilities = [
  'project',
  'image',
  'video',
  'audio',
  'perception',
  'game',
  'browser',
  'computer',
] as const;
export type CollaborationCapability = (typeof collaborationCapabilities)[number];
/** Capability requests never grant access. The worker intersects each request
 * with the current project policy, role and enabled plugin tools. */
export function collaborationCapabilitiesForTeam(team: ExpertTeamId | null): readonly CollaborationCapability[] {
  return isGameExpertTeam(team) ? collaborationCapabilities : ['project', 'perception', 'browser', 'computer'];
}
export interface SubagentExternalWait {
  toolName: 'get_media_job' | 'wait_media_job' | 'get_perception_result';
  jobId: string;
  status: string;
}
export interface SubagentSourceBinding {
  contractPath: 'docs/game-contract.json';
  contractSha256: string;
  sourceSha256: string;
}
export interface SubagentHandoff {
  status: 'needs_parent';
  reason: 'unobserved_rewrite';
  path: string;
  consecutiveWrites: number;
  sourceSha256: string;
  fileSha256: string;
  archiveRefs: string[];
  archiveIntegrity: 'verified' | 'unavailable';
}
/** Written by trusted control paths, never model tool arguments. */
export interface SubagentCancellation {
  origin: 'user' | 'agent' | 'host' | 'unknown';
  at: string;
  reason?: string;
  code?: string;
  sourceRunId?: string;
}
export type SubagentCancellationActor = Omit<SubagentCancellation, 'at'>;
export interface CollaborationRole {
  id: string;
  name: string;
  kind: 'implementer' | 'reviewer' | 'tester';
  writePaths: string[];
  /** Declarations only: the host still intersects these with current plugin/asset permissions. */
  capabilities?: CollaborationCapability[];
  responsibility?: string;
  deliveryContract?: string;
}
export interface CollaborationPlan {
  id: string;
  projectId: string;
  /** Only the host may bind a plan to the scope of its originating run. */
  expertTeamId?: ExpertTeamId | null;
  objective: string;
  milestones: string[];
  roles: CollaborationRole[];
  window: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface SharedLease {
  id: string;
  projectId: string;
  path: string;
  holder: string;
  token: number;
  expiresAt: string;
  releasedAt?: string;
}
/**
 * A sealed net file change for a sub-task. `after === null` means the file was
 * deleted in the private branch. `before` is the base sha256 when present and
 * doubles as the pre-image hash for the apply-time modify/delete check.
 */
export interface SubagentFileChange {
  path: string;
  before: string | null;
  after: string | null;
}
/** Explicit delete receipt surfaced to the parent agent and trajectory UI. */
export interface SubagentDeletedFile {
  path: string;
  /** Base sha256 used for the apply-time pre-image CAS. */
  expectedBaseSha256: string;
  /** Physical line count of the deleted base file; null when unreadable/binary. */
  beforeLines: number | null;
  beforeBytes?: number | null;
}
export interface SubAgentTask {
  /** Explicit null is a general run. Missing only on pre-scope records. */
  expertTeamId?: ExpertTeamId | null;
  /** Git object ID and the overlaid file snapshot (baseSha256) are distinct. */
  workspace?: { kind: 'git-worktree'; baseCommit: string } | { kind: 'cow-directory' };
  id: string;
  /** Stable private Agent identity. Attempts do not replace the delegated goal. */
  agentId?: string;
  runtimeAttempt?: {
    id: string;
    number: number;
    parentRunId: string;
    resumedFrom?: string;
    previousAttemptId?: string;
    /** Host proof that a cancelled queue entry had never begun execution. */
    queuedRecoveryRef?: string;
    startedAt: string;
  };
  queuedRecoveryRef?: string;
  memory?: {
    revision: number;
    checkpointId: string;
    learnedLesson?: { title: string; claim: string; appliesWhen: string; dataOnly: true };
    sourceSha256: string;
    savedAt: string;
    projection: 'published' | 'needs_publish';
    capacity?: {bytes:number; chars:number; maxBytes:number; maxViewChars:number; advisory:boolean};
  };
  /** Immutable host specification, separate from model-written semantic memory. */
  contextPackage?: { ref: string; sha256: string };
  /** Main-sealed delivery after its existing verification and actual CAS merge. */
  integratedDelivery?: { ref: string; sha256: string };
  /** Main-sealed zero-file result; certifies its reviewed version, not acceptance. */
  verifiedPrerequisite?: { ref: string; sha256: string };
  /** Host-pinned upstream versions; selection alone does not prove consumption. */
  upstreamDeliveries?: Array<{ taskId: string; ref: string; sha256: string }>;
  /** Immutable receipt proving those bytes exist in the actual private baseline. */
  consumedDependencies?: { ref: string; sha256: string };
  /** Latest attempt's immutable host interruption, separate from original cancellation provenance. */
  interruptionRef?: string;
  parentRunId: string;
  /** Current host attachment; the original delegation provenance stays unchanged. */
  activeParentRunId?: string;
  parentToolCallId?: string;
  sessionId: string;
  projectId: string;
  window: number;
  /** Captured from the host's parent run/current Goal; never supplied by the model. */
  goalBinding?: { goalId: string; contractHash: string };
  sourceBinding?: SubagentSourceBinding;
  /** Host-only preparation of a new task from an immutable waiting
   * responsibility. Original dispatch source remains in the waiting record. */
  dependencyPreparation?: { ref: string; sha256: string };
  /** Host-selected deliverable for an art follow-up. Intermediate stills do not satisfy it. */
  assetHandoffRequirement?: 'motion';
  /** New initial reference-wide art delegations only; never inferred for legacy tasks. */
  assetHandoffProtocol?: 'incremental-production-v1';
  /** Host-sealed production declaration. Candidate files and worker settlement
   * do not certify full responsibility, integration, motion or audio. */
  assetProduction?: {
    ref: string;
    sha256: string;
    sourceSha256: string;
    path: string;
    fileSha256: string;
    status: 'for_review' | 'needs_parent';
    grantsAcceptance: false;
  };
  orchestrationId?: string;
  role: CollaborationRole;
  objective: string;
  acceptance: string;
  writePaths: string[];
  dependsOn: string[];
  /** Legacy name retained for saved clients; this is a checkpoint interval, never a turn cap. */
  maxTurns: 3 | 4;
  checkpointEveryTurns?: 3 | 4;
  stopConditions?: { maxNoProgressCheckpoints: number };
  progressCheckpoint?: {
    turns: number;
    sourceSha256: string;
    unchangedCheckpoints: number;
    coverageCount: number;
    checkedAt: string;
    waitingExternal?: SubagentExternalWait;
    handoff?: SubagentHandoff;
  };
  /** Host partial handoff; reported does not mean accepted, merged or completed. */
  handoff?: SubagentHandoff;
  /** Host-sealed source delivery, saved before native tool success. It can
   * survive an interrupted/cancelled worker; no status or acceptance grant. */
  sourceSubmission?: {
    ref: string;
    sha256: string;
    sourceSha256: string;
    status: 'for_review' | 'needs_parent';
    remaining: string[];
    grantsAcceptance: false;
  };
  cancellation?: SubagentCancellation;
  /** A later explicit user stop vetoes continuation without rewriting the first cancellation. */
  userStop?: SubagentCancellation & { origin: 'user' };
  /** Host-only no-delivery receipt. A bare reference is never a settled/accepted result. */
  noDeliveryReceiptRef?: string;
  turns: number;
  status:
    | 'queued'
    | 'running'
    | 'reported'
    | 'verified'
    | 'merged'
    | 'stale'
    | 'contradicted'
    | 'cancelled'
    | 'interrupted';
  summary: string;
  baseSha256?: string;
  branchSha256?: string;
  changes: SubagentFileChange[];
  /** Explicit manifest of files deleted by the private branch (net effect). */
  deletedFiles?: SubagentDeletedFile[];
  leases: { id: string; token: number }[];
  evidenceId?: string;
  monitorSourceId?: string;
  verifiedRunId?: string;
  verifiedAt?: string;
  verifiedProjectSha256?: string;
  checkpointId?: string;
  createdAt: string;
  updatedAt: string;
}
export interface SharedCheckpoint {
  id: string;
  taskId: string;
  projectId: string;
  status: 'applying' | 'applied' | 'unknown' | 'rolled_back';
  files: {
    path: string;
    before: string | null;
    beforeSha256: string | null;
    /** Null when the applied change deletes the file. */
    afterSha256: string | null;
  }[];
  createdAt: string;
  updatedAt: string;
}
export interface MonitorSource {
  id: string;
  projectId: string;
  name: string;
  pageUrl: string;
  healthUrl: string;
  checks: { path: string; op: 'equals' | 'lte'; value: string | number | boolean }[];
  maxAgeSeconds: number;
  protectedPaths?: string[];
  createdAt: string;
}
export interface GroundTruthEvidence {
  id: string;
  sourceId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  capturedAt: string;
  expiresAt: string;
  screenshotSha256: string;
  healthy: boolean;
  checks: { name: string; passed: boolean; actual: string }[];
  pageErrors: string[];
  inspectedRunId?: string;
  deliveredAt?: string;
}
export interface CollaborationView {
  worktreeStates?: Record<string, 'kept' | 'archived'>;
  plan?: CollaborationPlan;
  tasks: SubAgentTask[];
  leases: SharedLease[];
  sources: MonitorSource[];
  evidence: GroundTruthEvidence[];
  checkpoints: Omit<SharedCheckpoint, 'files'>[];
}
