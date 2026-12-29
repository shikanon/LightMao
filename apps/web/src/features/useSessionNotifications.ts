import { useEffect, useRef, useState } from 'react';
import type { LocalBootstrap } from '../../../../packages/shared/types';
import { updateCompletions, type CompletionState } from './session-notifications';

function restore(key: string): CompletionState {
  try {
    return { seen: new Map(), unread: new Map(JSON.parse(localStorage.getItem(key) || '[]')) };
  } catch {
    return { seen: new Map(), unread: new Map() };
  }
}

export function useSessionNotifications(owner?: string, local?: LocalBootstrap, openId?: string) {
  const key = owner && local && `lightmao.completions.${local.runtime.deviceId ?? ''}.${owner}`;
  const state = useRef<{ key: string; value: CompletionState } | undefined>(undefined);
  const [unread, setUnread] = useState(new Set<string>());
  const [flash, setFlash] = useState<string>();
  const [focused, setFocused] = useState(() =>
    !window.lightmaoDesktop?.onWindowActive && !document.hidden && document.hasFocus());
  const viewed = focused ? openId : undefined;
  useEffect(() => {
    if (window.lightmaoDesktop?.onWindowActive)
      return window.lightmaoDesktop.onWindowActive(setFocused);
    const check = () => setFocused(!document.hidden && document.hasFocus());
    window.addEventListener('focus', check);
    window.addEventListener('blur', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('focus', check);
      window.removeEventListener('blur', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);
  useEffect(() => {
    if (!key || !local) {
      state.current = undefined;
      setUnread(new Set());
      setFlash(undefined);
      return;
    }
    const previous = state.current?.key === key ? state.current.value : restore(key);
    const projects = new Set(local.projects.filter(p => p.status !== 'archived').map(p => p.id));
    const delegated = new Set(local.assistant?.sessions ?? []);
    const next = updateCompletions(previous, local.sessions.filter(s => projects.has(s.projectId) && !delegated.has(s.id)), viewed);
    for (const id of delegated) next.unread.delete(id);
    state.current = { key, value: next };
    setUnread(new Set(next.unread.keys()));
    try {
      if (next.unread.size) localStorage.setItem(key, JSON.stringify([...next.unread]));
      else localStorage.removeItem(key);
    } catch { /* Keep in-memory notifications if storage is unavailable. */ }
    if (next.finished.size) {
      const sound = new Audio('/assets/session-complete.wav');
      void sound.play().catch(() => {});
      if (viewed && next.finished.has(viewed)) setFlash(viewed);
    }
  }, [key, local, viewed]);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(undefined), 2000);
    return () => clearTimeout(timer);
  }, [flash]);
  useEffect(() => {
    window.lightmaoDesktop?.setCompletionCount?.(unread.size);
  }, [unread.size]);
  return flash && flash === viewed ? new Set([...unread, flash]) : unread;
}
