/** In-process input only. Never serialize these structures into a prompt or a trace. */
export interface ObservationInput {
  scope?: { ownerId: string; projectId: string; sessionId: string; runId: string };
  privateViewDigest?: string;
  name: string;
  args: Record<string, unknown>;
  result: { content: readonly { type: string; text?: string }[]; details?: unknown };
}
export interface Observation {
  kind: 'web' | 'browser' | 'image' | 'file' | 'archive' | 'research' | 'data';
  key: string;
  version: string;
  label?: string;
  /** Half-open, original UTF-16 character positions and total length. */
  range?: [number, number, number];
  maxAgeMs?: number;
}
