import { CircleHelp } from 'lucide-react';

export function SettingHelp({ label, text }: { label: string; text: string }) {
  return (
    <button
      type="button"
      className="setting-help"
      aria-label={label}
      aria-description={text}
      data-tooltip={text}
      data-tooltip-toggle=""
    >
      <CircleHelp size={14} aria-hidden="true" />
    </button>
  );
}
