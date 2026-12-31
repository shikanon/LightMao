import { useEffect } from 'react';
import type {
  WorkspaceRef,
  WorkspaceRequest,
  WorkspaceResponse,
} from '../../../../packages/shared/session-workspace';
import { api } from '../api';
import type { SessionVersion } from './message-files';

export function workspaceRequest(
  sessionId: string,
  request: WorkspaceRequest,
  signal?: AbortSignal,
) {
  return api<WorkspaceResponse>(`/local/sessions/${encodeURIComponent(sessionId)}/workspace`, {
    method: 'POST',
    body: JSON.stringify(request),
    signal,
  });
}

export const fileRef = ({ id, version }: WorkspaceRef): WorkspaceRef => ({ id, version });

// The list endpoint matches prefixes and includes historical names. Never
// infer a file id from its display name, or substitute a different revision.
export async function resolveSessionFile(
  sessionId: string, path: string, version: SessionVersion, signal?: AbortSignal,
) {
  const name = path.normalize('NFC');
  let cursor: string | undefined;
  for (;;) {
    const page = await workspaceRequest(sessionId, {
      action: 'list', scope: 'all', path: name, limit: 100, cursor,
    }, signal);
    const match = page.items?.find(item => item.path === name &&
      item.version === (version === 'current' ? item.currentVersion : version));
    if (match) return fileRef(match);
    if (!page.nextCursor) return;
    if (!Number.isSafeInteger(Number(page.nextCursor)) || Number(page.nextCursor) <= Number(cursor ?? 0))
      throw Error('会话文件列表未更新。');
    cursor = page.nextCursor;
  }
}

// Edits, copies and comparisons always consume a single immutable version. A
// missing page must never become a truncated replacement for the whole file.
export async function workspaceText(sessionId: string, file: WorkspaceRef, signal?: AbortSignal) {
  const chunks: string[] = [];
  let offset = 0;
  for (;;) {
    const page = await workspaceRequest(
      sessionId,
      {
        action: 'read',
        ...fileRef(file),
        offset,
        limit: 32000,
      },
      signal,
    );
    if (
      page.item?.id !== file.id ||
      page.item.version !== file.version ||
      typeof page.text !== 'string' ||
      page.offset !== offset
    )
      throw Error('读取的文件或版本不一致，请重新打开。');
    const end = offset + page.text.length;
    if ((page.nextOffset ?? page.totalChars) !== end || page.nextOffset === undefined)
      throw Error('文件分页不完整，请重新读取。');
    chunks.push(page.text);
    if (page.nextOffset === null) return chunks.join('');
    if (page.nextOffset <= offset) throw Error('文件分页未前进，请重新读取。');
    offset = page.nextOffset;
  }
}

// A commit in a visible client is separate from delivery. This records
// rendering only, never a claim that the person has actually read the text.
export function RenderedVersion({ sessionId, file }: { sessionId: string; file: WorkspaceRef }) {
  const { id, version } = file;
  useEffect(() => {
    const controller = new AbortController();
    const acknowledge = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', acknowledge);
      void workspaceRequest(
        sessionId,
        { action: 'rendered', id, version },
        controller.signal,
      ).catch(() => {}); // The next render can retry. Rendering never changes verification.
    };
    document.addEventListener('visibilitychange', acknowledge);
    acknowledge();
    return () => {
      document.removeEventListener('visibilitychange', acknowledge);
      controller.abort();
    };
  }, [sessionId, id, version]);
  return null;
}
