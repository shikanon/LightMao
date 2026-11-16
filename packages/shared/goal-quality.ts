export type GoalQualityCriterion = 'reference' | 'hierarchy' | 'feedback' | 'coherence';
/** Receipt evidence only. None of these fields grants completion or write authority. */
export interface GoalQualityEvidence {
  version: 1;
  projectId: string;
  sessionId: string;
  goalId: string;
  goalContractHash: string;
  assessmentId: string;
  playtestId: string;
  sourceSha256: string;
  referenceSources: { id: string; sha256: string }[];
  resultSha256: string;
  originalOutputSha256: string;
  inputImages: { id: string; sha256: string; kind: 'reference' | 'actual' }[];
  score: number;
  threshold: number;
  criteria: {
    criterion: GoalQualityCriterion;
    score: number;
    evidenceIds: string[];
    reason: string;
  }[];
}
export interface GoalQualityFrame {
  id: string;
  sha256: string;
  originalSha256: string;
  seconds: number;
}
/** Minted by the authenticated receipt loader; serialized/model-created copies
 * cannot be submitted to the ledger as host attestations. */
export interface GoalQualityAttestation {
  version: 1;
  ownerId: string;
  assessmentRecordId: string;
  evidence: GoalQualityEvidence;
  model: string;
  rubricVersion: string;
  samplingVersion: string;
  referenceFrames: GoalQualityFrame[];
  actualFrames: GoalQualityFrame[];
  playtest: {
    runId: string;
    passed: boolean;
    previewId?: string;
    endedAt: string;
    assertionsSha256: string;
  };
  bindings: {
    assessment: string;
    intent: string;
    reference: string;
    playtest: string;
  };
}
export interface GoalQualityScope {
  goalId: string;
  projectId: string;
  sessionId: string;
  contractHash: string;
  currentSourceSha256?: string;
  familyKey?: string;
}
export interface GoalQualitySample {
  attemptId: string;
  jobId: string;
  playtestId: string;
  sourceVersion: string;
  samplingVersion?: string;
  score: number;
  testedAt: string;
  playtestPassed: boolean;
  previewId?: string;
  criteria: { id: GoalQualityCriterion; score: number }[];
  /** From the same verified immutable assessment. Older projections omit it. */
  diagnostics?: {
    version: 'attested-visual-diagnostics-v1';
    criteria: {
      id: GoalQualityCriterion;
      reason: string;
      reasonSha256: string;
      originalBytes: number;
      excerptOnly: boolean;
      evidenceIds: string[];
    }[];
    referenceFrames: GoalQualityFrame[];
    actualFrames: GoalQualityFrame[];
  };
}
export type GoalQualityFocus =
  'phase-alignment' | 'asset-technical-qa' | 'resource-assembly' | 'composition' | 'presentation';
export interface GoalQualityDiagnosisPlan {
  version: 'visual-quality-priorities-v1';
  /** Reproducible from persisted attestation, not a Goal/plan revision. */
  key: string;
  sourceVersion: string;
  order: GoalQualityFocus[];
}
export interface GoalQualityArtifact {
  status: 'available' | 'unavailable';
  previewId?: string;
  sourceVersion?: string;
  manifestSha256?: string;
  files?: number;
  reason?: string;
}
export interface GoalQualityState {
  version: 1;
  goalId: string;
  contractHash: string;
  familyKey: string;
  latest: GoalQualitySample;
  bestObserved?: GoalQualitySample;
  bestObservedArtifact: GoalQualityArtifact;
  distinctSources: number;
  observations: number;
  lowScoreDistinctSources: number;
  threshold: number;
  signal: 'none' | 'change_strategy';
  signalReason?: string;
  signalKey?: string;
  /** Existing sampling metadata does not establish a controlled experiment. */
  comparisonLevel: 'family_only';
  trend: 'baseline' | 'family_improvement' | 'apparent_regression' | 'family_plateau';
  currentRelation: 'matches_current' | 'historical_only' | 'untracked';
  diagnosticOnly: true;
  diagnosisPlan?: GoalQualityDiagnosisPlan;
}
