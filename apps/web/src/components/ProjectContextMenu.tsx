import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Plus, SlidersHorizontal } from 'lucide-react';

export function ProjectContextMenu({
  name,
  x,
  y,
  onConfigure,
  onCreateSession,
  onDismiss,
}: {
  name: string;
  x: number;
  y: number;
  onConfigure: () => void;
  onCreateSession?: () => void;
  onDismiss: (restoreFocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const edge = 8;
    menu.style.left = `${Math.max(edge, Math.min(x, window.innerWidth - menu.offsetWidth - edge))}px`;
    menu.style.top = `${Math.max(edge, Math.min(y, window.innerHeight - menu.offsetHeight - edge))}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });
  }, [x, y, name]);

  useEffect(() => {
    const away = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onDismiss(false);
    };
    const moved = () => onDismiss(true);
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('resize', moved);
    document.addEventListener('scroll', moved, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('resize', moved);
      document.removeEventListener('scroll', moved, true);
    };
  }, [onDismiss]);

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
        const items = Array.from(event.currentTarget.querySelectorAll('button'));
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
      <button type="button" role="menuitem" tabIndex={-1} onClick={onConfigure}>
        <SlidersHorizontal size={15} aria-hidden="true" /> 配置
      </button>
      {onCreateSession && (
        <button type="button" role="menuitem" tabIndex={-1} onClick={onCreateSession}>
          <Plus size={15} aria-hidden="true" /> 新建会话
        </button>
      )}
    </div>,
    document.body,
  );
}
