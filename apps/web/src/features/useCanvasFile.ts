import { useCallback, useEffect, useRef, useState } from 'react';
import { canvasDocument, parseCanvasDocument, type CanvasDocument } from '../../../../packages/shared/canvas-document';
import { api, currentAuthUser } from '../api';
import type { CanvasState } from './media-canvas-state';

type Draft = { expected: string; document: CanvasDocument };
type Status = 'saved' | 'saving' | 'conflict' | 'error';

export function useCanvasFile(initial: CanvasDocument, path: string, sha256: string, editable: boolean, sessionId?: string) {
  const [owner] = useState(currentAuthUser);
  const scope = [owner, initial.projectId, path];
  if (sessionId) scope.push(sessionId);
  const key = `lightmao.canvas-file.v1.${JSON.stringify(scope)}`;
  const [record] = useState(() => {
    let draft: Draft | undefined;
    try {
      const stored = JSON.parse(localStorage.getItem(key) || 'null');
      if (editable && stored && /^[a-f0-9]{64}$/.test(stored.expected)) {
        const document = parseCanvasDocument(stored.document, initial.projectId);
        if (JSON.stringify(document) !== JSON.stringify(initial))
          draft = { expected: stored.expected, document };
      }
    } catch { /* An unreadable recovery draft does not replace the file. */ }
    return { expected: draft?.expected ?? sha256, initial: draft?.document ?? initial, persisted: initial,
      draft, busy: false, conflict: !!draft && draft.expected !== sha256, error: '', closed: false };
  });
  const [board, setBoard] = useState<CanvasState>(() => ({ items: record.initial.items, marks: record.initial.marks }));
  const boardRef = useRef(board);
  const [status, setStatus] = useState<Status>(() => record.conflict ? 'conflict' : record.draft ? 'saving' : 'saved');
  const [error, setError] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const writeDraft = (draft: Draft | undefined, previous?: Draft) => {
    try {
      if (draft) localStorage.setItem(key, JSON.stringify(draft));
      else if (!previous || localStorage.getItem(key) === JSON.stringify(previous)) localStorage.removeItem(key);
    } catch { /* Disk save still works if browser storage is unavailable. */ }
  };
  const flush = useCallback(async (): Promise<void> => {
    const saving = record.draft;
    if (!editable || !saving || record.busy || record.conflict || currentAuthUser() !== owner) return;
    record.busy = true;
    if (!record.closed) {
      setStatus('saving');
      setError('');
    }
    try {
      const result = await api<{ sha256: string }>(`/local/projects/${initial.projectId}/canvas-document`, {
        method: 'PUT', body: JSON.stringify({ path, ...saving, sessionId }), signal: AbortSignal.timeout(8000),
      });
      record.expected = result.sha256;
      record.persisted = saving.document;
      record.error = '';
      const latest = record.draft;
      record.draft = latest && latest !== saving ? { expected: result.sha256, document: latest.document } : undefined;
      writeDraft(record.draft, latest);
      if (!record.closed) setStatus(record.draft ? 'saving' : 'saved');
    } catch (reason) {
      record.conflict = (reason as { status?: number }).status === 409;
      record.error = reason instanceof Error ? reason.message : '暂时无法保存';
      if (!record.closed) {
        setStatus(record.conflict ? 'conflict' : 'error');
        setError(record.error);
      }
    } finally {
      record.busy = false;
      if (record.draft && !record.conflict && !record.error) void flush();
    }
  }, [editable, initial.projectId, path, owner, record, sessionId]);
  const change = (update: (board: CanvasState) => CanvasState) => {
    const previous = boardRef.current;
    const next = update(previous);
    if (next === previous) return;
    boardRef.current = next;
    setBoard(next);
    if (!editable || (previous.items === next.items && previous.marks === next.marks)) return;
    const document = canvasDocument(initial, next);
    const baseline = record.draft?.document ?? record.persisted;
    if (JSON.stringify(document) === JSON.stringify(baseline)) return;
    record.draft = { expected: record.expected, document };
    writeDraft(record.draft);
    if (!record.conflict) {
      setStatus('saving');
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), 360);
    }
  };
  useEffect(() => {
    record.closed = false;
    if (record.draft && !record.conflict) timer.current = setTimeout(() => void flush(), 360);
    const saveOnExit = () => void flush();
    window.addEventListener('pagehide', saveOnExit);
    return () => {
      record.closed = true;
      clearTimeout(timer.current);
      window.removeEventListener('pagehide', saveOnExit);
      void flush();
    };
  }, [flush, record]);
  return {
    board, change, status, error,
    retry: () => void flush(),
    discard: () => { writeDraft(undefined, record.draft); record.draft = undefined; record.conflict = false; },
  };
}
