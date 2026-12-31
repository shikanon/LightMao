import type { RunActivity, RunEvent, ToolDetail } from '../../../../packages/shared/types';

export type PermissionIssue = NonNullable<ToolDetail['systemPermission']>;

// A failed attempt can be retried, superseded or replayed. Only a final denial
// or a receipt still held by the run's delivery check merits an optional guide.
export function taskPermissionIssue(
  run: RunActivity,
  events: RunEvent[],
  target?: string,
): PermissionIssue | undefined {
  if (run.status !== 'failed' && run.status !== 'interrupted') return;
  if (
    run.status === 'failed' &&
    /^(?:Error: )?(?:EACCES: permission denied|EPERM: operation not permitted), (?:open|mkdir|scandir|rename|unlink|stat|copyfile|rmdir)\b/i.test(
      run.error ?? '',
    )
  ) return 'files';
  if (!run.delivery?.refs.length) return;
  const pending = new Set(run.delivery.refs);
  const windows = target?.startsWith('win32-');
  for (const event of events) {
    if (event.type !== 'tool.finished' || event.runId !== run.id || event.data.isError !== true) continue;
    const detail = event.data.detail as ToolDetail | undefined;
    if (!detail?.isError || !pending.has(detail.id) || detail.runId !== run.id ||
        detail.sessionId !== run.sessionId || detail.projectId !== run.projectId ||
        detail.name !== event.data.name || detail.toolCallId !== event.data.toolCallId) continue;
    const issue = detail.systemPermission;
    if (issue === 'files' || (windows && (issue === 'command' || issue === 'elevation'))) return issue;
  }
}
