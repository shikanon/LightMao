import { SlidersHorizontal, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Status } from '../components/UI';
import { teamLabel } from './capability-state';
import type { ExpertTeamId } from '../../../../packages/shared/expert-teams';

export function CapabilityStatus({ state }: { state: { label: string; tone: string } }) {
  return <Status tone={state.tone}>{state.label}</Status>;
}

export function CapabilityContextNote({ team, filter }: { team: ExpertTeamId | null; filter?: ExpertTeamId }) {
  return (
    <p className="capability-context">
      {filter && <>正在查看 {teamLabel(filter)} · </>}
      当前会话 · {teamLabel(team)}
    </p>
  );
}

export const globalEnablementHint = '此开关控制所有项目。打开后仍受安装范围和项目设置限制。';

export function enabledFirst<T>(items: readonly T[], enabled: (item: T) => boolean): T[] {
  const active: T[] = [];
  const other: T[] = [];
  for (const item of items) (enabled(item) ? active : other).push(item);
  return [...active, ...other];
}

export function CapabilityGroups<T>({ items, category, order, children }: {
  items: T[];
  category: (item: T) => string;
  order: string[];
  children: (item: T) => ReactNode;
}) {
  // Preserve enabled-first ordering within groups and keep new catalog categories visible.
  const groups = new Map<string, T[]>(order.map((name) => [name, []]));
  for (const item of items) {
    const name = category(item) || '其他';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(item);
  }
  return (
    <div className="capability-groups">
      {[...groups].map(([name, members]) => members.length > 0 && (
        <details open key={name} className="capability-group">
          <summary>
            {name}
            <span>{members.length}</span>
          </summary>
          <div className="capability-grid">{members.map(children)}</div>
        </details>
      ))}
    </div>
  );
}

export function PluginRow({
  name,
  description,
  summary,
  status,
  onConfigure,
}: {
  name: string;
  description?: string;
  summary?: string;
  status: ReactNode;
  onConfigure: (button: HTMLButtonElement) => void;
}) {
  return (
    <article className="capability-card plugin-row">
      <div className="capability-card-copy">
        <h2>{name}</h2>
        {summary && <p title={summary}>{summary}</p>}
      </div>
      <div className="capability-card-status">{status}</div>
      <button
        type="button"
        aria-label={`配置：${name}`}
        aria-haspopup="dialog"
        title={description || summary || `配置：${name}`}
        onClick={(event) => onConfigure(event.currentTarget)}
      />
    </article>
  );
}

export function CapabilityCard({
  name,
  summary,
  description,
  icon: Icon,
  status,
  onConfigure,
}: {
  name: string;
  summary?: string;
  description?: string;
  icon?: LucideIcon;
  status: ReactNode;
  onConfigure: (button: HTMLButtonElement) => void;
}) {
  return (
    <article className="capability-card">
      {Icon && (
        <div className="plugin-icon violet">
          <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
        </div>
      )}
      <div className="capability-card-copy">
        <div className="capability-card-title">
          <h2 title={description ? name + '\n' + description : name}>{name}</h2>
          <div className="capability-card-status">{status}</div>
        </div>
        {summary && <p title={description}>{summary}</p>}
      </div>
      <button
        type="button"
        className="button secondary capability-configure"
        aria-label={`配置：${name}`}
        aria-haspopup="dialog"
        onClick={(event) => onConfigure(event.currentTarget)}
      >
        {Icon && <SlidersHorizontal size={14} aria-hidden="true" />}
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
