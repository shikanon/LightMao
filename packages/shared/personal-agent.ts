import type { Asset } from './types.ts';
import type { WorkspaceRef } from './session-workspace.ts';

export type AttentionLevel = 'quiet' | 'balanced' | 'active';
export const imNames = {
  feishu: '飞书',
  lark: 'Lark',
  dingtalk: '钉钉',
  wecom: '企业微信',
  wechat: '微信',
  qq: 'QQ',
  slack: 'Slack',
  teams: 'Microsoft Teams',
  discord: 'Discord',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  googlechat: 'Google Chat',
} as const;
export type ImId = keyof typeof imNames;
export type ImProvider = 'feishu' | 'dingtalk';
// These skills belong only to an individual assistant. Publishing them to the
// project capability pool would expose connection instructions to other agents.
export const imSkills = {
  feishu: {
    id: 'feishu-im-context',
    version: '1.1.0',
    connector: '1.0.102',
    source: 'https://github.com/larksuite/cli',
  },
  dingtalk: {
    id: 'dingtalk-im-context',
    version: '1.1.0',
    connector: '1.0.74',
    source: 'https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli',
  },
} as const;
export type PersonalPreferences = {
  revision: number;
  history: boolean;
  applications: boolean;
  recognizeIm: boolean;
  snapshots: boolean;
  shareSummaries: boolean;
  pausedUntil?: string;
  retentionDays: number;
  excluded: string[];
  initiative: AttentionLevel;
  quietStart: number;
  quietEnd: number;
  notify: boolean;
  autoInstall: boolean;
  mutedProviders: ImProvider[];
  excludedProjects: string[];
  mutedProjects: string[];
  focus: string;
  focusUntil?: string;
};
export const defaultPersonalPreferences: PersonalPreferences = {
  revision: 0,
  history: false,
  applications: true,
  recognizeIm: false,
  snapshots: false,
  shareSummaries: false,
  retentionDays: 7,
  excluded: [],
  initiative: 'balanced',
  quietStart: 22,
  quietEnd: 8,
  notify: true,
  autoInstall: false,
  mutedProviders: [],
  excludedProjects: [],
  mutedProjects: [],
  focus: '',
};
export interface PersonalSoul {
  revision: number;
  content: string;
  path: string;
  hasPrevious: boolean;
  issue?: string;
  external?: string;
  fingerprint: string;
}
export type WorkState =
  | 'planned'
  | 'confirm'
  | 'preparing'
  | 'queued'
  | 'running'
  | 'assessing'
  | 'decision'
  | 'blocked'
  | 'reported'
  | 'review'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'taken'
  | 'completed';
export type WorkAction =
  'confirm' | 'cancel' | 'pause' | 'resume' | 'takeover' | 'accept' | 'retry';
export const workLabels: Record<WorkState, string> = {
  planned: '等待展示计划',
  confirm: '等你确认',
  preparing: '准备派发',
  queued: '排队中',
  running: '执行中',
  assessing: '轻喵独立验收中',
  decision: '等你选择',
  blocked: '需要处理',
  reported: '已回复',
  review: '待确认结果',
  paused: '已暂停',
  stopping: '正在停止',
  stopped: '已停止',
  taken: '已接管',
  completed: '已交付',
};
export interface WorkDecision {
  id: string;
  question: string;
  options: string[];
}
export interface PersonalWorkView {
  id: string;
  workMode?: 'act' | 'goal';
  goalId?: string;
  personalGoalId?: string;
  repairRound?: number;
  progressSeq?: number;
  progress?: string;
  planId: string;
  title: string;
  projectName: string;
  projectId?: string;
  sessionId?: string;
  /** Exact attempt to inspect. The same session can host newer work. */
  blockedRunId?: string;
  revision: number;
  version: number;
  state: WorkState;
  decision?: WorkDecision;
  detail?: string;
  allowed: WorkAction[];
}
export interface PersonalMessage {
  id: string;
  seq: number;
  role: 'user' | 'assistant';
  kind: 'chat' | 'plan' | 'progress' | 'result' | 'question' | 'suggestion' | 'note' | 'error';
  text: string;
  at: string;
  workIds?: string[];
  attachments?: Asset[];
  planDigest?: string;
  source?: string;
  projectSessionId?: string;
  personalSource?: number;
  suggestionProjectId?: string;
  dismissed?: boolean;
  provider?: ImProvider;
  localOnly?: boolean;
  files?: string[];
  report?: { more: boolean; length: number };
  assessmentSummary?: string;
  sessionPaths?: string[];
  delivery?: { taskId: string; sessionId: string; projectId: string; title: string; runId?: string };
}
export type PersonalSidebarPage<T> = { items: T[]; nextOffset?: number };
export type PersonalSidebarActivity = Pick<
  PersonalWorkView,
  'id' | 'title' | 'state' | 'projectName' | 'projectId' | 'sessionId' | 'detail'
> & {
  messageId: string;
  at: string;
};
export type PersonalSidebarFile = {
  messageId: string;
  path: string;
  projectId: string;
  projectName: string;
  sessionId: string;
  title: string;
  at: string;
  runId?: string;
  worktree?: boolean;
  /** Versioned session document. Absent for files in the project directory. */
  sessionVersion?: number | 'current';
  workspace?: WorkspaceRef;
};
export type PersonalSnapshot = {
  messages: PersonalMessage[];
  historyRevision: number;
  hasEarlier: boolean;
  works: PersonalWorkView[];
  pending: number;
  next: number;
  turn?: { id: string; text: string };
  draft?: PersonalDraft;
};
export type PersonalDraft = {
  revision: number;
  text: string;
  attachments: Asset[];
  replyTo?: string;
  // Derived on read. Never store another copy of potentially ephemeral text.
  replyPreview?: string;
};
export type PersonalMemory = {
  id: string;
  text: string;
  createdAt: string;
  sourceId?: string;
  expiresAt?: string;
};
export type DesktopActivity = {
  id: string;
  app: string;
  at: string;
  seconds: number;
  im?: ImId;
  excerpt?: string;
  detail?: string;
};
export type ImUsage = {
  id: ImId;
  installed?: boolean;
  activeSeconds: number;
  activeDays: number;
};
export type ActivityOverview = {
  available: boolean;
  snapshotAvailable: boolean;
  issue?: string;
  lastObserved?: string;
  recent: DesktopActivity[];
  im: ImUsage[];
  inventoryAt?: string;
};
export interface PersonalSettings {
  lastSeq: number;
  draftRevision: number;
  preferences: PersonalPreferences;
  soul: PersonalSoul;
  memories: PersonalMemory[];
  activity: ActivityOverview;
  connections: PersonalConnection[];
  qq?: import('./qq-history.ts').QqStatus;
}
export type ChatMode = 'group' | 'p2p';
export type PersonalConnection = {
  mode?: ChatMode;
  limit?: 20 | 100;
  skillVersion?: string;
  id: ImProvider;
  status:
    | 'absent'
    | 'installed'
    | 'disabled'
    | 'authorizing'
    | 'identity'
    | 'connected'
    | 'verified'
    | 'unavailable'
    | 'expired';
  account?: string;
  tenant?: string;
  target?: string;
  reason?: string;
  version?: string;
  lastRead?: string;
  expiresAt?: string;
  days?: number;
  once?: boolean;
  purpose?: string;
  accountId?: string;
  tenantId?: string;
  verificationUrl?: string;
  revision: number;
};
export type ImOperation = {
  mode?: ChatMode;
  limit?: 20 | 100;
  provider: ImProvider;
  revision: number;
  action:
    | 'install'
    | 'identity'
    | 'login'
    | 'finish'
    | 'authorize'
    | 'check'
    | 'disconnect'
    | 'uninstall'
    | 'dismiss';
  target?: string;
  days?: number;
  once?: boolean;
  purpose?: string;
};
export type PersonalOverview = {
  pending: number;
  active: number;
  lastSeq: number;
  sessions: string[];
  observe?: boolean;
};
export type PersonalControl = { id: string; version: number; action: WorkAction };
export type PersonalInput = {
  requestId: string;
  text: string;
  attachmentIds: string[];
  replyTo?: string;
  visibleSeq?: number;
  draftRevision?: number;
};
export type PersonalLocation = { id: string } | { sessionId: string } | { seq: number };
export type PersonalMatch = Pick<PersonalMessage, 'id' | 'role' | 'at'> & { preview: string };
export function workActions(state: WorkState): WorkAction[] {
  switch (state) {
    case 'confirm':
      return ['confirm', 'pause', 'cancel'];
    case 'planned':
    case 'preparing':
      return ['pause', 'cancel'];
    case 'queued':
    case 'running':
    case 'assessing':
    case 'decision':
      return ['pause', 'cancel', 'takeover'];
    case 'paused':
      return ['resume', 'cancel', 'takeover'];
    case 'blocked':
      return ['retry', 'cancel', 'takeover'];
    case 'review':
      return ['accept', 'cancel'];
    case 'reported':
      return [];
    default:
      return [];
  }
}
export const workActionText: Record<WorkAction, string> = {
  confirm: '按计划开始',
  cancel: '停止委托',
  pause: '暂停',
  resume: '继续',
  takeover: '我来接管',
  accept: '确认结果',
  retry: '重新安排',
};
