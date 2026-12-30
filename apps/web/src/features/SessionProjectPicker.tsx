import { useId } from 'react';
import { Check, ChevronDown, Folder } from 'lucide-react';
import type { Project } from '../../../../packages/shared/types';
import { useWorkspace } from '../context';
import { projectDirectoryLabel } from './ProjectSettings';

export function SessionProjectPicker({
  current, disabled, hasAttachments, onSelect,
}: {
  current: Project;
  disabled: boolean;
  hasAttachments: boolean;
  onSelect: (id: string) => Promise<void>;
}) {
  const { local } = useWorkspace();
  const picker = useId();
  const projects = local.projects.filter(p => p.status !== 'archived' && p.access !== 'revoked');
  return (
    <>
      <button
        type="button"
        className="composer-project-trigger"
        disabled={disabled}
        aria-label={'切换项目，当前项目：' + current.name}
        title={'切换项目 · ' + current.root}
        aria-haspopup="listbox"
        popoverTarget={picker}
      >
        <Folder size={15} aria-hidden="true" />
        <span>{current.name}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      <div
        id={picker}
        className="composer-project-picker"
        popover="auto"
        onToggle={event => {
          const panel = event.currentTarget;
          if (panel.matches(':popover-open')) {
            const selected = panel.querySelector<HTMLButtonElement>('[aria-selected="true"]');
            selected?.focus({ preventScroll: true });
            selected?.scrollIntoView({ block: 'nearest' });
          }
        }}
      >
        <p>{hasAttachments ? '切换项目后，请重新添加当前附件。' : '发送首条消息后，项目将固定。'}</p>
        <div
          role="listbox"
          aria-label="选择项目"
          onKeyDown={event => {
            const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
            const index = options.indexOf(document.activeElement as HTMLButtonElement);
            const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: options.length - 1 }[event.key];
            if (next === undefined || !options.length) return;
            event.preventDefault();
            event.stopPropagation();
            options[(next + options.length) % options.length].focus();
          }}
        >
          {projects.map(p => (
            <button
              type="button"
              role="option"
              key={p.id}
              aria-selected={current.id === p.id}
              tabIndex={current.id === p.id ? 0 : -1}
              title={p.root}
              onClick={event => {
                event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover();
                if (!disabled && p.id !== current.id) void onSelect(p.id);
              }}
            >
              <Folder size={16} aria-hidden="true" />
              <span>
                {p.name}
                <small><bdi dir="ltr">{projectDirectoryLabel(p)}</bdi></small>
              </span>
              {p.id === current.id && <Check size={16} aria-hidden="true" />}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
