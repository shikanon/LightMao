import type { SubAgentTask } from './collaboration.ts';

export type SubagentChangeView = 'manifest' | 'diff' | 'before' | 'after';
/** Scope is supplied by the authenticated host/tool closure, not by model arguments. */
export interface SubagentChangesInput {
  ownerId: string;
  projectId: string;
  sessionId: string;
  taskId: string;
  path?: string;
  view?: SubagentChangeView;
  offset?: number;
  limit?: number;
  /** Opaque hash of this exact task/source/view. Old pages never silently rebase. */
  ref?: string;
}
export interface SubagentChangeFile {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  beforeSha256: string | null;
  afterSha256: string | null;
  beforeBytes: number | null;
  afterBytes: number | null;
  /** Physical line count of the pre-image for deleted files; null otherwise/unavailable. */
  beforeLines?: number | null;
  mainSha256: string | null;
  mainRelation: 'matches_before' | 'matches_after' | 'conflict';
}
export type SubagentChangeBeforeSource =
  | 'host-orchestration-baseline'
  | 'host-owned-immutable-source'
  | 'current-main-matches-sealed-before'
  | 'absent'
  | 'unavailable';
export interface SubagentChangeInspection {
  origin: 'subagent-changes';
  taskId: string;
  path: string;
  view: Exclude<SubagentChangeView, 'manifest'>;
  sourceSha256: string;
  beforeSha256: string | null;
  afterSha256: string | null;
  fileSha256: string;
  offset: number;
  end: number;
  totalChars: number;
  archiveRef: string;
  referenceOnly: true;
}
export interface SubagentChangesPage {
  version: 'subagent-change-review-v1';
  taskId: string;
  projectId: string;
  sessionId: string;
  taskStatus: SubAgentTask['status'];
  status: 'sealed' | 'not_final';
  baseSourceSha256: string;
  privateSourceSha256: string;
  mainSourceSha256: string;
  view: SubagentChangeView;
  ref: string;
  sha256: string;
  text: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
  totalFiles: number;
  file?: SubagentChangeFile;
  beforeSource?: SubagentChangeBeforeSource;
  beforeUnavailable?: boolean;
  contentStatus: 'text' | 'binary' | 'invalid_utf8' | 'too_large' | 'before_unavailable';
  format: 'manifest' | 'unified-diff' | 'source' | 'metadata';
  inspection?: SubagentChangeInspection;
  referenceOnly: true;
  grantsAcceptance: false;
  grantsPermissions: false;
  applied: false;
}
