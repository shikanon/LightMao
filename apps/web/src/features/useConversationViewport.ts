import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { currentAuthUser } from '../api';
import { createUiStateMirror, type UiStateMirror } from './desktop-ui-persistence';
import {
  conversationStateKey,
  projectChanged,
  readConversationPosition,
  writeConversationPosition,
  type ConversationScope,
} from './desktop-session-state';
export function useConversationViewport({
  scope,
  composerRef,
  persistent = false,
  notify,
}: {
  scope: ConversationScope;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  persistent?: boolean;
  notify?: (message: string) => void;
}) {
  const key = conversationStateKey(scope),
    scrollRef = useRef<HTMLDivElement>(null),
    followingRef = useRef(true),
    restoring = useRef(false),
    focused = useRef(false);
  const selection = useRef({ start: 0, end: 0 }),
    mirror = useRef<UiStateMirror | undefined>(undefined),
    focusPending = useRef(false),
    activeScope = useRef(scope),
    activeKey = useRef(key),
    touched = useRef(false),
    loadingPosition = useRef(false);
  activeKey.current = key;
  activeScope.current = scope;
  const [following, setFollowing] = useState(true);
  const schedule = useRef(0),
    saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const restoreFocus = useCallback(() => {
    const composer = composerRef.current;
    if (
      !focusPending.current ||
      !composer ||
      composer.disabled ||
      document.querySelector('[role="dialog"][aria-modal="true"]')
    )
      return;
    const { start, end } = selection.current;
    composer.focus({ preventScroll: true });
    composer.setSelectionRange(start, end);
    focusPending.current = document.activeElement !== composer;
  }, [composerRef]);
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    // Streaming follows immediately. A CSS smooth scroll leaves an animation
    // running after the reader scrolls up and can move their reading position.
    const previousScrollBehavior = node.style.scrollBehavior;
    node.style.scrollBehavior = 'auto';
    let revoked = false;
    let previous = readConversationPosition(sessionStorage, key);
    const composer = composerRef.current;
    restoring.current = true;
    followingRef.current = previous?.following ?? true;
    focused.current = previous?.focused ?? false;
    setFollowing(followingRef.current);
    selection.current = { start: previous?.selectionStart || 0, end: previous?.selectionEnd || 0 };
    const save = () => {
      // Focus/select can arrive before a scroll debounce fires. That older
      // snapshot must not overwrite the newer caret state in the mirror.
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
      if (revoked || currentAuthUser() !== scope.ownerId) return;
      if (loadingPosition.current && !touched.current) return;
      // React can remove this keyed message node before layout cleanup. Its
      // scrollTop then becomes zero; keep the last observed reading position.
      const state = node.isConnected
        ? {
            top: node.scrollTop,
            following: followingRef.current,
            focused: focused.current,
            selectionStart: selection.current.start,
            selectionEnd: selection.current.end,
          }
        : readConversationPosition(sessionStorage, key);
      if (!state) return;
      writeConversationPosition(sessionStorage, key, state);
      mirror.current?.write({ ...state });
    };
    focusPending.current = previous?.focused === true;
    touched.current = false;
    loadingPosition.current = persistent;
    let restoredFrame = 0;
    if (persistent) {
      const current = createUiStateMirror(scope, 'viewport', {
        restored: (value) => {
          if (revoked || activeKey.current !== key) return;
          loadingPosition.current = false;
          if (touched.current || !value) return;
          const stored = readConversationPosition(
            {
              getItem: () => JSON.stringify(value),
              setItem() {},
              removeItem() {},
              key: () => null,
              length: 0,
            },
            key,
          );
          if (!stored) return;
          previous = stored;
          restoring.current = true;
          followingRef.current = stored.following;
          focused.current = stored.focused;
          focusPending.current = stored.focused;
          selection.current = { start: stored.selectionStart || 0, end: stored.selectionEnd || 0 };
          setFollowing(stored.following);
          node.scrollTop = stored.following ? node.scrollHeight : stored.top;
          restoredFrame = requestAnimationFrame(() => {
            restoreFocus();
            restoring.current = false;
          });
        },
        error: (message) => {
          if (!revoked && activeKey.current === key) {
            loadingPosition.current = false;
            notify?.(message);
          }
        },
      });
      mirror.current = current;
    }
    const position = () => {
      if (followingRef.current) node.scrollTop = node.scrollHeight;
      else node.scrollTop = previous?.top || 0;
    };
    position();
    const ready = requestAnimationFrame(() => {
      position();
      if (!restoredFrame) {
        restoreFocus();
        restoring.current = false;
      }
    });
    const update = () => {
      if (!followingRef.current || restoring.current) return;
      cancelAnimationFrame(schedule.current);
      schedule.current = requestAnimationFrame(() => {
        if (!followingRef.current) return;
        // Expanding a long trace can otherwise scroll the selected row and
        // the start of its output completely out of view. Let onScroll switch
        // to reading mode just as it does for a manual scroll up.
        const selected = document.activeElement;
        if (
          selected?.matches(
            '.execution-trace button[aria-expanded="true"]:not([data-live]), .trace-notes[open] > summary',
          ) &&
          node.contains(selected)
        ) {
          const offset = selected.getBoundingClientRect().top - node.getBoundingClientRect().top;
          if (offset >= 0) {
            node.scrollTop += Math.max(0, offset - 12);
            return;
          }
        }
        node.scrollTop = node.scrollHeight;
      });
    };
    const resize = new ResizeObserver(update),
      observe = () => {
        resize.disconnect();
        for (const child of Array.from(node.children).slice(-200)) resize.observe(child);
        update();
      };
    const mutation = new MutationObserver(observe);
    mutation.observe(node, { childList: true, subtree: true, characterData: true });
    observe();
    const remember = () => {
      if (!composer || restoring.current) return;
      touched.current = true;
      focused.current = true;
      selection.current = { start: composer.selectionStart, end: composer.selectionEnd };
      save();
    };
    composer?.addEventListener('focus', remember);
    composer?.addEventListener('select', remember);
    composer?.addEventListener('keyup', remember);
    composer?.addEventListener('input', remember);
    const unfocus = () => {
      focused.current = false;
      focusPending.current = false;
      touched.current = true;
    };
    const clear = () => {
      revoked = true;
      mirror.current?.dispose();
    };
    // A layout-driven scroll can precede the IPC read. Only an actual interaction
    // should supersede the saved reading position while that read is pending.
    const interact = () => {
      if (loadingPosition.current) touched.current = true;
    };
    node.addEventListener('wheel', interact, { passive: true });
    node.addEventListener('keydown', interact);
    node.addEventListener('pointerdown', unfocus);
    window.addEventListener('lightmao:auth-cleared', clear);
    window.addEventListener('pagehide', save);
    return () => {
      clearTimeout(saveTimer.current);
      cancelAnimationFrame(ready);
      cancelAnimationFrame(restoredFrame);
      cancelAnimationFrame(schedule.current);
      resize.disconnect();
      mutation.disconnect();
      composer?.removeEventListener('focus', remember);
      composer?.removeEventListener('select', remember);
      composer?.removeEventListener('keyup', remember);
      composer?.removeEventListener('input', remember);
      window.removeEventListener('pagehide', save);
      window.removeEventListener('lightmao:auth-cleared', clear);
      node.removeEventListener('wheel', interact);
      node.removeEventListener('keydown', interact);
      node.removeEventListener('pointerdown', unfocus);
      save();
      revoked = true;
      mirror.current?.dispose(projectChanged(scope, activeScope.current));
      mirror.current = undefined;
      node.style.scrollBehavior = previousScrollBehavior;
    };
  }, [key, composerRef, persistent, restoreFocus]);
  useLayoutEffect(restoreFocus);
  const onScroll = useCallback(() => {
    const node = scrollRef.current;
    if (!node || restoring.current || (loadingPosition.current && !touched.current)) return;
    touched.current = true;
    const next = node.scrollHeight - node.clientHeight - node.scrollTop < 80;
    if (followingRef.current !== next) {
      followingRef.current = next;
      setFollowing(next);
    }
    if (!next) {
      focused.current = false;
      focusPending.current = false;
    }
    clearTimeout(saveTimer.current);
    const state = {
      top: node.scrollTop,
      following: next,
      focused: focused.current,
      selectionStart: selection.current.start,
      selectionEnd: selection.current.end,
    };
    if (currentAuthUser() === scope.ownerId) writeConversationPosition(sessionStorage, key, state);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = undefined;
      if (currentAuthUser() === scope.ownerId && activeKey.current === key) {
        const latest = readConversationPosition(sessionStorage, key);
        if (latest) mirror.current?.write({ ...latest });
      }
    }, 120);
  }, [key]);
  const scrollToLatest = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    touched.current = true;
    followingRef.current = true;
    setFollowing(true);
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
  }, []);
  return { scrollRef, onScroll, following, followBottom: following, scrollToLatest };
}
