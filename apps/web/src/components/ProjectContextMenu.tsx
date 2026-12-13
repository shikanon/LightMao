import { useEffect, useLayoutEffect, useRef } from 'react';
import type { LucideIcon } from 'lucide-react';
import { createPortal } from 'react-dom';

export function ProjectContextMenu({
  name,
  position,
  actions,
  onDismiss,
}: {
  name: string;
  position: { x: number; y: number } | HTMLButtonElement;
  actions: {
    label: string;
    icon: LucideIcon;
    disabled?: boolean;
    run: () => void;
  }[];
  onDismiss: (restoreFocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const edge = 8;
    let x, y;
    if (position instanceof HTMLButtonElement) {
      const rect = position.getBoundingClientRect();
      x = rect.right - menu.offsetWidth;
      y = rect.bottom + 4;
      if (y + menu.offsetHeight > window.innerHeight - edge) {
        y = rect.top - menu.offsetHeight - 4;
      }
    } else {
      ({ x, y } = position);
    }
    menu.toggleAttribute('data-near-bottom', y + menu.offsetHeight > window.innerHeight - 100);
    menu.style.left = `${Math.max(edge, Math.min(x, window.innerWidth - menu.offsetWidth - edge))}px`;
    menu.style.top = `${Math.max(edge, Math.min(y, window.innerHeight - menu.offsetHeight - edge))}px`;
    menu.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
  }, [position, name]);

  useEffect(() => {
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (position instanceof HTMLButtonElement && position.contains(target)) return;
      if (!ref.current?.contains(target)) onDismiss(false);
    };
    const trigger = position instanceof HTMLButtonElement ? position : undefined;
    const origin = trigger?.getBoundingClientRect();
    const moved = () => {
      // A scroll queued before the click can arrive after the menu has opened.
      const rect = trigger?.getBoundingClientRect();
      if (rect && origin && rect.top === origin.top && rect.left === origin.left) return;
      onDismiss(true);
    };
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('resize', moved);
    document.addEventListener('scroll', moved, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('resize', moved);
      document.removeEventListener('scroll', moved, true);
    };
  }, [onDismiss, position]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={`${name}的项目操作`}
      className="project-context-menu"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') event.preventDefault();
          event.stopPropagation();
          onDismiss(true);
          return;
        }
        const items = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'),
        );
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          event.key === 'ArrowDown'
            ? (current + 1) % items.length
            : event.key === 'ArrowUp'
              ? (current + items.length - 1) % items.length
              : event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? items.length - 1
                  : -1;
        if (next < 0) return;
        event.preventDefault();
        items[next].focus({ preventScroll: true });
      }}
    >
      {actions.map(({ label, icon: Icon, disabled, run }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          disabled={disabled}
          onClick={() => {
            onDismiss(true);
            run();
          }}
        >
          <Icon size={15} aria-hidden="true" />
          {label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
