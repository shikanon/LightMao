import { Check, ChevronRight } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { CatalogIcon, catalogSummary } from './CatalogIcon';
import { Status } from '../components/UI';
import { teamLabel } from './capability-state';
import type { ExpertTeamId } from '../../../../packages/shared/expert-teams';

export function CapabilityStatus({ state }: { state: { label: string; tone: string } }) {
  if (state.label === '已启用')
    return (
      <span className="catalog-enabled">
        <Check size={17} aria-hidden="true" />
        <span className="catalog-sr">{state.label}</span>
      </span>
    );
  return <Status tone={state.tone}>{state.label}</Status>;
}

export function CapabilityContextNote({
  team,
  filter,
}: {
  team: ExpertTeamId | null;
  filter?: ExpertTeamId;
}) {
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

export function CapabilityGroups<T>({
  items,
  category,
  order,
  children,
}: {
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
      {[...groups].map(
        ([name, members]) =>
          members.length > 0 && (
            <details open key={name} className="capability-group">
              <summary>
                {name}
                <ChevronRight size={15} aria-hidden="true" />
                <span>{members.length}</span>
              </summary>
              <div className="capability-grid">{members.map(children)}</div>
            </details>
          ),
      )}
    </div>
  );
}

export function CapabilityCard({
  name,
  catalogId,
  pluginIcon,
  description,
  summary,
  status,
  onConfigure,
}: {
  name: string;
  catalogId: string;
  pluginIcon?: string;
  description?: string;
  summary?: string;
  status: ReactNode;
  onConfigure: (button: HTMLButtonElement) => void;
}) {
  const descriptionId = useId();
  const statusId = useId();
  const caption = catalogSummary(catalogId, description) || summary;
  const title = [name, description, summary].filter(Boolean).join('\n');
  return (
    <article className="capability-card">
      <CatalogIcon id={catalogId} pluginIcon={pluginIcon} />
      <div className="capability-card-copy">
        <h2>{name}</h2>
        {caption && <p id={descriptionId}>{caption}</p>}
      </div>
      <div id={statusId} className="capability-card-status">{status}</div>
      <button
        type="button"
        aria-label={`配置：${name}`}
        aria-describedby={caption ? `${descriptionId} ${statusId}` : statusId}
        aria-haspopup="dialog"
        data-tooltip={title}
        onClick={(event) => onConfigure(event.currentTarget)}
      />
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
