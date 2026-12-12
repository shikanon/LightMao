import type { AgentMessage } from '@earendil-works/pi-agent-core';

/** Host identity, never supplied through an Agent tool's arguments. */
export interface SubagentMemoryBinding {
  version: 1;
  ownerId: string;
  projectId: string;
  sessionId: string;
  taskId: string;
  actorId: string;
  goalBinding?: { goalId: string; contractHash: string };
  roleId: string;
  roleHash: string;
  objective: string;
  acceptance: string;
  writePaths: string[];
}
export interface SubagentMemoryRef {
  kind: 'tool' | 'trace' | 'asset' | 'job' | 'reference' | 'checkpoint';
  id: string;
  sha256?: string;
}
/** All semantic fields are claims/data. Neither a fact nor a handoff grants authority. */
export interface SubagentMemoryData {
  learnedLesson?: import('./subagent-lesson.ts').SubagentLesson;
  facts: { id: string; text: string; refs?: SubagentMemoryRef[] }[];
  unknowns: { id: string; text: string; refs?: SubagentMemoryRef[] }[];
  attempts: {
    id: string;
    hypothesis: string;
    outcome: 'in_progress' | 'reported_success' | 'reported_failure' | 'unknown' | 'no_delivery';
    refs?: SubagentMemoryRef[];
  }[];
  next: { action: string; successSignal?: string; refs?: SubagentMemoryRef[] }[];
  externalTasks: {
    kind: 'generation' | 'perception' | 'other';
    requestId: string;
    jobId?: string;
    assetIds?: string[];
    status: 'submitting' | 'queued' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled';
    refs?: SubagentMemoryRef[];
  }[];
  assetHandoffs: {
    id: string;
    jobId?: string;
    assetId?: string;
    stage:
      | 'submitted'
      | 'generated'
      | 'downloaded'
      | 'imported'
      | 'prepared'
      | 'integrated'
      | 'rendered'
      | 'qa_passed'
      | 'qa_failed'
      | 'reported_verified'
      | 'unknown'
      | 'rejected';
    sha256?: string;
    refs?: SubagentMemoryRef[];
  }[];
  notes?: string;
  /** Opaque host-only counters/coverage/stop debt, with a separate storage budget.
   * A model-facing adapter MUST strip this; it never consumes semantic memory budget. */
  hostProgress?: Record<string, unknown>;
}
export interface SubagentMemorySource {
  baseSha256: string;
  branchSha256: string;
  contractSha256?: string;
}
export interface SubagentMemoryCheckpoint {
  version: 1;
  id: string;
  sha256: string;
  binding: SubagentMemoryBinding;
  bindingSha256: string;
  revision: number;
  previousCheckpointId?: string;
  previousActorCheckpointId?: string;
  createdAt: string;
  state: SubagentMemoryData;
  source: SubagentMemorySource;
  boundary: {
    kind: 'request_boundary' | 'turn_end' | 'tool_result';
    turn: number;
    attemptId?: string;
  };
  /** Ref resolves either the original v1 fixed-byte manifest or a v2 exact
   * message-boundary manifest; whole original UTF-8 SHA/bytes stay unchanged. */
  transcript: { ref: string; sha256: string; bytes: number };
  dataOnly: true;
  grantsPermissions: false;
  grantsAcceptance: false;
}
export interface SubagentMemoryWrite {
  expectedRevision: number;
  state: SubagentMemoryData;
  transcript: readonly AgentMessage[] | string | Uint8Array;
  source: SubagentMemorySource;
  boundary: SubagentMemoryCheckpoint['boundary'];
  /** Explicit actor transition. This never authorizes resuming the referenced task. */
  continueFromCheckpointId?: string;
}
export interface SubagentMemoryProjection {
  status: 'written' | 'needs_publish';
  path: string;
  sha256: string;
  errorCode?: string;
}
export interface SubagentMemoryWriteResult {
  checkpoint: SubagentMemoryCheckpoint;
  revision: number;
  committed: true;
  projection: SubagentMemoryProjection;
}
export interface SubagentMemoryWorkingSet {
  text: string;
  truncated: boolean;
  totalChars: number;
  sha256: string;
  checkpointId: string;
}
export interface SubagentMemoryRestore {
  checkpoint: SubagentMemoryCheckpoint;
  state: SubagentMemoryData;
  messages: AgentMessage[];
  transcriptText: string;
  transcriptBytes: Uint8Array;
  workingSet: SubagentMemoryWorkingSet;
  requiresHostRevalidation: true;
}
