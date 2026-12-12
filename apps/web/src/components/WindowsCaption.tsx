import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const menus = ['文件', '编辑', '视图', '窗口'];
const icon = new URL('../../../desktop/icon.ico', import.meta.url).href;
const CaptionSlot = createContext<HTMLDivElement | null>(null);

export function WorkspaceToolbar({ children }: { children: ReactNode }) {
  const slot = useContext(CaptionSlot);
  return slot ? createPortal(children, slot) : <div className="titlebar">{children}</div>;
}

export function WindowsCaption({
  showMenu,
  children,
}: {
  showMenu: (label: string, left: number, bottom: number) => Promise<void>;
  children: ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState('');
  const [current, setCurrent] = useState(0);

  function focusMenu(index: number) {
    bar.current?.querySelectorAll('button')[index]?.focus();
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'F10' || event.shiftKey || event.altKey || event.ctrlKey) return;
      event.preventDefault();
      focusMenu(0);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function open(label: string, button: HTMLButtonElement) {
    const { left, bottom } = button.getBoundingClientRect();
    setActive(label);
    try {
      await showMenu(label, left, bottom);
    } finally {
      setActive('');
    }
  }

  return (
    <CaptionSlot.Provider value={slot}>
    <div className="windows-caption">
      <img src={icon} alt="" draggable={false} />
      <div ref={bar} role="menubar" aria-label="应用菜单">
        {menus.map((label, index) => (
          <button
            type="button"
            role="menuitem"
            key={label}
            aria-haspopup="menu"
            aria-expanded={active === label}
            tabIndex={index === current ? 0 : -1}
            onFocus={() => setCurrent(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => void open(label, event.currentTarget)}
            onKeyDown={(event) => {
              const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
              if (direction) focusMenu((index + direction + menus.length) % menus.length);
              else if (event.key === 'ArrowDown') void open(label, event.currentTarget);
              else if (event.key === 'Escape') event.currentTarget.blur();
              else return;
              event.preventDefault();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="windows-tools" ref={setSlot} />
    </div>
    {children}
    </CaptionSlot.Provider>
  );
}
