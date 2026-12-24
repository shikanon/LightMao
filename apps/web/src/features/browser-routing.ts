import { isWebDocument } from '../../../../packages/shared/artifacts';
import type { ChatMessage, RunActivity } from '../../../../packages/shared/types';
import { browserIntent } from '../../../../packages/shared/browser-intent';

export type BrowserMode = 'panel' | 'system';
export function previewMode(preference: BrowserMode, prompt: string): BrowserMode {
  if (preference === 'panel') return preference;
  const intent = browserIntent(prompt);
  return intent.required && intent.embedded ? 'panel' : preference;
}
export function userTask(messages: ChatMessage[]) {
  return messages.findLast(
    (m) => m.role === 'user' && !m.origin && (!m.steering || m.steering.applied),
  );
}
export function webTarget(value: string) {
  if (!/^https?:\/\//i.test(value) || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && url.href.length <= 2048) return url.href;
  } catch {
    /* The UI reports invalid addresses without opening them. */
  }
}

// Only a successful run with a file receipt can deliver a page. Never
// auto-open URLs or infer delivery from the contents of a Markdown reply.
export function deliveredPage(activity?: Pick<RunActivity, 'status' | 'results'>) {
  if (activity?.status !== 'completed') return;
  const files = activity.results?.files.filter((file) => isWebDocument(file.path));
  return (
    files?.find((f) => f.path === 'index.html') ??
    files?.find((f) => /(^|\/)index\.html$/i.test(f.path)) ??
    files?.[0]
  )?.path;
}

export function projectPreviewRequest(
  entry: string,
  session: string,
  checkout: boolean,
  resultRunId?: string | null,
) {
  return checkout
    ? { entry, sessionId: session }
    : resultRunId === null
      ? { entry }
      : { entry, resultSessionId: session, resultRunId };
}
