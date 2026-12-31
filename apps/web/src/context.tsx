import { createContext, useContext } from 'react';
import type { SessionVersion } from './features/message-files';
import type { WorkspaceRef } from '../../../packages/shared/session-workspace';
import type { ExpertTeamChoice } from '../../../packages/shared/expert-teams';
import type {
  CloudBootstrap,
  LocalBootstrap,
  SessionView,
  SkillSummary,
} from '../../../packages/shared/types';
export type Page =
  | 'workspace'
  | 'personal'
  | 'task-board'
  | 'projects'
  | 'sessions'
  | 'plugins'
  | 'skills'
  | 'expert-teams'
  | 'assets'
  | 'schedules'
  | 'settings';
export type SkillTrial = { skillId: string; task?: string; sharedProfileId?: string };
export type SessionPreview = { projectId: string } & (
  | { url: string }
  | { workspace: WorkspaceRef }
  | { path: string; sessionVersion?: SessionVersion; runId?: string }
);
export interface WorkspaceContext {
  cloud: CloudBootstrap;
  catFood?: CatFoodBalance;
  local: LocalBootstrap;
  skills: SkillSummary[];
  session?: SessionView;
  sessionLoading: boolean;
  sessionError: string;
  focusMessageId?: string;
  activeSessionId: string;
  page: Page;
  setPage: (p: Page, resourceSource?: 'official' | 'user') => void;
  openBilling: () => void;
  openPersonalSettings?: () => void;
  openPersonalMessage?: (location: import('../../../packages/shared/personal-agent').PersonalLocation) => void;
  openSession: (id: string, messageId?: string, draft?: string, options?: {
    skillId?: string; preview?: SessionPreview;
  }) => void;
  pendingPreview?: SessionPreview;
  consumePreview: () => void;
  pendingDraft?: string;
  pendingSkillId?: string;
  consumeDraft: () => void;
  refresh: () => Promise<void>;
  notify: (s: string) => void;
  perform: <T>(work: () => Promise<T>, success?: string) => Promise<T | undefined>;
  newSession: (
    projectId?: string,
    expertTeamChoice?: ExpertTeamChoice,
    browserMode?: SessionView['browserMode'],
    draft?: string | SkillTrial,
  ) => Promise<boolean | undefined>;
  switchSessionProject: (session: SessionView, projectId: string, draft: string) => Promise<boolean | undefined>;
  creatingSession: boolean;
  logout: () => void;
}
export interface CatFoodBalance {
  remaining: number | null;
  total?: number;
  estimated?: boolean;
  checkedFor?: string;
}
export const Workspace = createContext<WorkspaceContext | null>(null);
export const useWorkspace = () => {
  const value = useContext(Workspace);
  if (!value) throw new Error('Missing workspace');
  return value;
};
