import type { ReactNode } from 'react';
import { ArrowUp, Square } from 'lucide-react';
import { LogoMark, Spinner } from '../components/UI';

export function UserBubble({ children }: { children: string }) {
  return (
    <div
      className="user-bubble"
      onMouseDown={(event) => {
        // A fresh drag inside an old selection should select again, not drag a text ghost.
        if (
          event.button !== 0 ||
          event.detail !== 1 ||
          event.shiftKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey
        )
          return;
        const selection = window.getSelection();
        if (
          selection &&
          !selection.isCollapsed &&
          selection.containsNode(event.currentTarget, true)
        )
          selection.removeAllRanges();
      }}
    >
      {children}
    </div>
  );
}

export function AgentHeading({
  name = 'LightMao',
  children,
}: {
  name?: string;
  children?: ReactNode;
}) {
  return (
    <div className="agent-heading">
      <span className="agent-avatar">
        <LogoMark size={28} />
      </span>
      <strong>{name}</strong>
      {children}
    </div>
  );
}

export function ComposerFrame({
  openFiles,
  children,
}: {
  openFiles: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="composer"
      onKeyDown={(event) => {
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === 'u' &&
          !event.altKey &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          if (!event.repeat) openFiles();
        }
      }}
    >
      {children}
    </div>
  );
}

export function SendButton({
  send,
  busy,
  disabled,
  hint = '发送消息',
  stop,
  stopLabel = '停止运行',
}: {
  send: () => void;
  busy: boolean;
  disabled: boolean;
  hint?: string;
  stop?: () => void;
  stopLabel?: string;
}) {
  return stop ? (
    <button
      key="stop"
      type="button"
      className="send-button stop"
      aria-label={stopLabel}
      data-tooltip={stopLabel}
      onClick={stop}
    >
      <Square size={15} fill="currentColor" />
    </button>
  ) : (
    <button
      key="send"
      type="button"
      className="send-button"
      aria-label="发送消息"
      data-tooltip={hint}
      disabled={disabled || busy}
      onClick={send}
    >
      {busy ? <Spinner /> : <ArrowUp size={20} />}
    </button>
  );
}
