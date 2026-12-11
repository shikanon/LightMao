import { useState } from 'react';
import { expertTeamById, gameExpertTeam, gameProductionTeams, type CapabilityScope } from '../../../../packages/shared/expert-teams';
import {
  CapabilityScopeBadge,
  CapabilityScopeRow,
  scopeTypes,
  type ScopeProjects,
} from './CapabilityScopeDisplay';

export function readCapabilityScope(values: FormData): CapabilityScope {
  const kind = values.get('scopeKind');
  if (kind === 'project') return { kind, projectId: String(values.get('scopeProjectId') || '') };
  if (kind === 'expert-team')
    return { kind, expertTeamId: expertTeamById(values.get('scopeExpertTeamId'))?.id ?? gameProductionTeams[0].id };
  return { kind: 'global' };
}

export function CapabilityScopeFields({
  scope,
  projects,
  defaultProjectId,
  locked = false,
  onChange,
}: {
  scope: CapabilityScope;
  projects: ScopeProjects;
  defaultProjectId?: string;
  locked?: boolean;
  onChange?: (scope: CapabilityScope) => void;
}) {
  const [kind, setKind] = useState(scope.kind);
  const [teamId, setTeamId] = useState(
    scope.kind === 'expert-team' ? scope.expertTeamId : gameProductionTeams[0].id,
  );
  const [projectId, setProjectId] = useState(
    scope.kind === 'project'
      ? scope.projectId
      : projects.some((project) => project.id === defaultProjectId)
        ? (defaultProjectId ?? '')
        : '',
  );
  if (locked)
    return (
      <div className="capability-scope-fields">
        <CapabilityScopeRow>
          <CapabilityScopeBadge scope={scope} projects={projects} />
        </CapabilityScopeRow>
        <p className="form-hint">
          内置技能的安装范围固定。选用该专家团时，主 Agent 才能发现已启用的技能。
        </p>
      </div>
    );
  return (
    <div className="capability-scope-fields">
      <label>
        安装范围
        <select
          name="scopeKind"
          value={kind}
          onChange={(event) => {
            const next = event.target.value as typeof kind;
            setKind(next);
            onChange?.(
              next === 'project'
                ? { kind: next, projectId }
                : next === 'expert-team'
                  ? { kind: next, expertTeamId: teamId }
                  : { kind: next },
            );
          }}
        >
          {scopeTypes.map(({ id, label }) => (
            <option
              key={id}
              value={id}
              disabled={id === 'project' && !projects.length && scope.kind !== 'project'}
            >
              {label}
            </option>
          ))}
        </select>
        <small>
          {kind === 'global'
            ? '启用后，主 Agent 可在所有项目中发现。'
            : kind === 'project'
              ? '启用后，主 Agent 只在所选项目中发现。'
              : '启用后，只有选用指定专家团，主 Agent 才能发现。'}
        </small>
      </label>
      {kind === 'project' && (
        <label>
          安装到项目
          <select
            name="scopeProjectId"
            required
            value={projectId}
            onChange={(event) => {
              setProjectId(event.target.value);
              onChange?.({ kind: 'project', projectId: event.target.value });
            }}
          >
            <option value="" disabled>
              请选择项目
            </option>
            {scope.kind === 'project' && !projects.some((p) => p.id === scope.projectId) && (
              <option value={scope.projectId}>原项目（当前不可选）</option>
            )}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === 'expert-team' && (
        <label>
          安装到专家团
          <select name="scopeExpertTeamId" value={teamId} onChange={(event) => {
            const team = expertTeamById(event.target.value);
            if (!team) return;
            setTeamId(team.id);
            onChange?.({ kind: 'expert-team', expertTeamId: team.id });
          }}>
            {gameProductionTeams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
            {scope.kind === 'expert-team' && scope.expertTeamId === gameExpertTeam.id &&
              <option value={gameExpertTeam.id}>{gameExpertTeam.name}</option>}
          </select>
        </label>
      )}
    </div>
  );
}
