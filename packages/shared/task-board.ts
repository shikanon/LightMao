import type { Mode, WorkMode } from './types.ts';

export interface BoardResult {
  runId: string;
  /** Ordered rounds used to assemble this result, including the final answer's run. */
  runIds?: string[];
  messageId?: string;
  text: string;
  mode: Mode;
  files: string[];
}

export interface BoardTaskInput {
  prompt: string;
  workMode?: WorkMode;
  skillIds?: string[];
  modelId?: string;
  assetIds?: string[];
  referenceIds?: string[];
}

export interface BoardTask extends BoardTaskInput {
  /** Only assigned by the authenticated local coordinator, never accepted in a board POST. */
  personalWork?: { id: string; revision: number; readOnly: boolean };
  id: string;
  laneId: string;
  projectId: string;
  sessionId: string;
  workMode: WorkMode;
  skillIds: string[];
  assetIds: string[];
  referenceIds: string[];
  status: 'pending' | 'running' | 'completed' | 'blocked';
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  runId?: string;
  /** Small completion receipt for cards. The full answer stays in its original session. */
  result?: { runId: string; fileCount: number; firstFile?: string };
  error?: string;
  attempts: number;
}

export interface BoardLane {
  personalWorkId?: string;
  id: string;
  projectId: string;
  sessionId: string;
  name: string;
  paused: boolean;
  worktree?: { branch: string; path: string };
  tasks: BoardTask[];
  waitingReason?: string;
  /** Derived from the current binding. Never persisted with the queue. */
  unavailable?: boolean;
}

export interface TaskBoardData {
  projectId: string;
  lanes: BoardLane[];
  stats: {
    todayCompleted: number;
    completed: number;
    pending: number;
    running: number;
    blocked: number;
    averageDurationMs: number;
    daily: { date: string; count: number }[];
  };
}
