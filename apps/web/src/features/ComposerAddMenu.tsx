import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type MouseEvent,
  type KeyboardEvent,
} from 'react';
import { CatalogIcon, catalogSummary } from './CatalogIcon';
import { Check, ChevronRight, FileText, Lightbulb, Paperclip, Plus, Target } from 'lucide-react';
import { desktopShortcutLabels } from './useDesktopShortcuts';
import type { useSlashComposer } from './useSlashComposer';
import './composer-add-menu.css';

const icons = {
  upload: Paperclip,
  goal: Target,
  plan: Lightbulb,
  asset: FileText,
};

export function ComposerAddMenu({ slash }: { slash: ReturnType<typeof useSlashComposer> }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
    };
  }, [open]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, summary'),
    );
    const current = rows.indexOf(document.activeElement as HTMLElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? rows.length - 1
          : (current + step + rows.length) % rows.length;
    rows[next]?.focus();
  }

  return (
    <>
      <span className="composer-add-trigger">
        <button
          type="button"
          ref={trigger}
          className="icon-button composer-add"
          aria-describedby={!open && !slash.open ? id + '-hint' : undefined}
          aria-label="添加技能或资料"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => {
            slash.close();
            setOpen(!open);
          }}
        >
          <Plus size={19} />
        </button>
        {!open && !slash.open && (
          <span id={id + '-hint'} role="tooltip" className="composer-add-hint">
            添加文件等内容<kbd>@</kbd>
          </span>
        )}
      </span>
      {open && (
        <div
          ref={panel}
          id={id}
          className="composer-add-menu"
          role="dialog"
          aria-label="添加"
          onKeyDown={navigate}
        >
          <CommandRows slash={slash} fromSlash={false} close={() => setOpen(false)} />
        </div>
      )}
    </>
  );
}

function CommandRows({
  slash,
  fromSlash,
  close,
}: {
  slash: ReturnType<typeof useSlashComposer>;
  fromSlash: boolean;
  close?: () => void;
}) {
  const items = fromSlash ? slash.commands : slash.addItems();
  if (!items.length) return <p className="slash-command-empty">没有匹配的命令</p>;
  const unavailable: ReactElement[] = [];
  const groups = new Map<string, ReactElement[]>();
  items.forEach((item, index) => {
    const { mode, id, group, name, description } = item;
    const command = item.command && slash.prefix + item.command.slice(1);
    const isMode = mode === 'plan' || mode === 'goal';
    if (!fromSlash && isMode && !slash.supported) return;
    const disabled = !!item.disabledReason || (isMode && !slash.supported);
    const checked = isMode ? slash.mode === mode : item.checked;
    const Icon = mode === 'skill' ? undefined : icons[mode];
    const catalogId = item.slug || id;
    const caption = mode === 'skill' ? catalogSummary(catalogId, description) : description;
    const folded = !fromSlash && mode === 'skill' && !!item.disabledReason;
    const rows = folded ? unavailable : (groups.get(group) ?? []);
    rows.push(
      <button
        type="button"
        key={mode + ':' + id}
        title={[name, item.disabledReason, description].filter(Boolean).join('\n')}
        disabled={!!item.disabledReason}
        {...(fromSlash
          ? {
              role: 'option',
              tabIndex: -1,
              id: slash.id + '-' + index,
              'aria-selected': index === slash.activeIndex,
              'aria-disabled': disabled,
              'aria-label': isMode
                ? name + ' ' + (mode === 'goal' ? 'Goal' : 'Plan') + ' ' + command
                : undefined,
              onMouseMove: () => slash.setActive(index),
              onMouseDown: (event: MouseEvent) => event.preventDefault(),
            }
          : mode === 'upload'
            ? {
                autoFocus: true,
                'aria-label': '添加本机图片、文件、录屏或音频',
              }
            : isMode
              ? { 'aria-pressed': checked }
              : { role: 'checkbox', 'aria-checked': checked })}
        onClick={() => {
          if (mode === 'upload') close?.();
          slash.choose(item, fromSlash);
        }}
      >
        {Icon ? <Icon aria-hidden="true" /> : <CatalogIcon id={catalogId} compact />}
        <span>{name}</span>
        {item.disabledReason ? (
          <small className="skill-unavailable">{item.disabledReason}</small>
        ) : disabled ? (
          <small>当前版本暂不支持，请先升级</small>
        ) : (
          caption && (fromSlash || mode !== 'upload') && <small>{caption}</small>
        )}
        {fromSlash && command && <kbd>{command}</kbd>}
        {!fromSlash && mode === 'upload' && <kbd>{desktopShortcutLabels().upload}</kbd>}
        {checked && <Check className="add-check" aria-label="已选" />}
      </button>,
    );
    if (!folded) groups.set(group, rows);
  });
  return (
    <>
      {Array.from(groups, ([label, rows]) => (
        <div role="group" aria-label={label} key={label}>
          <div className="composer-add-heading">{label}</div>
          {rows}
        </div>
      ))}
      {unavailable.length > 0 && (
        <details className="composer-unavailable">
          <summary>
            暂不可用的技能 <ChevronRight size={13} aria-hidden="true" />
          </summary>
          {unavailable}
        </details>
      )}
    </>
  );
}

export function SlashCommandMenu({ composer }: { composer: ReturnType<typeof useSlashComposer> }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!composer.open) return;
    const list = panel.current;
    if (!list) return;
    if (composer.activeIndex === 0) list.scrollTop = 0;
    else list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [composer.open, composer.activeIndex, composer.commands.length]);
  if (!composer.open) return null;
  return (
    <div
      ref={panel}
      className="composer-add-menu slash-command-menu"
      role="listbox"
      id={composer.id}
      aria-label="选择工作方式"
    >
      <CommandRows slash={composer} fromSlash />
    </div>
  );
}
