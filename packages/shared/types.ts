/** Persisted provider identity. Only 'ark' is accepted for new executions. */
export type Mode = 'demo' | 'ark';
export type WorkMode = 'act' | 'plan' | 'goal';
import type { GoalAcceptanceAnchor, GoalRuntimeState } from './long-horizon.ts';
import type { GoalSupervision, GoalCreditState } from './goal-supervision.ts';
import type {
  CapabilityScope, ExpertTeamChoice, ExpertTeamId, ProjectCapabilityPauses,
} from './expert-teams.ts';
export type PlanAction = 'read' | 'edit' | 'create' | 'assemble' | 'playtest' | 'validate' | 'assess' | 'observe';
export interface PlanTarget {
  path?: string;
  symbol?: string;
  contextPaths?: string[];
  assetPaths?: string[];
  engine?: 'browser' | 'godot';
  kind?: 'visual' | 'audio' | 'motion' | 'event';
  scope?: 'whole-game' | 'frames' | 'phases' | 'local-event';
  eventPacket?: import('./event-plan.ts').EventPlanPacket;
  sourceVersion?: string;
  referenceId?: string;
  referenceVersion?: string;
  /** Pin both original video windows and their independent clocks. */
  motionContextSha256?: string;
  /** Original sealed Godot input recipe; both pins and sourceVersion required. */
  replayOf?: string;
  replayRecipeSha256?: string;
}
export interface PlanExpectedEvidence {
  kind: GoalEvidence['kind'];
  /** A file uses its project path; jobs can be selected after execution. */
  ref?: string;
  sha256?: string;
  /** Optional visual quality gate; the original model score is never rewritten. */
  minScore?: number;
  decision?: 'matched';
  phases?: import('./video-motion-review.ts').VideoMotionAssessment['criteria'][number]['actualVisiblePhases'];
}
export interface PlanStep {
  id: string;
  text: string;
  /** reported is unverified, and cannot satisfy a dependency. */
  status: 'pending' | 'in_progress' | 'reported' | 'completed';
  acceptance: string;
  editTarget?: { path: string; symbol?: string; contextPaths?: string[] };
  action?: PlanAction;
  target?: PlanTarget;
  dependsOn?: string[];
  expectedEvidence?: PlanExpectedEvidence[];
  /** Host-produced receipt; never accepted from update_plan input. */
  completion?: {
    definitionHash: string;
    at: string;
    goalId?: string;
    contractHash?: string;
    sourceVersion?: string;
    environmentVersion?: string;
    evidence: GoalEvidence[];
  };
}
export interface AgentPlan {
  /** Bound by the host, never accepted from update_plan arguments. */
  originRunId?: string;
  id: string;
  sessionId: string;
  projectId: string;
  objective: string;
  steps: PlanStep[];
  revision: number;
  updatedAt: string;
  approvedAt?: string;
  goalId?: string;
  contractHash?: string;
  window?: number;
  acceptanceAnchors?: GoalAcceptanceAnchor[];
}
export interface GoalEvidence {
  /** Host identity captured together with the verified digest. */
  fileVersion?: string;
  /** Host-only key for project-scoped plan and review tools. ref is the canonical file identity. */
  projectRef?: string;
  /** Host-created, content-addressed audit report. Never accepted from model evidence. */
  goalReport?: 'project' | 'local';
  /** Exact session file version captured by the host for goal review. */
  reportVersion?: import('./session-workspace.ts').WorkspaceRef;
  kind: 'file' | 'engine-job' | 'playtest' | 'media-job' | 'visual-assessment' | 'audio-assessment' | 'motion-assessment' | 'event-observation';
  ref: string;
  summary: string;
  sha256?: string;
  runId?: string;
  verifiedAt?: string;
  sourceVersion?: string;
  environmentVersion?: string;
  engine?: 'browser' | 'godot';
  /** Host-only binding of the actual file's visible evidence and user selection. */
  visualReview?: { id: string; digest: string; pages?: { id:string; digest:string }[] };
  assessment?: import('./long-horizon.ts').GoalAssessmentObservation;
  replay?: import('./playtest-replay-evidence.ts').PlaytestReplayEvidence;
  eventObservation?: import('./event-plan.ts').EventObservationReceipt;
}
export interface AgentGoal {
  executionPolicy?: 'continuous-v1';
  creditState?: GoalCreditState;
  id: string;
  sessionId: string;
  projectId: string;
  objective: string;
  provider: Mode;
  evidencePolicy: 'artifact' | 'runtime' | 'playtest';
  visualMinScore?: number;
  status:
    | 'active'
    | 'paused'
    | 'waiting_permission'
    | 'reviewing'
    | 'completed'
    | 'blocked'
    | 'budget_limited'
    | 'credit_limited'
    | 'interrupted';
  maxRounds: number;
  maxMinutes?: number;
  mediaBudget?: { image: number; video: number; audio?: number };
  activeElapsedMs?: number;
  currentRoundStartedAt?: string;
  roundStartedProgressId?: string;
  contractHash?: string;
  contractProvenance?: 'user-request' | 'legacy-baseline';
  contractVersion?: number;
  userConstraints?: { text: string; at: string; sourceMessageId?: string }[];
  outlineHash?: string;
  acceptanceAnchors?: GoalAcceptanceAnchor[];
  /** Derived from the immutable outline, never from a model's current plan. */
  acceptanceAnchorProvenance?: 'approved-plan' | 'initial-model-plan';
  checkpointCount?: number;
  runtime?: GoalRuntimeState;
  supervision?: GoalSupervision;
  rounds: number;
  noProgressRounds: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  currentRunId?: string;
  nextRunAt?: string;
  lastRunId?: string;
  reason?: string;
  evidence: GoalEvidence[];
  completion?: {
    at: string;
    contractHash: string;
    sourceVersion?: string;
    environmentVersion?: string;
  };
  invalidation?: { at: string; reason: string; previousContractHash?: string };
}
export interface CapabilityRequest {
  id: string;
  sessionId: string;
  projectId: string;
  pluginId: string;
  reason: string;
  state: 'pending' | 'resolved' | 'declined';
  createdAt: string;
}
export interface WorkflowView {
  plan?: AgentPlan;
  planExecution?: PlanExecution;
  goal?: AgentGoal;
  requests: CapabilityRequest[];
}
export interface PlanExecution {
  runId: string;
  mode: 'act' | 'plan';
  status: RunStatus;
  steps: {
    id: string;
    succeeded: number;
    failed: number;
    checks: number;
    interactions: number;
    verified: boolean;
  }[];
}
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export interface User {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'developer' | 'member';
  status: 'active' | 'disabled';
  createdAt: string;
  revision?: number;
}
export interface LoginSession {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  current: boolean;
}
export interface DeviceAuthorization {
  id: string;
  deviceId: string;
  label: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  revokedAt?: string;
}
export interface LocalAuthorization {
  deviceId: string;
  grantId?: string;
  expiresAt?: string;
  status: 'ready' | 'required';
}
export interface Project {
  id: string;
  name: string;
  description: string;
  engine: string;
  expertTeamId?: ExpertTeamId | null;
  capabilityPauses?: ProjectCapabilityPauses;
  root: string;
  createdAt: string;
  updatedAt?: string;
  source?: 'created' | 'imported';
  status?: 'active' | 'archived';
  access?: 'read' | 'write' | 'revoked';
  revision?: number;
  rootIdentity?: { dev: string; ino: string };
  /** Host-only marker on an internal task project after its Git checkout is retired. */
  workspaceArchived?: boolean;
  /** Provenance of projects copied in earlier versions. */
  restoredFrom?: { projectId: string; playtestId: string; sourceSha256: string; entry: string };
}
export interface ProjectDirectoryGrant {
  grantId: string;
  root: string;
  name: string;
  engine: string;
  access: 'read' | 'write';
  expiresAt: string;
  projectId?: string;
}
export interface EngineConnection {
  id: string;
  projectId: string;
  engine: 'godot';
  version: string;
  executableName: string;
  sha256: string;
  enabled: boolean;
  revision: number;
  projectRevision: number;
  needsAuthorization: boolean;
  updatedAt: string;
}
export interface EngineGrant {
  grantId: string;
  projectId: string;
  version: string;
  executableName: string;
  sha256: string;
  expiresAt: string;
  scope: string;
}
export interface EngineArtifact {
  id: string;
  path: string;
  bytes: number;
  sha256: string;
  mime: string;
}
export interface EnginePhase {
  name: 'import' | 'capture-setup' | 'run' | 'script' | 'check_script' | 'probe_signal' | 'probe_state' | 'playtest';
  code: number | null;
  signal: string | null;
  durationMs: number;
  errorCount: number;
  warningCount: number;
}
export interface EngineJob {
  id: string;
  projectId: string;
  runId?: string;
  action: 'validate' | 'run' | 'script' | 'check_script' | 'probe_signal' | 'probe_state' | 'playtest';
  script?: string;
  signalProbe?: import('./godot-signal-probe.ts').GodotSignalProbe;
  signalProbeReport?: import('./godot-signal-probe.ts').GodotSignalProbeReport;
  stateProbe?: import('./godot-state-probe.ts').GodotStateProbe;
  stateProbeReport?: import('./godot-state-probe.ts').GodotStateProbeReport;
  frames: number;
  timeoutSeconds: number;
  requestId: string;
  /** Caller-selected full project version, compared with the actual isolated snapshot before any engine phase. */
  expectedSourceSha256?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  stage: 'snapshot' | 'import' | 'capture-setup' | 'run' | 'script' | 'check_script' | 'probe_signal' | 'probe_state' | 'playtest' | 'finished';
  version: string;
  executableSha256: string;
  startedAt: string;
  endedAt?: string;
  error?: string;
  code?: string;
  snapshot?: { sha256: string; fileCount: number; totalBytes: number; excludedCount: number };
  phases: EnginePhase[];
  artifacts: EngineArtifact[];
  diagnostics: string[];
  verification: 'not_run' | 'process_only' | 'tests_passed' | 'tests_failed' | 'unreported';
  nativeMovie?: import('./godot-movie.ts').GodotMovieCapture;
}
export type EngineJobSummary = Pick<
  EngineJob,
  | 'id'
  | 'projectId'
  | 'runId'
  | 'action'
  | 'script'
  | 'status'
  | 'stage'
  | 'version'
  | 'startedAt'
  | 'endedAt'
  | 'error'
  | 'snapshot'
  | 'verification'
>;
export interface ChatMessage {
  /** Host-bound interpretation of this user message, never accepted in a request. */
  memoryDirective?: {
    action: 'remember'|'correct'|'observe'|'feedback'|'session'|'turn'|'resetSession'|'resetTurn';
    title?: string; value?: string; previous?: string; noteId?: string; temporary?: boolean;
    quote: string; sha256: string; sessionId: string; messageId: string;
  };
  /** A user instruction submitted to a live run. Applied when Pi adds it to the context. */
  steering?: { requestId: string; applied: boolean; queuedAt?:string; includedAt?:string; acknowledgedAt?:string; resumedBy?:string };
  /** Host-created continuation guidance; never user-supplied authority. */
  origin?: 'goal-supervisor' | 'host-diagnostic' | 'browser-delegation' | 'personal-delegation';
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
  mode: Mode;
  runId?: string;
  sample?: boolean;
  assetIds?: string[];
  referenceIds?: string[];
}
export interface Session {
  /** Local browser storage scope. A delegated chat never inherits its parent's login. */
  browserMode?: 'shared' | 'isolated';
  browserParentId?: string;
  /** Current opening preference, also used by host-initiated Goal continuations. */
  browserPreference?: 'panel' | 'system';
  worktree?: { branch: string; path: string };
  id: string;
  projectId: string;
  title: string;
  messages: ChatMessage[];
  transcript: unknown[];
  parentId?: string;
  forkPoint?: string;
  activeRunId?: string;
  status: RunStatus | 'idle';
  workMode?: WorkMode;
  expertTeamChoice?: ExpertTeamChoice;
  createdAt: string;
  updatedAt: string;
  projectRevision?: number;
  revision?: number;
  archivedAt?: string;
  pinned?: boolean;
  forkRunId?: string;
  forkSourceTitle?: string;
  forkContext?: 'recorded' | 'reconstructed' | 'sample';
}
export type SessionView = Omit<Session, 'transcript'> & {
  boardPending?: boolean;
  /** Only set by the local Agent for an unbound, unused chat. */
  canSwitchProject?: boolean;
};
export type SessionSummary = Omit<SessionView, 'messages'> & {
  completionId?: string;
  goalPending?: boolean;
  messageCount: number;
  preview: string;
};
export interface SessionPage {
  items: SessionSummary[];
  nextCursor: string | null;
  total: number;
}
export interface Run {
  requirements?: import('./task-requirements.ts').TaskRequirements;
  /** Verified files produced by finished terminal jobs. */
  /** Immutable execution root, including the original worktree, for file receipts. */
  deliveryRoot?: string;
  /** Host-verified external output versions, never populated from model text. */
  externalDeliveries?: Record<string, { version: string; revision?: number; edited?: boolean }>;
  outputPaths?: string[];
  resumeFromRunId?: string;
  skillIds?: string[];
  browserPreference?: 'system'|'panel';
  /** Domain result held separately from the execution lifecycle. */
  delivery?: { status: 'failed'|'partial'|'unverified'|'blocked'|'awaiting_user'; refs:string[] };
  hasReportDraft?: boolean;
  /** Exact session version delivered with this reply. Does not imply a read receipt. */
  workspaceDelivery?: import('./session-workspace.ts').WorkspaceRef;
  assetIds?: string[];
  referenceIds?: string[];
  id: string;
  sessionId: string;
  projectId: string;
  status: RunStatus;
  mode: Mode;
  workMode?: WorkMode;
  expertTeamId?: ExpertTeamId | null;
  discoveredSkillIds?: string[];
  goalId?: string;
  prompt: string;
  startedAt: string;
  endedAt?: string;
  error?: string;
  stopReason?: 'repeated-tool-loop';
  text: string;
  taskId?: string;
  taskOccurrenceId?: string;
  toolCount?: number;
  toolErrorCount?: number;
  toolContext?: { originalChars: number; retainedChars: number };
  historyContext?: HistoryContextStats;
}
export function canInspectDrafts(run?: Pick<Run,'goalId'|'status'|'delivery'|'hasReportDraft'>) {
  return !!run?.hasReportDraft && run.status !== 'completed';
}
export interface HistoryContextStats {
  estimatedTokens: number;
  /** Effective working window, including the output reserve. */
  budgetTokens: number;
  contextPolicy?: 'working-context-258k-v1' | 'working-context-258k-v2';
  /** Physical/configured capacity; never used to bypass the working window. */
  modelContextWindowTokens?: number;
  inputBudgetTokens?: number;
  /** Minimum projection reserve; the final request may use more up to its ceiling. */
  outputReserveTokens?: number;
  outputCeilingTokens?: number;
  outputReserveKind?: 'minimum';
  requestReserveTokens?: number;
  /** Conservative UTF8 envelope estimates, independent of native token usage. */
  contextFootprintBytes?: number;
  workingByteBudgetBytes?: number;
  workingByteReserveBytes?: number;
  estimateSource: 'bytes' | 'observed';
  messageCount: number;
  sourceMessages: number;
  retainedMessages: number;
  summaryRef?: string;
  summaryCalls: number;
}
export interface ConversationMemoryItem {
  disputedReason?: string;
  kind: 'goal' | 'constraint' | 'decision' | 'reported' | 'pending';
  text: string;
  sourceIds: string[];
}
export type SessionHistorySource = Pick<ChatMessage, 'id' | 'role' | 'runId' | 'origin' | 'sample'> & {
  /** Historical provenance only. Never grants permission for a new action. */
  authority: 'user' | 'data';
};
export function isHistoricalUser(source: Pick<ChatMessage, 'role' | 'origin' | 'sample'>) {
  return source.role === 'user' && !source.origin && !source.sample;
}
export interface ConversationMemoryView {
  id: string;
  at: string;
  items: ConversationMemoryItem[];
  sourceMessages: number;
  sources: (SessionHistorySource & { preview: string })[];
  mode: Mode;
}
export interface SessionHistoryPage {
  text: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
  found: boolean;
  sha256: string;
  source?: SessionHistorySource & { at: string };
  /** Exclusive cursor for older matching records. offset only pages within one response. */
  nextBeforeMessageId?: string | null;
}
export type RunActivity = Omit<Run, 'prompt' | 'text'> & {
  results?: import('./run-results.ts').RunResults;
};
export type ToolOutputGuardReceipt = {
  code: 'TOOL_OUTPUT_TOO_LARGE';
  originalChars: number;
  originalUtf8Bytes: number;
  inputLimitBytes: number;
};
export interface ToolDetail {
  diagnostic?: {
    delivery: 'not_executed'|'failed'|'sent'|'unknown';
    recovery: 'correct_input'|'verify_first'|'read_or_switch'|'inspect';
    attempts: number;
    stage?: string; code?: string | number; reason?: string; next?: string;
  };
  deliveryError?: string;
  systemPermission?: 'files' | 'command' | 'elevation';
  feedback?: {
    call: 'completed' | 'failed';
    task: 'failed' | 'unsupported' | 'unknown' | 'uncovered' | 'partial';
    hint: string;
  };
  sourceMutation?: import('./source-mutation.ts').SourceMutationReceipt;
  exactPage?: boolean;
  outputGuard?: ToolOutputGuardReceipt;
  id: string;
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  name: string;
  argsSummary: string;
  summary: string;
  isError: boolean;
  state: 'running' | 'completed' | 'failed' | 'unknown';
  originalChars: number;
  retainedChars: number;
  payloadChars: number;
  sha256: string;
  at: string;
  version: 1;
}
export interface ToolDetailPage {
  detail: ToolDetail;
  text: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
  found: boolean;
}
export interface RunEvent {
  id: string;
  runId: string;
  seq: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}
export interface Plugin {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  publisher: string;
  icon: string;
  color: string;
  capabilities: string[];
  tools: string[];
  installed: boolean;
  enabled: boolean;
  available?: boolean;
}
export interface Skill {
  id: string;
  scope?: CapabilityScope;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  category: string;
  updatedAt: string;
  origin?: 'cloud' | 'local';
  format?: 'markdown' | 'agent-skill';
  revision?: number;
  sha256?: string;
  slug?: string;
  fileCount?: number;
  totalBytes?: number;
}
export type SkillSummary = Omit<Skill, 'content'> & { bundleSha256?: string };
export const skillCategories = ['策划', '程序', '美术', '测试', '内容创作', '自定义'] as const;
export interface SkillMarketEntry {
  featured?: boolean;
  id: string;
  name: string;
  description: string;
  category: (typeof skillCategories)[number];
  publisher: string;
  version: string;
  sha256: string;
  fileCount: number;
  totalBytes: number;
}
export interface SkillMarketPackage {
  rootName: string;
  files: { path: string; base64: string }[];
}
export interface SkillResource {
  path: string;
  bytes: number;
  sha256: string;
  mime: string;
}
export interface SkillImportPreview {
  grantId: string;
  name: string;
  description: string;
  instructions: string;
  files: SkillResource[];
  totalBytes: number;
  sha256: string;
  expiresAt: string;
  ignored: string[];
  replaceId?: string;
}
export interface Asset {
  soundKind?: import('./music.ts').SoundKind;
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  projectId?: string;
  createdAt: string;
  updatedAt?: string;
  folderId?: string;
  deletedAt?: string;
}
export interface AssetFolder {
  id: string;
  name: string;
  parentId?: string;
  createdAt: string;
}
export interface StorageInfo {
  billing?: {
    metered: boolean;
    yuanPerGBMonth: number;
    foodPerYuan: number;
    bytes: number;
    monthYuan: number;
    deductedFood: number;
    unpaidFood: number;
  };
  driver: 'local' | 'oss';
  label: string;
  quotaBytes: number;
  fileLimitBytes: number;
  usedBytes?: number;
  reservedBytes?: number;
}
export type GenerationKind = 'image' | 'video' | 'audio';
export interface GenerationJob {
  id: string;
  projectId: string;
  sessionId: string;
  kind: GenerationKind;
  name: string;
  model: string;
  status:
    | 'created'
    | 'submitting'
    | 'queued'
    | 'running'
    | 'ingesting'
    | 'completed'
    | 'failed'
    | 'unknown';
  createdAt: string;
  updatedAt: string;
  upstreamTaskId?: string;
  audioOutput?: {
    durationSeconds: number;
    originalDurationSeconds: number;
    sampleRate: number;
    channels: number;
    rms: number;
    peak: number;
    providerLogId?: string;
  };
  asset?: Asset;
  sourceReferenceAssetId?: string;
  sourceReferenceSha256?: string;
  /** Additional inputs to one image generation, in their original provider order. */
  additionalReferences?: { assetId: string; sha256: string }[];
  lastFrameAssetId?: string;
  lastFrameSha256?: string;
  videoAlphaAnchors?: import('./video-alpha-anchor.ts').VideoAlphaAnchors;
  /** Digest of the stored original prompt, never its private text. */
  promptSha256?: string;
  layers?: {
    zIndex: number;
    name?: string;
    description?: string;
    size?: string;
    boundingBox?: import('./generation-layers.ts').GenerationLayerBox;
    asset: Asset;
  }[];
  error?: string;
  delivery?: {
    stage: 'storage';
    code: 'ASSET_QUOTA_EXCEEDED' | 'ASSET_FILE_TOO_LARGE';
    cachedOutputSha256: string;
    requiredBytes?: number;
    availableBytes?: number;
    noNewGeneration: true;
  };
  requestId: string;
  /** Original accepted response only; never permission to create a new generation. */
  recovery?: {
    kind: 'layer-background-metadata-v1';
    state: 'available' | 'ingesting' | 'unknown' | 'completed' | 'failed';
    available: boolean;
    responseSha256: string;
    originalErrorSha256: string;
    intentId?: string;
    resultId?: string;
    noNewGeneration: true;
  };
}
export interface GamePreview {
  historicalEntry?: boolean;
  id: string;
  projectId: string;
  entry: string;
  url: string;
  sourceSha256: string;
  expiresAt: string;
  active: boolean;
  sessionId?: string;
  runId?: string;
  purpose?: 'agent' | 'playtest';
  createdAt?: string;
  lastUsedAt?: string;
  busy?: boolean;
  canClose?: boolean;
  historicalPlaytestId?: string;
  expectedAsset?: import('./game-asset-slots.ts').PreviewAssetCheck;
}
export interface BrowserPlaytestReplay {
  baselinePlaytestId: string;
  baselineSourceSha256: string;
  change: 'same-source' | 'asset-only' | 'source-changed';
  expectedAsset?: import('./game-asset-slots.ts').PreviewAssetCheck;
}
export interface PlaytestAudioMarker {
  observationId: string;
  observedAt: string;
  step: number;
  phase?: string;
  phaseProvenance: 'game-declared-untrusted';
}
export interface PlaytestAudioSample {
  id: string;
  playtestId: string;
  projectId: string;
  sessionId: string;
  sourceSha256: string;
  captureSessionId: string;
  sourceWebContentsId: number;
  sourceURL: string;
  startedAt: string;
  endedAt: string;
  captureReadyAt?: string;
  observationTiming: 'request-and-collection';
  offsetSeconds: number;
  durationSeconds: number;
  sampleRate: number;
  channels: number;
  frameCount: number;
  mime: 'audio/wav';
  sha256: string;
  bytes: number;
  webm: { mime: 'audio/webm'; sha256: string; bytes: number };
  manifestSha256: string;
  rms: number;
  peak: number;
  silent: boolean;
  startObservation: PlaytestAudioMarker;
  endObservation?: PlaytestAudioMarker;
  provenance: 'host-webcontents-audio-capture';
  audiovisualParent?: import('./playtest-video.ts').BrowserAudiovisualParent;
  playbackMuted: true;
  acceptance: false;
}
/** Canonical model input derived from an independently sealed native movie.
 * Browser identifiers and WebM lineage are intentionally absent. */
export interface NativePlaytestAudioSample extends Omit<PlaytestAudioSample,
  'captureSessionId' | 'sourceWebContentsId' | 'sourceURL' | 'captureReadyAt' |
  'observationTiming' | 'webm' | 'startObservation' | 'endObservation' | 'provenance' | 'audiovisualParent'> {
  provenance: 'godot-movie-writer-audio';
  clock: 'fixed-engine-time';
  parent: {
    engineJobId: string; movieManifestSha256: string;
    container: { sha256: string; bytes: number; mime: 'video/x-msvideo' };
    exactPcm: { sha256: string; bytes: number; sampleRate: number; channels: number };
  };
  conversion: 'ffmpeg-mono-24000-pcm16';
}
export type CapturedPlaytestAudioSample = PlaytestAudioSample | NativePlaytestAudioSample;
export interface PlaytestAudioCapture {
  status: 'pending' | 'recording' | 'available' | 'disabled' | 'unavailable';
  requestedSeconds: number;
  maxSamples: number;
  samples: PlaytestAudioSample[];
  reason?: string;
  failures?: { at: string; reason: string }[];
  provenance: 'host-webcontents-audio-capture';
  playbackMuted: true;
  acceptance: false;
}
export interface PlaytestCondition {
  field: string;
  op: 'eq' | 'ne' | 'gte' | 'lte' | 'truthy';
  value?: string | number | boolean | null;
}
export interface PlaytestActionRule {
  when: PlaytestCondition[];
  actionId: string;
}
export interface PlaytestActionCycle {
  sourceSha256: string;
  period: number;
  repeats: number;
  firstInput: number;
  lastInput: number;
  transitions: {
    actionId: string;
    operation: 'CLICK' | 'PRESS_KEY';
    ruleIndex: number;
    fromObservationId: string;
    toObservationId: string;
    fromStateSha256: string;
    toStateSha256: string;
  }[];
}
export interface PlaytestStartRuleGap {
  sourceSha256: string;
  firstObservationId: string;
  lastObservationId: string;
  stateSha256: string;
  unchangedMs: number;
  observedInputActionIds: string[];
  omittedActionCount: number;
}
export interface PlaytestStageRuleGap extends PlaytestStartRuleGap {
  phase: string;
  field: string;
  observedValue: number;
  ruleValues: number[];
  confirmedInputActions: number;
}
export interface PlaytestRuleEffectGap extends PlaytestStartRuleGap {
  ruleIndex: number;
  actionId: string;
  inputObservationId: string;
  confirmedInputActions: number;
  shadowedRule?: { ruleIndex: number; actionId: string };
}
export interface PlaytestResourceLoad {
  path: string;
  httpStatus: number | null;
  requests: number;
  sha256?: string;
  bytes?: number;
}
export interface PlaytestResourceLoads {
  sourceSha256: string;
  observedFrom: string;
  observedUntil: string;
  coverage: 'observed' | 'partial' | 'unavailable';
  totalRequests: number;
  pendingRequests: number;
  omittedRequests: number;
  entries: PlaytestResourceLoad[];
  mediaWithoutObservedRequest: { count: number; examples: string[] };
}
export interface PlaytestObservationEvidence {
  provenance: 'game-declared-untrusted';
  observationId: string;
  observedAt: string;
  step: number;
  sourceSha256: string;
  evidenceRef: string;
  evidenceSha256: string;
  evidenceBytes: number;
  captureId?: string;
  captureSha256?: string;
  captureKind?: 'sample-jpeg' | 'final-png';
  captureCollectedAt?: string;
}
export interface PlaytestCaptureTarget {
  id: string;
  all: PlaytestCondition[];
  afterMs?: number;
  beforeActionId?: string;
  evidence?: PlaytestObservationEvidence;
  miss?:
    | { reason: 'condition-type'; field: string; expected: string; observed: string | number | boolean }
    | { reason: 'dwell'; observedForMs: number }
    | { reason: 'pixels-unavailable' };
}
export interface PlaytestMotionProbe {
  manifestPath: string;
  manifestSha256: string;
}
export type PlaytestMotionReceipt =
  | {
      status: 'recorded';
      sha256: string;
      bytes: number;
      observedCalls: number;
      retainedCalls: number;
      bindingProtocol?: 'playtest-prepared-motion-v2';
    }
  | { status: 'unavailable'; reason: string };
export interface PlaytestAssertionSampleMarker {
  observationId: string;
  observedAt: string;
  step: number;
  phase?: string;
  value?: string | number | boolean | null;
  missing?: true;
  valueUnavailable?: true;
}
export interface PlaytestAssertionSampling {
  coverage: 'native-observation-samples';
  provenance: 'game-declared-untrusted';
  sourceSha256: string;
  samples: number;
  missingSamples: number;
  unavailableValueSamples: number;
  numericSamples: number;
  first: PlaytestAssertionSampleMarker;
  last: PlaytestAssertionSampleMarker;
  min?: PlaytestAssertionSampleMarker;
  max?: PlaytestAssertionSampleMarker;
}
export interface PlaytestJob {
  id: string;
  projectId: string;
  sessionId: string;
  runId?: string;
  requestId: string;
  status: 'running' | 'passed' | 'failed' | 'interrupted';
  goal: string;
  startedAt: string;
  endedAt?: string;
  previewId: string;
  sourceSha256: string;
  /** Prospective host execution evidence; historical records remain unknown. */
  executionBoundary?: {
    status: 'stable' | 'unknown';
    reason?: string;
    start?: { ref: string; sha256: string };
    finish?: { ref: string; sha256: string };
    grantsAcceptance: false;
  };
  /** Native caller-selected version; actual sourceSha256 always comes from the engine snapshot. */
  expectedSourceSha256?: string;
  /** Browser host time before its fresh fingerprint/capture, including preview reuse. Not result/log read time. */
  sourceObservedAt?: string;
  replay?: BrowserPlaytestReplay;
  steps: number;
  limits?: { maxSteps?: number; maxDurationSeconds: number; nativeStageDurationSeconds?: number };
  inputActions: number;
  /** Host-recorded entry and first use of confirmed controls. Excludes timing,
   * repeated presses, user text and requested but unexecuted rules. */
  inputProfile?: { entry?: string; actions: string[] };
  requestIds: string[];
  /** Browser-only rules for reproducible input against observed state and actions. */
  actionRules?: PlaytestActionRule[];
  /** The caller expects an automatic opening before the first matching rule. */
  waitForInitialRule?: boolean;
  /** The caller expects a later interactive state to advance automatically. */
  waitForStageRule?: boolean;
  /** Unchanged opening observations have inputs that the configured rules cannot select. */
  startRuleGap?: PlaytestStartRuleGap;
  /** Stable observed inputs after the rules exhausted their numbered states. */
  stageRuleGap?: PlaytestStageRuleGap;
  /** Confirmed input did not change the observations and other inputs remain available. */
  ruleEffectGap?: PlaytestRuleEffectGap;
  /** Named observed captures preserved independently of the rolling frame window. */
  captureTargets?: PlaytestCaptureTarget[];
  /** Source-bound evidence of an observed, closed cycle of confirmed inputs. */
  actionCycle?: PlaytestActionCycle;
  screenshotSha256?: string;
  captures?: {
    id: string;
    seconds: number;
    phase?: string;
    sha256: string;
    bytes: number;
    observationId?: string;
    observedAt?: string;
    capturedAt?: string;
    sourceSha256?: string;
    phaseProvenance?: 'game-declared-untrusted';
    nativeFrame?: {
      version: 'godot-rendered-frame-v1'; engineJobId: string;
      movieManifestSha256: string; containerSha256: string;
      observationsSha256: string; driverSha256: string;
      frameIndex: number; engineFrame: number;
      provenance: 'original-avi-jpeg'; clock: 'fixed-engine-time'; acceptance: false;
    };
  }[];
  nativeCaptureReceipt?: { version: 'godot-stage-captures-v1'; sha256: string; bytes: number };
  nativeCaptureUnavailable?: string;
  finalCaptureSeconds?: number;
  /** Bounded host-bound draw diagnostics; never a visibility or visual acceptance result. */
  renderingCaptures?: import('./system-one.ts').PlaytestRenderingReceipt[];
  motionProbe?: PlaytestMotionProbe;
  motionTimeline?: PlaytestMotionReceipt;
  renderingUnavailable?: { captureId: string; reason: string }[];
  /** Scoped local HTTP responses during a browser playtest. Rendering and playback are separate evidence. */
  resourceLoads?: PlaytestResourceLoads;
  /** Last actual observed contract state; page/game declarations remain untrusted. */
  lastObservedState?: Record<string, unknown>;
  lastObservation?: {
    id: string;
    observedAt: string;
    sourceSha256: string;
    provenance: 'game-declared-untrusted';
  };
  runtimeDiagnostics?: import('./system-one.ts').BrowserRuntimeDiagnostics & {
    sourceSha256: string;
    observationId: string;
    step: number;
    captureId?: string;
    captureSha256?: string;
    captureKind?: 'sample-jpeg' | 'final-png';
    capturedAt?: string;
  };
  /** Bounded host failure tail; complete failures remain in the source-bound trace. */
  browserFailures?: import('./system-one.ts').PlaytestBrowserFailure[];
  browserFailureCount?: number;
  /** Explicit experiment stop condition, independent of victory or a model's DONE. */
  stopWhen?: { all: PlaytestCondition[]; after?: PlaytestCondition[]; holdMs?: number };
  /** First observation satisfying the optional prerequisite for the later stop. */
  stopAfterEvidence?: PlaytestObservationEvidence;
  completionReason?: 'model-done' | 'stop-when';
  stopEvidence?: {
    match: PlaytestObservationEvidence;
    satisfied: boolean;
    requestedHoldMs: number;
    holdObservedMs: number;
    holdSamples: number;
    /** A sampled, no-input interval; game time was not frozen or modified. */
    timing: 'observation-and-capture; sampled-hold';
    lastObservationId: string;
  };
  assertions: (PlaytestCondition & {
    /** Omitted means final, including on all historical jobs. */
    timing?: 'final' | 'ever';
    passed?: boolean;
    observed?: unknown;
    observedMissing?: boolean;
    observedTruncated?: boolean;
    /** Bounded actual samples; never changes assertion matching or grants acceptance. */
    sampledObservations?: PlaytestAssertionSampling;
    evidence?: PlaytestObservationEvidence;
  })[];
  error?: string;
  engineJobId?: string;
  rendering?: 'headless' | 'native-window' | 'browser-window';
  audio?: 'muted';
  /** Only start browser audio windows while these observed conditions all match. */
  audioSampleWhen?: PlaytestCondition[];
  /** Output remains muted; captured samples independently attest actual bytes. */
  audioCapture?: PlaytestAudioCapture;
  videoSample?: { seconds: number; when?: PlaytestCondition[]; includeAudio?: boolean };
  videoCapture?: import('./playtest-video.ts').PlaytestVideoCapture;
  nativeMedia?: {
    status: 'available' | 'unavailable' | 'partial';
    engineJobId: string; reason?: string;
    movie?: import('./godot-movie.ts').GodotMovieReceipt;
    audioSamples: NativePlaytestAudioSample[];
    provenance: 'godot-movie-writer'; clock: 'fixed-engine-time'; acceptance: false;
  };
  nativeRequestSha256?: string;
  browserRequestSha256?: string;
  browserInputLog?: { version: 'browser-input-archive-v1'; sha256: string; bytes: number };
  browserInputRecipe?: { version: 'browser-input-recipe-v1'; sha256: string; bytes: number };
  browserInputRecipeUnavailable?: string;
  inputReplay?: {
    baselinePlaytestId: string; baselineSourceSha256: string; recipeSha256: string;
    totalCommands: number; confirmedCommands: number;
    scope: 'same-browser-input-commands'; timing: 'host-command-durations-only'; acceptance: false;
  };
  nativeInputRecipe?: { version: 'godot-input-recipe-v1'; sha256: string; bytes: number };
  nativeInputRecipeUnavailable?: string;
  nativeReplay?: {
    baselinePlaytestId: string; baselineSourceSha256: string; recipeSha256: string;
    change: 'same-source' | 'source-changed'; confirmedCommands: number; totalCommands: number;
    acceptance: false;
  };
}
export type GodotReplayCommand = {
  beforeObservationId: string; afterObservationId: string;
  beforeEngineFrame: number; afterEngineFrame: number;
} & ({ operation: 'PRESS_KEY'; actionId: string; key: string; frames: number } |
  { operation: 'WAIT'; waitFrames: 60 });
export interface GodotObservation {
  id: string;
  /** Fixed driver process frame counter, separate from game-declared state. */
  engineFrame?: number;
  /** Completed native draw counter; only new visible fixed drivers record it. */
  renderedFrame?: number;
  state: Record<string, unknown>;
  actions: { id: string; label: string; key: string; frames: number }[];
  /** Fixed driver capability, absent on legacy observations or at the command limit. */
  waitFrames?: 60;
}
export interface Schedule {
  id: string;
  name: string;
  prompt: string;
  projectId: string;
  frequency: 'daily' | 'interval';
  time: string;
  intervalMinutes: number;
  timezone: string;
  mode: Mode;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt?: string;
  lastStatus?: string;
  lastSessionId?: string;
  createdAt: string;
  authorization?: 'ready' | 'required';
  authorizationExpiresAt?: string;
  lastError?: string;
  revision?: number;
  lastOccurrenceId?: string;
}
export interface TaskOccurrence {
  id: string;
  taskId: string;
  taskName: string;
  projectId: string;
  prompt: string;
  mode: Mode;
  source: 'scheduled' | 'manual';
  scheduledAt: string;
  createdAt: string;
  status: RunStatus | 'queued' | 'skipped' | 'authorization_required' | 'project_unavailable';
  sessionId?: string;
  runId?: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  attempts?: number;
  nextAttemptAt?: string;
}
export interface ModelConfig {
  imageInput?: import('./model-budget.ts').ImageInputMode;
  alias: string;
  label: string;
  modelId: string;
  enabled: boolean;
  revision?: number;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}
export type AgentModelRole = 'main' | 'coding' | 'art' | 'review';
export type AgentReasoningEffort = 'none' | 'low' | 'high' | 'max';
export interface AgentModelRouting {
  reasoning?: { modelId: string; levels: AgentReasoningEffort[]; effort: AgentReasoningEffort };
  imageInputs?: Record<string, import('./model-budget.ts').ImageInputMode>;
  /** Request-scoped fixed selection for a board task. Never an account preference. */
  taskModelId?: string;
  mode: 'configured' | 'fixed' | 'smart';
  modelId?: string;
  revision: number;
  configuredModel: { modelId: string; label: string };
  availableModels: { modelId: string; label: string }[];
  roles: Record<AgentModelRole, ModelConfig>;
}
export interface Audit {
  id: string;
  actor: string;
  action: string;
  detail: string;
  at: string;
}
export interface Usage {
  priceRevision?: number;
  charge?: import('./pricing.ts').Charge;
  cachedAudioTokens?: number;
  imagePixels?: number[];
  referenceCount?: number;
  layered?: boolean;
  id: string;
  userId: string;
  model: string;
  capability?: 'chat' | 'decision' | 'image' | 'video' | 'vision' | 'audio' | 'audio-generation';
  traceId?: string;
  spanId?: string;
  audioTokens?: number;
  audioSeconds?: number;
  agentModelRole?: AgentModelRole;
  modelSelectionRevision?: number;
  status: string;
  durationMs: number;
  totalTokens?: number;
  at: string;
  promptTokens?: number;
  /** A provider-reported subset of promptTokens; absent if unknown. */
  cachedPromptTokens?: number;
  completionTokens?: number;
  reasoningEffort?: import('./account.ts').ReasoningEffort;
  upstreamStatus?: number;
  transportCode?: string;
  failureReason?:
    'upstream_error' | 'network_error' | 'stream_incomplete' | 'client_cancelled' | 'timeout';
}
export interface AdminPage<T> {
  items: T[];
  total: number;
  nextCursor?: string;
}
export interface AdminIdentity {
  id: string;
  name: string;
  email: string;
}
export type AdminUsage = Usage & { user?: AdminIdentity };
export type AdminAudit = Audit & { user?: AdminIdentity };
export interface AdminPlugin {
  id: string;
  name: string;
  version: string;
  tools: string[];
  available: boolean;
  revision: number;
  installedUsers: number;
  enabledUsers: number;
}
export interface AdminOverview {
  model: ModelConfig;
  arkConfigured: boolean;
  totals: {
    users: number;
    activeUsers: number;
    modelRequests: number;
    runningRequests: number;
    failedRequests: number;
    totalTokens: number;
    tokenRequests: number;
    assets: number;
    storageBytes: number;
  };
}
export interface CloudBootstrap {
  /** Authenticated backend build identity; never a user- or model-provided claim. */
  runtimeVersion?: string;
  permissions?: { mode: 'full' | 'custom'; revision: number };
  user: User;
  plugins: Plugin[];
  skills: SkillSummary[];
  assets: Asset[];
  model: ModelConfig;
  agentModelRouting?: AgentModelRouting;
  arkConfigured: boolean;
  demoAllowed: boolean;
  features?: {
    systemOne?: boolean;
    generations?: boolean;
    contentGeneration?: Record<GenerationKind, boolean>;
    generationConfigured?: { image: boolean; video: boolean };
    generationHistory?: boolean;
    referenceLayerHistory?: boolean;
    audioGeneration?: boolean;
    imageMultipleReferences?: boolean;
    videoLastFrame?: boolean;
    videoAlphaAnchors?: boolean;
    videoAlphaAnchorPadding?: boolean;
    assetPromptReview?: boolean;
    assetPromptReviewPolicyVersion?: 'asset-prompt-fidelity-v1' | 'asset-prompt-fidelity-v2';
    publications?: boolean;
    officialMusic?: boolean;
    capabilityModels?: boolean;
    permissionDefaults?: boolean;
    perception?: boolean;
    agentModelRouting?: boolean;
  };
  folders?: AssetFolder[];
  storage?: StorageInfo;
}
export interface PersonalModel {
  imageInput?: import('./model-budget.ts').ImageInputMode;
  enabled: boolean;
  configured: boolean;
  revision: number;
  baseUrl: string;
  modelId: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
}
export interface LocalBootstrap {
  assistant?: import('./personal-agent.ts').PersonalOverview;
  archivedSessionHours?: number;
  personalModel?: PersonalModel;
  projects: Project[];
  sessions: SessionSummary[];
  sessionCounts?: Record<string, { active: number; archived: number; total: number }>;
  schedules: Schedule[];
  skills?: SkillSummary[];
  runtime: {
    visualReviews?: boolean;
    framework: string;
    sandbox: string;
    online: boolean;
    deviceId?: string;
    workflowModes?: boolean;
    automaticGameGoals?: boolean;
    automaticGeneralGoals?: boolean;
    gameAssetSlots?: boolean;
    previewReplacement?: boolean;
    subAgents?: boolean;
    traces?: boolean;
    referenceMedia?: boolean;
    artifactPreview?: boolean;
    uiState?: boolean;
    longHorizon?: boolean;
    traceReview?: boolean;
    computer?: { nativeWindows: boolean; browsers: ('chrome' | 'msedge')[] } | null;
    isolation?: { available: boolean; projectFiles?: boolean; platform: string; engine: string; error?: string };
  };
}
export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  readOnly: boolean;
}
export const mcpResponseMiB = { default: 64, min: 1, max: 256 } as const;
export interface McpPlugin {
  skippedTools?: { name: string; reason: string }[];
  responseLimitMiB?: number;
  scope?: CapabilityScope;
  id: string;
  projectId: string;
  name: string;
  transport: 'stdio' | 'http';
  access: 'read' | 'write';
  domains: string[];
  endpoint?: string;
  filename?: string;
  sha256?: string;
  enabled: boolean;
  revision: number;
  tools: McpToolInfo[];
  approvedTools: string[];
  catalogHash?: string;
  hasCredentials: boolean;
  lastProbe?: { ok: boolean; at: string; error?: string };
}
export interface McpFileGrant {
  grantId: string;
  filename: string;
  sha256: string;
  bytes: number;
  expiresAt: string;
}
export const now = () => new Date().toISOString();
