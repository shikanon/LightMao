import { FolderOpen, Globe, UsersRound } from 'lucide-react';
import type { ReactNode } from 'react';
import { expertTeamById, gameProductionTeams, type CapabilityScope, type ExpertTeamId } from '../../../../packages/shared/expert-teams';
import type { Project } from '../../../../packages/shared/types';

export type ScopeProjects = Pick<Project, 'id' | 'name'>[];
export type ScopeFilter = 'all' | CapabilityScope['kind'];
export const globalScope = { kind: 'global' } as const;
export const expertScope = (expertTeamId: ExpertTeamId = gameProductionTeams[0].id) =>
  ({ kind: 'expert-team', expertTeamId }) as const;
export const scopeTypes = [
  { id: 'global', label: '全局' },
  { id: 'project', label: '项目' },
  { id: 'expert-team', label: '专家团' },
] as const;

export function capabilityScopeLabel(scope: CapabilityScope, projects: ScopeProjects = []) {
  if (scope.kind === 'global') return '全局';
  if (scope.kind === 'expert-team') return `专家团：${expertTeamById(scope.expertTeamId)?.name ?? '不可用'}`;
  return `项目：${projects.find((project) => project.id === scope.projectId)?.name ?? '项目不可用'}`;
}

const scopeIcons = { global: Globe, project: FolderOpen, 'expert-team': UsersRound };
export function CapabilityScopeBadge({
  scope,
  projects,
}: {
  scope: CapabilityScope;
  projects?: ScopeProjects;
}) {
  const Icon = scopeIcons[scope.kind];
  return (
    <span className={`capability-scope-badge ${scope.kind}`}>
      <Icon size={13} aria-hidden="true" />
      <span>{capabilityScopeLabel(scope, projects)}</span>
    </span>
  );
}

export function CapabilityScopeRow({
  children,
  label = '安装范围',
}: {
  children: ReactNode;
  label?: string;
}) {
  return (
    <div className="capability-scope-row">
      <span>{label}</span>
      {children}
    </div>
  );
}

export function CapabilityScopeFilter({
  value,
  onChange,
  builtin = false,
}: {
  value: ScopeFilter;
  onChange: (value: ScopeFilter) => void;
  builtin?: boolean;
}) {
  return (
    <select
      className="capability-scope-filter"
      aria-label="按安装范围筛选"
      value={value}
      onChange={(event) => onChange(event.target.value as ScopeFilter)}
    >
      <option value="all">全部范围</option>
      {scopeTypes
        .filter(({ id }) => !builtin || id !== 'project')
        .map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
    </select>
  );
}
