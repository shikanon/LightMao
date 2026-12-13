import { useId, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

export function ToolTabs<T extends string>({
  label,
  items,
  selected,
  onSelect,
  variant = 'line',
  toolbar,
  children,
  renderPanel,
}: {
  label: string;
  items: readonly { id: T; label: string; icon?: LucideIcon }[];
  selected: T;
  onSelect: (id: T) => void;
  variant?: 'line' | 'segment';
  toolbar?: ReactNode;
  children?: ReactNode;
  renderPanel?: (id: T) => ReactNode;
}) {
  const prefix = useId();
  const tabs = items.map((item) => `${prefix}-${item.id}-tab`);
  const panelId = (id: T) => `${prefix}-${id}-panel`;
  return (
    <>
      <div
        className={`tool-tabs tool-tabs-${variant}`}
        role="tablist"
        aria-label={label}
        onKeyDown={(event) => {
          if (!(event.target instanceof HTMLButtonElement)) return;
          const index = tabs.indexOf(event.target.id);
          if (index < 0) return;
          const last = items.length - 1;
          const next =
            event.key === 'ArrowRight'
              ? (index + 1) % items.length
              : event.key === 'ArrowLeft'
                ? (index + last) % items.length
                : event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? last
                    : undefined;
          if (next === undefined) return;
          event.preventDefault();
          const root = event.currentTarget;
          root.querySelectorAll('button')[next]?.focus();
          onSelect(items[next].id);
        }}
      >
        {items.map(({ id, label: title, icon: Icon }, index) => (
          <button
            key={id}
            id={tabs[index]}
            type="button"
            role="tab"
            aria-controls={panelId(id)}
            aria-selected={id === selected}
            tabIndex={id === selected ? 0 : -1}
            onClick={() => onSelect(id)}
          >
            {Icon && <Icon size={16} strokeWidth={1.75} aria-hidden="true" />}
            {title}
          </button>
        ))}
      </div>
      {toolbar}
      {items.map(({ id }, index) => (
        <div
          key={id}
          id={panelId(id)}
          role="tabpanel"
          className="tool-tab-panel"
          aria-labelledby={tabs[index]}
          hidden={id !== selected}
        >
          {renderPanel ? renderPanel(id) : id === selected && children}
        </div>
      ))}
    </>
  );
}
