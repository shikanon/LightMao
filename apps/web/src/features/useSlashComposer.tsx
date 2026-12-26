import { useEffect, useId, useRef, useState, type RefObject, type KeyboardEvent } from 'react';
import { useWorkspace } from '../context';
import {
  addMenuCommands,
  type AddCategory,
  recentCommandsKey,
  rememberCommand,
  SLASH_COMMANDS,
  composerToken,
  slashSelection,
  matchingCommands,
  type SlashMode,
  type CommandMode,
  type ComposerCommand,
  type ComposerSources,
} from './slash-composer';
import './slash-composer.css';

// Keep unsent skill and asset selections with the original conversation when
// opening a new workbench from the add menu. Do not persist them across logins.
export function useComposerSelection(key: string) {
  const [sessions, setSessions] = useState(() => new Map<string, string[]>());
  useEffect(() => {
    const clear = () => setSessions(new Map());
    window.addEventListener('lightmao:auth-cleared', clear);
    return () => window.removeEventListener('lightmao:auth-cleared', clear);
  }, []);
  const update = (change: string[] | ((current: string[]) => string[])) => {
    setSessions((previous) => {
      const next = new Map(previous);
      const ids = typeof change === 'function' ? change(previous.get(key) ?? []) : change;
      next.delete(key);
      if (ids.length) next.set(key, ids);
      if (next.size > 48) next.delete(next.keys().next().value!);
      return next;
    });
  };
  return [sessions.get(key) ?? [], update] as const;
}

interface Options extends ComposerSources {
  scopeKey: string;
  prompt: string;
  setPrompt: (value: string) => void;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  supported: boolean;
  disabled?: boolean;
  notify: (message: string) => void;
}
export function useSlashComposer(options: Options) {
  const w = useWorkspace();
  const recentKey = recentCommandsKey(w.local.runtime.deviceId, w.cloud.user.id, w.session?.projectId);
  const latest = useRef(options);
  latest.current = options;
  const selections = useRef(new Map<string, { mode: SlashMode; revision: number }>()),
    revision = useRef(0);
  const [, rerender] = useState(0),
    [focused, setFocused] = useState(false),
    [composing, setComposing] = useState(false),
    composingRef = useRef(false),
    [dismissed, setDismissed] = useState(''),
    [active, setActive] = useState(0),
    id = useId();
  const mode: SlashMode = selections.current.get(options.scopeKey)?.mode || 'act';
  const token = composerToken(options.prompt);
  const commands = token ? matchingCommands(token.query, options) : [];
  const open =
    focused &&
    !composing &&
    !options.disabled &&
    token !== undefined &&
    dismissed !== options.scopeKey + ':' + options.prompt;
  const activeIndex = Math.min(active, Math.max(0, commands.length - 1));
  const close = () => {
    const value = latest.current;
    setDismissed(value.scopeKey + ':' + value.prompt);
  };
  const setMode = (next: SlashMode) => {
    const key = latest.current.scopeKey;
    // Removing a pill is an explicit act choice for this draft. It must survive
    // edits/session switches until a successful send clears the snapshot.
    selections.current.set(key, { mode: next, revision: ++revision.current });
    while (selections.current.size > 48)
      selections.current.delete(selections.current.keys().next().value!);
    rerender((value) => value + 1);
  };
  const focus = () => latest.current.composerRef.current?.focus({ preventScroll: true });
  const choose = (item: ComposerCommand, fromSlash = true) => {
    const value = latest.current;
    const next = item.mode;
    if (next === 'goal' || next === 'plan') {
      if (!value.supported) {
        value.notify('当前本地 Agent 暂不支持 Plan / Goal，请先升级。');
        return;
      }
      setMode(!fromSlash && mode === next ? 'act' : next);
    } else if (next === 'skill' || next === 'asset') {
      const ids = next === 'skill' ? value.skillIds : value.assetIds;
      const select = next === 'skill' ? value.onSkills : value.onAssets;
      const selected = ids.includes(item.id);
      const available = next === 'skill' ? value.skills : value.assets;
      if (!available.some((entry) => entry.id === item.id)) return;
      select(selected ? ids.filter((id) => id !== item.id) : [...ids, item.id]);
      if (!selected) rememberCommand(recentKey, item);
      if (!fromSlash) return;
    }
    if (fromSlash && token) value.setPrompt(value.prompt.slice(0, token.start));
    close();
    if (next === 'upload') value.openFiles();
    else focus();
  };
  const change = (text: string) => {
    setActive(0);
    setDismissed('');
    const parsed = !composingRef.current && slashSelection(text);
    if (parsed && latest.current.supported) {
      setMode(parsed.mode);
      latest.current.setPrompt(parsed.body);
    } else latest.current.setPrompt(text);
  };
  useEffect(() => {
    const clear = () => {
      selections.current.clear();
      rerender((value) => value + 1);
    };
    window.addEventListener('lightmao:auth-cleared', clear);
    return () => window.removeEventListener('lightmao:auth-cleared', clear);
  }, []);
  return {
    mode,
    composing,
    open,
    commands,
    prefix: token?.prefix ?? '/',
    activeIndex,
    setActive,
    id,
    choose,
    focus,
    recentKey,
    addItems: (query?: string, category?: AddCategory, recent?: string[]) =>
      addMenuCommands(options, query, category, recent),
    hasSkills: options.skills.length > 0,
    hasAssets: options.assets.length > 0,
    close,
    remove: () => {
      setMode('act');
      focus();
    },
    prepareSend: () => {
      const key = latest.current.scopeKey,
        snapshot = selections.current.get(key);
      return () => {
        if (selections.current.get(key) === snapshot) {
          selections.current.delete(key);
          rerender((value) => value + 1);
        }
      };
    },
    resolve: (): { mode: SlashMode; explicitMode?: SlashMode; text: string } => {
      const value = latest.current,
        parsed = slashSelection(value.prompt),
        exact = /^[/@](plan|goal)$/i.exec(value.prompt);
      const explicitMode =
        parsed?.mode ||
        (exact?.[1].toLowerCase() as CommandMode | undefined) ||
        selections.current.get(value.scopeKey)?.mode;
      return {
        mode: explicitMode || 'act',
        explicitMode,
        text: parsed?.body ?? (exact ? '' : value.prompt),
      };
    },
    textareaProps: {
      onChange: (event: { target: { value: string } }) => change(event.target.value),
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
      onCompositionStart: () => {
        composingRef.current = true;
        setComposing(true);
      },
      onCompositionEnd: (event: { currentTarget: { value: string } }) => {
        composingRef.current = false;
        setComposing(false);
        change(event.currentTarget.value);
      },
      'aria-autocomplete': 'list' as const,
      'aria-haspopup': 'listbox' as const,
      'aria-expanded': open,
      'aria-controls': open ? id : undefined,
      'aria-activedescendant': open && commands.length ? `${id}-${activeIndex}` : undefined,
    },
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        event.defaultPrevented ||
        event.nativeEvent.isComposing ||
        event.nativeEvent.keyCode === 229 ||
        composingRef.current
      )
        return true;
      // Handle Alt+Enter before menu selection or submission. Native insertion preserves undo.
      if (event.key === 'Enter' && event.altKey) {
        event.preventDefault();
        const field = event.currentTarget;
        const { selectionStart: start, selectionEnd: end } = field;
        if (start === end && field.maxLength >= 0 && field.value.length >= field.maxLength)
          return true;
        if (!document.execCommand('insertText', false, '\n')) {
          field.setRangeText('\n', start, end, 'end');
          change(field.value);
        }
        return true;
      }
      if (!open) return false;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return true;
      }
      if (commands.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
        event.preventDefault();
        setActive(
          (index) =>
            (index + (event.key === 'ArrowUp' ? -1 : 1) + commands.length) % commands.length,
        );
        return true;
      }
      if (commands.length && !event.shiftKey && ['Enter', 'Tab'].includes(event.key)) {
        event.preventDefault();
        choose(commands[activeIndex]);
        return true;
      }
      return false;
    },
    supported: options.supported,
  };
}
export function SlashModePill({ composer }: { composer: ReturnType<typeof useSlashComposer> }) {
  if (composer.mode === 'act') return null;
  const command = SLASH_COMMANDS.find((item) => item.mode === composer.mode)!;
  return (
    <span className="slash-mode-pill" data-tooltip={command.description}>
      <strong>{command.label}</strong>
      <button type="button" aria-label={`移除${command.label}模式`} onClick={composer.remove}>
        ×
      </button>
    </span>
  );
}
