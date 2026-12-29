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
] as const;
export interface TaskConstraint {
  messageId: string;
  quote: string;
  action: (typeof taskActions)[number];
  value: 'require' | 'forbid';
  command?: string;
}
/** Original text is stored once on the session. Never copy generated plans into this list. */
export interface TaskRequirements {
  revision: number;
  messageIds: string[];
  sourceRunId?: string;
  constraints: TaskConstraint[];
}
