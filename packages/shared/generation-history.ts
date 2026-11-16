import type { GenerationJob } from './types.ts';

export interface GenerationHistoryPage {
  protocol: 'generation-history-v1';
  items: GenerationJob[];
  nextCursor: string | null;
  complete: boolean;
  /** New submissions after this snapshot belong to a new listing. Existing row
   * statuses are read when each page is observed; this is not a frozen status snapshot. */
  snapshotRowid: number;
  observedAt: string;
}
