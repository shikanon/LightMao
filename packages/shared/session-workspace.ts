export type WorkspaceAction =
  | 'stage'
  | 'collect'
  | 'rendered'
  | 'autoSave'
  | 'list'
  | 'read'
  | 'create'
  | 'edit'
  | 'append'
  | 'replace'
  | 'rename'
  | 'pin'
  | 'archive'
  | 'restore'
  | 'export'
  | 'review'
  | 'import'
  | 'submit'
  | 'rebuild'
  | 'organize'
  | 'cite'
  | 'candidate'
  | 'merge';
export type WorkspaceRef = { id: string; version: number; fixed?: boolean };
export type WorkspaceRequest = {
  action: WorkspaceAction;
  /** New stage names are expanded by the host, collect accepts absolute paths only. */
  outputNames?: string[];
  outputs?: string[];
  id?: string;
  version?: number;
  path?: string;
  text?: string;
  oldText?: string;
  fromVersion?: number;
  sourceSessionId?: string;
  query?: string;
  scope?: 'active' | 'all' | 'history' | 'delivered';
  cursor?: string;
  offset?: number;
  limit?: number;
  value?: boolean;
  sources?: WorkspaceRef[];
  deliverables?: WorkspaceRef[];
  refs?: string[];
  summary?: string;
  operationId?: string;
};
export type WorkspaceReview = {
  at: string;
  runId: string;
  version: number;
  sha256: string;
  outcome: 'retry' | 'held' | 'accepted';
  reasons: string[];
  refs: string[];
  evidenceCount: number;
  evidenceRefs?: string[];
  requirements?: number;
  requirementsHash: string;
  instructions: string[];
  assets: string[];
  references: string[];
  inputs: WorkspaceRef[];
  submission?: { primary: WorkspaceRef; deliverables: (WorkspaceRef & { sha256: string })[] };
};
export type WorkspaceItem = WorkspaceRef & {
  path: string;
  kind: 'file' | 'report' | 'note' | 'progress' | 'partial' | 'candidate' | 'answer';
  bytes: number;
  sha256: string;
  runId?: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
  compressed: boolean;
  stale: boolean;
  damaged?: boolean;
  currentVersion: number;
  summary?: string;
  match?: string;
  matchOffset?: number;
  sources: WorkspaceRef[];
  refs: string[];
  review?: WorkspaceReview;
  deliveredAt?: string;
  renderedAt?: string;
  exportedTo?: string;
};
export type WorkspaceResponse = {
  autoSave?: boolean;
  item?: WorkspaceItem;
  items?: WorkspaceItem[];
  reviews?: WorkspaceReview[];
  text?: string;
  totalChars?: number;
  offset?: number;
  nextOffset?: number | null;
  nextCursor?: string | null;
  coverage?: { complete: boolean; scope: string; damaged?: number };
  storage?: { files: number; versions: number; bytes: number; storedBytes: number };
  exportedTo?: string;
  message?: string;
};
