import type { RunEvent } from '../../../packages/shared/types';
import { api, authenticatedFetch, ApiError, responseError } from '../../../packages/ui/api';
export * from '../../../packages/ui/api';

// Only translate standalone browser timeout messages. Preserve server diagnostics.
export function displayError(message: string) {
  return /^(?:TimeoutError:\s*)?The operation was aborted due to timeout\.?$/i.test(message.trim())
    ? '操作超时，请稍后重试。'
    : message;
}

export async function assetMediaUrl(id: string, signal: AbortSignal, localProject?: string) {
  const response = await authenticatedFetch(localProject ? `/local/projects/${localProject}/attachments/${id}/content` : `/api/assets/${id}/content`, {
    signal,
  });
  if (!response.ok) throw new Error('媒体预览读取失败，可下载原文件查看');
  return URL.createObjectURL(await response.blob());
}
export async function downloadAsset(id: string, name: string) {
  const r = await authenticatedFetch(`/api/assets/${id}/download`);
  if (!r.ok) throw new Error('下载失败');
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function skillResourceUrl(id: string, path: string, version?: string) {
  const response = await authenticatedFetch(
    `/local/skills/${encodeURIComponent(id)}/resource?path=${encodeURIComponent(path)}&download=true${version ? `&version=${encodeURIComponent(version)}` : ''}`,
  );
  if (!response.ok) throw await responseError(response);
  return URL.createObjectURL(await response.blob());
}
export async function downloadSkillResource(id: string, path: string, version?: string) {
  const url = await skillResourceUrl(id, path, version);
  const link = document.createElement('a');
  link.href = url;
  link.download = path.split('/').at(-1)!;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function retryDelay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
export async function watchRun(
  id: string,
  onEvent: (event: RunEvent) => void,
  signal: AbortSignal,
  onReconnect?: () => void,
) {
  let cursor = 0,
    attempt = 0;
  while (!signal.aborted) {
    try {
      const response = await authenticatedFetch(`/local/runs/${id}/stream?after=${cursor}`, {
        signal,
      });
      if (!response.ok) throw await responseError(response);
      if (!response.body) throw new Error('Event stream is unavailable');
      const reader = response.body.getReader(),
        decoder = new TextDecoder();
      let buffer = '',
        finished = false;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            const line = block.split('\n').find((value) => value.startsWith('data: '));
            if (!line) continue;
            const event = JSON.parse(line.slice(6)) as RunEvent;
            if (event.seq <= cursor) continue;
            cursor = event.seq;
            onEvent(event);
            if (event.type === 'run.finished') finished = true;
          }
          if (finished) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      if (finished) return;
      const run = await api<{ status: string; error?: string }>(`/local/runs/${id}`, { signal });
      if (run.status !== 'running') {
        onEvent({
          id: `${id}:recovered`,
          runId: id,
          seq: cursor,
          type: 'run.finished',
          at: new Date().toISOString(),
          data: { status: run.status, error: run.error || null },
        });
        return;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        ![408, 429].includes(error.status)
      )
        throw error;
    }
    if (!attempt) onReconnect?.();
    await retryDelay(Math.min(5000, 250 * 2 ** Math.min(attempt++, 5)), signal);
  }
}
