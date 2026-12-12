import { SlidersHorizontal, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export const globalEnablementHint = '全局停用会影响所有已安装的范围；重新启用时，仍按原范围和项目设置生效。';

export function enabledFirst<T>(items: readonly T[], enabled: (item: T) => boolean): T[] {
  const active: T[] = [];
  const other: T[] = [];
  for (const item of items) (enabled(item) ? active : other).push(item);
  return [...active, ...other];
}

export function CapabilityCard({
  name,
  summary,
  description,
  icon: Icon,
  color,
  status,
  onConfigure,
}: {
  name: string;
  summary?: string;
  description?: string;
  icon: LucideIcon;
  color?: string;
  status: ReactNode;
  onConfigure: (button: HTMLButtonElement) => void;
}) {
  return (
    <article className="capability-card">
      <div className={`plugin-icon ${color ?? 'violet'}`}>
        <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
      </div>
      <div className="capability-card-copy">
        <div className="capability-card-title">
          <h2 title={name}>{name}</h2>
          <div className="capability-card-status">{status}</div>
        </div>
        {(summary || description) && <p title={description}>{summary || description}</p>}
      </div>
      <button
        type="button"
        className="button secondary capability-configure"
        aria-label={`配置：${name}`}
        aria-haspopup="dialog"
        onClick={(event) => onConfigure(event.currentTarget)}
      >
        <SlidersHorizontal size={14} aria-hidden="true" />
        配置
      </button>
    </article>
  );
}

export function CapabilitySettingRow({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="capability-setting-row">
      <div>
        <strong>{label}</strong>
        {description && <p>{description}</p>}
      </div>
      <div className="capability-setting-actions">{children}</div>
    </div>
  );
}
