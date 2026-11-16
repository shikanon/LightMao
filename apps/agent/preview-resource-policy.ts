const previewTools = new Set(['start_game_preview', 'run_browser_playtest', 'close_game_preview']);
const waitingCodes = new Set([
  'PREVIEW_CAPACITY',
  'PREVIEW_IN_USE',
  'PREVIEW_PREPARING_LIMIT',
  'PLAYTEST_BUSY',
  'PLAYTEST_PREPARING_LIMIT',
]);

/** Trusted preview-tool outcomes only. Resource control is not a game run,
 * verified progress or permission to replay an unknown effect. */
export function previewNonExecution(name: string, value: unknown) {
  if (!previewTools.has(name) || !value || typeof value !== 'object' || Array.isArray(value))
    return false;
  const result = value as Record<string, unknown>;
  return (
    (result.outcome === 'not_started' &&
      result.notStarted === true &&
      result.id === undefined &&
      typeof result.code === 'string' &&
      waitingCodes.has(result.code)) ||
    (name === 'close_game_preview' &&
      result.closed === true &&
      result.closedNow === true &&
      result.evidencePreserved === true)
  );
}
