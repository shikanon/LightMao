import type { WorkMode } from './types.ts';

export interface BoardTaskInput {
  prompt: string;
  workMode?: WorkMode;
  skillIds?: string[];
  modelId?: string;
  assetIds?: string[];
  referenceIds?: string[];
}

export interface BoardTask extends BoardTaskInput {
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
  error?: string;
  attempts: number;
}

export interface BoardLane {
  id: string;
  projectId: string;
  sessionId: string;
  name: string;
  paused: boolean;
  worktree?: { branch: string; path: string };
  tasks: BoardTask[];
  waitingReason?: string;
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
