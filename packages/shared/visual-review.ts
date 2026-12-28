/** Views contain metadata only. Pixel access is authorized separately on every read. */
export type VisualChoice = 'baseline' | 'candidate' | 'neither';
export type VisualPreferenceScope = 'session' | 'project' | 'global';
export interface VisualPreference {
  id: string;
  reviewId: string;
  sessionId: string;
  projectId: string;
  choice: VisualChoice;
  note?: string;
  scope: VisualPreferenceScope;
  createdAt: string;
}
export interface VisualFrameView {
  id: string;
  role: 'baseline' | 'candidate' | 'reference';
  label: string;
  sha256: string;
  width: number;
  height: number;
}
export interface VisualFinding {
  criterion: string;
  status: 'met' | 'gap' | 'unknown';
  observation: string;
  hypothesis?: string;
  experiment?: string;
  evidenceIds: string[];
}
export interface VisualBasicCheck {
  artifactId: string;
  path: string;
  page?: number;
  passed: boolean;
  problem?: string;
  frames: {
    id: string;
    viewport: { width: number; height: number };
    errors: number;
    metrics: { mean: number; contrast: number; nearBlackPercent: number; nearWhitePercent: number };
    browser?: { actions: number; lastActionChanged?: boolean; loadMs: number };
  }[];
}
export interface VisualReviewView {
  verdict?: 'pass' | 'revise' | 'uncertain';
  basicChecks?: { baseline: VisualBasicCheck; candidate?: VisualBasicCheck };
  id: string;
  projectId: string;
  sessionId: string;
  runId: string;
  createdAt: string;
  objective: string;
  criteria: string[];
  frames: VisualFrameView[];
  decision: 'baseline' | 'candidate' | 'revise' | 'uncertain' | 'pass';
  summary: string;
  findings: VisualFinding[];
  unknowns: string[];
  sourceSha256: string;
  candidateSha256?: string;
  modelId: string;
  blindLabels?: { a: 'baseline' | 'candidate'; b: 'baseline' | 'candidate' };
  requestedPreference?: string;
  waitingForPreference?: boolean;
  promoted?: boolean;
}
export interface VisualReviewList {
  directVision?: boolean;
  available?: boolean;
  reviews: VisualReviewView[];
  preferences: VisualPreference[];
}
