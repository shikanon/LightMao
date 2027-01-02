export type GoalRiskCategory =
  | 'goal_drift'
  | 'context_fidelity'
  | 'plan_loop'
  | 'collaboration'
  | 'environment_drift'
  | 'false_completion';
export type GoalRecoveryAction =
  'continue' | 'verify' | 'change_strategy' | 'rebase' | 'blocked' | 'budget_limited';
export interface GoalRiskFinding {
  category: GoalRiskCategory;
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  refs: string[];
}
export interface GoalAcceptanceAnchor {
  id: string;
  text: string;
  acceptance: string;
}
/** Host-bound observation scope. Sampled stages and complete recorded audio do
 * not certify a complete playable game, continuous motion or synchronization. */
export interface GoalAssessmentObservation {
  scope: 'sampled-frames' | 'sampled-reference-stages' | 'whole-reference-audio' | 'sampled-visible-phases-only';
  referenceId: string;
  referenceVersion: string;
  receiptSha256: string;
  score?: number;
  motion?: import('./video-motion-review.ts').VideoMotionAssessment;
  wholeGameVerified: false;
}
export interface GoalVerifiedObservation {
  projectRef?: string;
  kind: 'file' | 'engine-job' | 'playtest' | 'media-job' | 'visual-assessment' | 'audio-assessment' | 'motion-assessment' | 'event-observation';
  ref: string;
  sha256: string;
  sourceVersion?: string;
  environmentVersion?: string;
  engine?: 'browser' | 'godot';
  assessment?: GoalAssessmentObservation;
  replay?: import('./playtest-replay-evidence.ts').PlaytestReplayEvidence;
  eventObservation?: import('./event-plan.ts').EventObservationReceipt;
}
export interface GoalFileInspection {
  origin?: 'project-file' | 'tool-archive' | 'subagent-log';
  path: string;
  fileSha256: string;
  offset: number;
  end: number;
  totalChars: number;
  archiveRef?: string;
}
export interface GoalReadCoverage {
  path: string;
  fileSha256: string;
  totalChars: number;
  ranges: [number, number][];
  archiveRefs: string[];
}
export interface GoalExecutionObservation {
  kind: 'playtest' | 'engine-job';
  ref: string;
  sourceVersion: string;
  outcome: 'passed' | 'failed' | 'interrupted';
  /** Host digest of actual method/result facts, excluding job IDs/timestamps and incidental timeout/viewport parameters. */
  signature: string;
  /** Independent, host-observed successful assertion keys. A+B cannot renew A or B. */
  coverage?: string[];
}
export interface GoalToolObservation {
  failureDetailSha256?: string;
  /** Host digests of delivered reference contents. Never current source or acceptance. */
  referencePage?: { tool: string; keys: string[] };
  inspection?: GoalFileInspection;
  execution?: GoalExecutionObservation;
  referenceObservation?: GoalReferenceObservation;
  videoObservationRead?: GoalVideoObservationRead;
  requiredRuleRead?: GoalRequiredRuleRead;
}
/** Host-authenticated bounded current rule content; no semantic acceptance. */
interface GoalRequiredRuleReadRange {
  ownerId: string; projectId: string; sessionId: string; goalId: string; goalContractHash: string;
  snapshot: string; textSha256: string;
  offset: number; end: number; totalChars: number;
}
export type GoalRequiredRuleRead = GoalRequiredRuleReadRange & (
  { kind: 'required-rule-inventory-read'; inventoryRef: string } |
  { kind: 'required-rule-mapping-read'; mappingRef: string } |
  { kind: 'required-rule-review-read'; reviewRef: string }
);
export interface GoalVideoObservationRead {
  kind: 'video-observation-read';
  jobId: string;
  sourceSha256: string;
  frameSeconds: number[];
}
export interface GoalVideoReadCoverage {
  sourceSha256: string;
  frameSeconds: number[];
}
/** Authenticated reference analysis is investigation, never current-game acceptance. */
export interface GoalReferenceObservation {
  kind: 'reference-perception';
  ref: string;
  purpose: 'vision' | 'audio';
  sourceSha256: string;
  coverageSha256: string;
  resultSha256: string;
}
/** Only the local runtime constructs this object from actual tool/version checks. */
export interface GoalCheckpointInput {
  referencePage?: GoalToolObservation['referencePage'];
  phase: 'start' | 'tool' | 'finish' | 'acceptance';
  sourceVersion?: string;
  environmentVersion?: string;
  externalChange?: boolean;
  /** Host classifies the complete expected file delta. Documentation still
   * changes source identity and invalidates evidence, but is not runtime progress. */
  sourceChangeKind?: 'documentation';
  operation?: {
    name: string;
    argsSha256: string;
    resultSha256?: string;
    failureTargetSha256?: string;
    failureDetailSha256?: string;
    succeeded: boolean;
    error?: string;
  };
  inspection?: GoalFileInspection;
  execution?: GoalExecutionObservation;
  referenceObservation?: GoalReferenceObservation;
  videoObservationRead?: GoalVideoObservationRead;
  requiredRuleRead?: GoalRequiredRuleRead;
  /** Host links actual execution to an immutable independent review result. */
  strategyReviewId?: string;
  verifiedEvidence?: GoalVerifiedObservation[];
  activeErrors?: string[];
  unresolvedChildren?: number;
  conflictedLeases?: number;
}
export interface GoalRuntimeState {
  checkpointId: string;
  sourceVersion?: string;
  environmentVersion?: string;
  action: GoalRecoveryAction;
  operationSignature?: string;
  repeatedOperation: number;
  failureSignature?: string;
  /** Bounded counts by cause since the last fresh validation. */
  failureCounts?: { signature: string; count: number }[];
  repeatedFailure: number;
  noProgressCheckpoints: number;
  validationDebt: number;
  verifiedEvidence: (GoalVerifiedObservation & { executionKey?: string })[];
  activeErrors: string[];
  unresolvedChildren: number;
  conflictedLeases: number;
  strategyRevision: number;
  cycle: string[];
  observedResults?: string[];
  readCoverage?: GoalReadCoverage[];
  videoReadCoverage?: GoalVideoReadCoverage[];
  requiredRuleReadCoverage?: GoalReadCoverage[];
  investigationProgress?: number;
  staleInvestigationCheckpoints?: number;
  executionResults?: string[];
  verifiedExecutionResults?: string[];
  /** Engineering activity never certifies a playable milestone. Counters are
   * cumulative across source rebases; immutable checkpoints retain originals. */
  activity?: {
    sourceChanges: number;
    investigations: number;
    executionAttempts: number;
    repeatedPlaytestPasses?: number;
    checkpointsWithoutPlaytestValidation: number;
    lastPlaytestValidationCheckpointId?: string;
    lastPlaytestValidationSourceVersion?: string;
    lastPlaytestValidationEnvironmentVersion?: string;
  };
  strategyAttempt?: {
    reviewId: string;
    status: 'pending' | 'executed' | 'progress';
    sourceVersion?: string;
    checkpointId?: string;
    methodHash?: string;
  };
  findings: GoalRiskFinding[];
  lastProgressAt?: string;
  lastProgressCheckpointId?: string;
}
export interface GoalCheckpoint {
  id: string;
  goalId: string;
  sessionId: string;
  projectId: string;
  runId: string;
  sequence: number;
  at: string;
  contractHash: string;
  input: GoalCheckpointInput;
  runtime: GoalRuntimeState;
  sha256: string;
}
