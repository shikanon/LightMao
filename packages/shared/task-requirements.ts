/** Canonical limit for a single user message, including Goal creation and amendments. */
export const MAX_REQUEST_CHARS = 16_000;
export const taskActions = [
  'preview',
  'sendImages',
  'cloudReview',
  'push',
  'deploy',
  'test',
  'retry',
  'continuous',
  'playtest',
  'gameAssets',
  'gameMotion',
  'matchReference',
  'collaborate',
  'deliver',
  'staged',
  'batch',
  'consult',
] as const;
export interface TaskConstraint {
  messageId: string;
  quote: string;
  action: (typeof taskActions)[number];
  value: 'require' | 'forbid';
  command?: string;
  /** Host-only project key for source edits and version-bound repairs. */
  projectRef?: string;
  /** A single named delivery. Rows count data records, excluding the header. */
  path?: string;
  format?: 'json' | 'csv' | 'tsv' | 'raw';
  rows?: number;
  columns?: number;
  consistent?: boolean;
  derive?: {
    field: string;
    listField?: string;
    counts?: number[];
    codePath?: string;
    constantOnly?: boolean;
  };
}
/** Original text is stored once on the session. Never copy generated plans into this list. */
export interface TaskRequirements {
  revision: number;
  messageIds: string[];
  sourceRunId?: string;
  /** Immutable excerpts provided only by the host for cross-session delegation. */
  delegated?: { id: string; text: string }[];
  constraints: TaskConstraint[];
}
