import { useEffect, useId, useRef, useState, type RefObject, type KeyboardEvent } from 'react';
import { Lightbulb, Goal } from 'lucide-react';
import {
  SLASH_COMMANDS,
  slashQuery,
  slashSelection,
  matchingCommands,
  type SlashMode,
  type CommandMode,
} from './slash-composer';
import './slash-composer.css';

interface Options {
  scopeKey: string;
  prompt: string;
  setPrompt: (value: string) => void;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  supported: boolean;
  disabled?: boolean;
  notify: (message: string) => void;
}
export function useSlashComposer(options: Options) {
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
  const query = slashQuery(options.prompt),
    commands = query === undefined ? [] : matchingCommands(query);
  const open =
    focused &&
    !composing &&
    !options.disabled &&
    query !== undefined &&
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
  const choose = (next: CommandMode) => {
    if (!latest.current.supported) {
      latest.current.notify('当前本地 Agent 暂不支持 Plan / Goal，请先升级。');
      return;
    }
    const parsed = slashSelection(latest.current.prompt);
    setMode(next);
    latest.current.setPrompt(parsed?.body || '');
    close();
    requestAnimationFrame(focus);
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
    open,
    commands,
    activeIndex,
    id,
    choose,
    // The add menu changes the mode without consuming text as a slash command.
    toggleMode: (next: CommandMode) => {
      setMode(mode === next ? 'act' : next);
      close();
      focus();
    },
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
        exact = /^\/(plan|goal)$/i.exec(value.prompt);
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
        choose(commands[activeIndex].mode);
        return true;
      }
      return false;
    },
    supported: options.supported,
  };
}
export function SlashCommandMenu({ composer }: { composer: ReturnType<typeof useSlashComposer> }) {
  if (!composer.open) return null;
  return (
    <div className="slash-command-menu" role="listbox" id={composer.id} aria-label="选择工作方式">
      {composer.commands.length ? (
        composer.commands.map((command, index) => (
          <button
            type="button"
            role="option"
            key={command.mode}
            id={`${composer.id}-${index}`}
            aria-selected={index === composer.activeIndex}
            aria-disabled={!composer.supported}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => composer.choose(command.mode)}
          >
            {command.mode === 'plan' ? <Lightbulb size={19} /> : <Goal size={19} />}
            <span className="slash-command-copy">
              <strong>{command.mode === 'plan' ? '计划模式' : 'Goal'}</strong>
              <small>
                {composer.supported ? command.description : '当前版本暂不支持，请先升级'}
              </small>
            </span>
            <kbd>{command.command}</kbd>
          </button>
        ))
      ) : (
        <p className="slash-command-empty">没有匹配的命令</p>
      )}
    </div>
  );
}
export function SlashModePill({ composer }: { composer: ReturnType<typeof useSlashComposer> }) {
  if (composer.mode === 'act') return null;
  const command = SLASH_COMMANDS.find((item) => item.mode === composer.mode)!;
  return (
    <span className="slash-mode-pill" title={command.description}>
      <strong>{command.label}</strong>
      <button type="button" aria-label={`移除${command.label}模式`} onClick={composer.remove}>
        ×
      </button>
    </span>
  );
}
