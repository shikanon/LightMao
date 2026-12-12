import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, FileText, Lightbulb, Paperclip, Plus, Sparkles, Target } from 'lucide-react';
import { desktopShortcutLabels } from './useDesktopShortcuts';
import type { useSlashComposer } from './useSlashComposer';
import './composer-add-menu.css';

type Item = { id: string; name: string; description?: string };
type Props = {
  slash: ReturnType<typeof useSlashComposer>;
  openFiles: () => void;
  skills: Item[];
  assets: Item[];
  skillIds: string[];
  assetIds: string[];
  onSkills: (ids: string[]) => void;
  onAssets: (ids: string[]) => void;
};

export function ComposerAddMenu(props: Props) {
  const { slash, openFiles } = props;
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
    const rows = Array.from(event.currentTarget.querySelectorAll('button'));
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : (current + step + rows.length) % rows.length;
    rows[next]?.focus();
  }

  const groups = [
    { label: '技能', Icon: Sparkles, items: props.skills, selected: props.skillIds, select: props.onSkills },
    { label: '资料空间', Icon: FileText, items: props.assets, selected: props.assetIds, select: props.onAssets },
  ];
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="icon-button composer-add"
        title="添加文件、技能或资料"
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
      {open && (
        <div ref={panel} id={id} className="composer-add-menu" role="dialog" aria-label="添加" onKeyDown={navigate}>
          <div className="composer-add-heading">添加</div>
          <button
            type="button"
            autoFocus
            aria-label="上传图片、文件、录屏或音频"
            onClick={() => {
              setOpen(false);
              openFiles();
            }}
          >
            <Paperclip />
            <span>上传文件</span>
            <small>图片、文档、录屏或音频</small>
            <kbd>{desktopShortcutLabels().upload}</kbd>
          </button>
          {slash.supported && (
            <>
              <button type="button" aria-pressed={slash.mode === 'goal'} onClick={() => slash.toggleMode('goal')}>
                <Target />
                <span>目标</span>
                <small>设置持续追踪的目标</small>
                {slash.mode === 'goal' && <Check className="add-check" />}
              </button>
              <button type="button" aria-pressed={slash.mode === 'plan'} onClick={() => slash.toggleMode('plan')}>
                <Lightbulb />
                <span>计划模式</span>
                <small>先确认计划再执行</small>
                {slash.mode === 'plan' && <Check className="add-check" />}
              </button>
            </>
          )}
          {groups.map(({ label, Icon, items, selected, select }) => items.length > 0 && (
            <div role="group" aria-label={label} key={label}>
              <div className="composer-add-heading">{label}</div>
              {items.map(({ id, name, description }: Item) => {
                const checked = selected.includes(id);
                return (
                  <button
                    type="button"
                    role="checkbox"
                    key={id}
                    title={description ? name + '\n' + description : name}
                    aria-checked={checked}
                    onClick={() => select(checked ? selected.filter((x) => x !== id) : [...selected, id])}
                  >
                    <Icon />
                    <span>{name}</span>
                    {description && <small>{description}</small>}
                    {checked && <Check className="add-check" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
