import type { SessionSummary } from '../../../../packages/shared/types';

type Status = Pick<SessionSummary, 'status' | 'activeRunId' | 'goalPending' | 'boardPending'>;
export function sessionRunning(session: Status) {
  return !!(session.activeRunId || session.status === 'running' || session.goalPending || session.boardPending);
}

export interface CompletionState {
  seen: Map<string, string | undefined>;
  unread: Map<string, string>;
}

// A new run can finish between two refreshes. Compare identities, not just statuses
// or timestamps (renaming and pinning also update the session timestamp).
export function updateCompletions(
  previous: CompletionState,
  sessions: readonly (Status & Pick<SessionSummary, 'id' | 'completionId' | 'archivedAt'>)[],
  viewed?: string,
) {
  const seen = new Map<string, string | undefined>();
  const unread = new Map<string, string>();
  const finished = new Set<string>();
  for (const session of sessions) {
    if (session.archivedAt) continue;
    const { id } = session;
    const completion = session.status === 'completed' && !sessionRunning(session)
      ? session.completionId : undefined;
    seen.set(id, completion);
    if (!completion) continue;
    if (previous.seen.has(id) && previous.seen.get(id) !== completion) finished.add(id);
    if (id !== viewed && (finished.has(id) || previous.unread.get(id) === completion))
      unread.set(id, completion);
  }
  return { seen, unread, finished };
}
