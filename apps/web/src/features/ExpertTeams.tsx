import { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Gamepad2,
  Layers,
  Lightbulb,
  MoreHorizontal,
  Palette,
  Plug,
  Puzzle,
  type LucideIcon,
} from 'lucide-react';
import {
  builtinPluginToolsByScope,
  bundledGameSkill,
  expertTeamMatchesEngine,
  gameExpertTeam,
  gameProductionTeams,
  mcpScope,
  skillInScope,
  skillScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import { projectEngineLabel } from '../../../../packages/shared/game-engines';
import type { McpPlugin, Plugin, Project, SkillSummary } from '../../../../packages/shared/types';
import { api } from '../api';
import { Modal, Spinner, Status } from '../components/UI';
import { useWorkspace } from '../context';
import { McpConnectionStatus } from './McpConnectionStatus';

export type TeamMemberList = 'skills' | 'builtin' | 'mcp';

type TeamDef = { id: ExpertTeamId; name: string; description: string };

type Connections = { state: 'loading' | 'error' } | { state: 'loaded'; items: McpPlugin[] };

const teamIcons: Record<ExpertTeamId, LucideIcon> = {
  'game-development': Layers,
  'game-canvas-2d': Palette,
  'game-threejs-3d': Box,
  'game-godot': Gamepad2,
};

function teamIcon(id: ExpertTeamId): LucideIcon {
  return teamIcons[id] ?? Gamepad2;
}

type BuiltinGroup = {
  plugin: Plugin;
  tools: string[];
  globalCount: number;
  enabled: boolean;
  label: string;
};

function useTeamMembers(team: TeamDef, connections: Connections) {
  const w = useWorkspace();
  const skills: SkillSummary[] = w.skills.filter((skill) => {
    const scope = skillScope(skill);
    return scope.kind === 'expert-team' && skillInScope(skill, '', team.id);
  });
  const builtins: BuiltinGroup[] = w.cloud.plugins
    .map((plugin) => ({ plugin, ...builtinPluginToolsByScope(plugin, team.id) }))
    .filter(({ expertTeam }) => expertTeam.length)
    .map(({ plugin, global, expertTeam }) => {
      const enabled = plugin.available !== false && plugin.installed && plugin.enabled;
      const label =
        plugin.available === false
          ? '已下架'
          : !plugin.installed
            ? '未安装'
            : enabled
              ? '已启用'
              : '已停用';
      return { plugin, tools: expertTeam, globalCount: global.length, enabled, label };
    });
  const mcp: McpPlugin[] = connections.state === 'loaded'
    ? connections.items.filter((plugin) => {
      const scope = mcpScope(plugin);
      return scope.kind === 'expert-team' && scope.expertTeamId === team.id;
    })
    : [];
  const toolCount = builtins.reduce((sum, group) => sum + group.tools.length, 0);
  return { skills, builtins, mcp, toolCount };
}

export function ExpertTeams({ onManage }: { onManage: (members: TeamMemberList, team: ExpertTeamId) => void }) {
  const w = useWorkspace();
  const [connections, setConnections] = useState<Connections>({ state: 'loading' });
  const [retry, setRetry] = useState(0);
  const [detail, setDetail] = useState<TeamDef | null>(null);
  const [picker, setPicker] = useState<TeamDef | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setConnections({ state: 'loading' });
    void api<McpPlugin[]>('/local/mcp-plugins', { signal: controller.signal }).then(
      (items) => {
        if (!controller.signal.aborted)
          setConnections({
            state: 'loaded',
            items: items.filter((plugin) => mcpScope(plugin).kind === 'expert-team'),
          });
      },
      () => {
        if (!controller.signal.aborted) setConnections({ state: 'error' });
      },
    );
    return () => controller.abort();
  }, [w.cloud.user.id, retry]);

  const showLegacy = w.local.projects.some((project) => project.expertTeamId === gameExpertTeam.id) ||
    (connections.state === 'loaded' && connections.items.some((plugin) => {
      const scope = mcpScope(plugin);
      return scope.kind === 'expert-team' && scope.expertTeamId === gameExpertTeam.id;
    })) || w.skills.some((skill) => {
      const scope = skillScope(skill);
      return !bundledGameSkill(skill) && scope.kind === 'expert-team' && scope.expertTeamId === gameExpertTeam.id;
    });
  const teams: TeamDef[] = [
    ...gameProductionTeams,
    ...(showLegacy ? [gameExpertTeam] : []),
  ];

  return (
    <div className="page-scroll">
      <div className="page-content tools-page">
        <p className="team-hint">工作台保留已授权的全局和项目能力，按需加载专业技能与工具。</p>
        <div className="expert-team-grid">
          {teams.map((team) => (
            <WorkbenchCard
              key={team.id}
              team={team}
              connections={connections}
              onOpenDetail={() => setDetail(team)}
              onUse={() => setPicker(team)}
            />
          ))}
        </div>
      </div>

      {detail && (
        <TeamDetailModal
          team={detail}
          connections={connections}
          onRetry={() => setRetry((value) => value + 1)}
          onClose={() => setDetail(null)}
          onManage={(list) => onManage(list, detail.id)}
          onUse={() => {
            setDetail(null);
            setPicker(detail);
          }}
        />
      )}
      {picker && (
        <UseTeamModal team={picker} onClose={() => setPicker(null)} />
      )}
    </div>
  );
}

function WorkbenchCard({
  team,
  connections,
  onOpenDetail,
  onUse,
}: {
  team: TeamDef;
  connections: Connections;
  onOpenDetail: () => void;
  onUse: () => void;
}) {
  const Icon = teamIcon(team.id);
  const { skills, toolCount, mcp } = useTeamMembers(team, connections);
  const mcpCount = connections.state === 'loaded' ? mcp.length : null;
  return (
    <article className="workbench-card" aria-labelledby={`${team.id}-team-name`}>
      <div className="workbench-card-head">
        <div className="workbench-card-icon">
          <Icon size={22} aria-hidden="true" />
        </div>
        <div className="workbench-card-title">
          <h3 id={`${team.id}-team-name`}>{team.name}</h3>
        </div>
      </div>
      <p className="workbench-card-desc">{team.description}</p>
      <div className="workbench-card-meta">
        <span title="包含技能">
          <Lightbulb size={13} aria-hidden="true" />
          {skills.length} 技能
        </span>
        <span title="包含工作台工具">
          <Puzzle size={13} aria-hidden="true" />
          {toolCount} 工具
        </span>
        <span title="MCP 连接">
          <Plug size={13} aria-hidden="true" />
          {mcpCount === null ? '…' : `${mcpCount} MCP`}
        </span>
      </div>
      <div className="workbench-card-actions">
        <button type="button" className="button primary workbench-use-button" onClick={onUse}>
          使用
        </button>
        <button
          type="button"
          className="icon-button workbench-more-button"
          aria-label={`查看「${team.name}」介绍`}
          aria-haspopup="dialog"
          title="查看介绍"
          onClick={onOpenDetail}
        >
          <MoreHorizontal size={19} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}

function TeamDetailModal({
  team,
  connections,
  onRetry,
  onClose,
  onManage,
  onUse,
}: {
  team: TeamDef;
  connections: Connections;
  onRetry: () => void;
  onClose: () => void;
  onManage: (list: TeamMemberList) => void;
  onUse: () => void;
}) {
  const Icon = teamIcon(team.id);
  const { skills, builtins, mcp } = useTeamMembers(team, connections);
  return (
    <Modal wide title={team.name} onClose={onClose}>
      <div className="workbench-detail">
        <div className="workbench-detail-banner">
          <div className="workbench-card-icon large">
            <Icon size={30} aria-hidden="true" />
          </div>
          <p>{team.description}</p>
        </div>
        <p className="team-hint">以下只列出工作台扩展。通用工具、记忆和子 Agent 继续可用，实际权限以全局开关和项目设置为准。</p>

        <section className="workbench-detail-section">
          <div className="workbench-detail-heading">
            <h4>包含技能</h4>
            <span>{skills.length} 项 · {skills.filter((skill) => skill.enabled).length} 项已启用</span>
          </div>
          {skills.length ? (
            <div className="workbench-chip-grid">
              {skills.map((skill) => (
                <span
                  key={`${skill.origin}-${skill.id}`}
                  className={`wb-chip${skill.enabled ? '' : ' is-off'}`}
                  title={skill.origin === 'local' ? '本机技能包' : '云端技能'}
                >
                  {skill.name}
                  {!skill.enabled && <em>已停用</em>}
                </span>
              ))}
            </div>
          ) : (
            <p className="workbench-detail-empty">暂无技能</p>
          )}
        </section>

        <section className="workbench-detail-section">
          <div className="workbench-detail-heading">
            <h4>工作台工具</h4>
            <span>{builtins.length} 个插件</span>
          </div>
          {builtins.length ? (
            <div className="workbench-tool-groups">
              {builtins.map((group) => (
                <div className="workbench-tool-group" key={group.plugin.id}>
                  <div className="workbench-tool-group-head">
                    <strong>{group.plugin.name}</strong>
                    <Status tone={group.enabled ? 'green' : 'neutral'}>{group.label}</Status>
                  </div>
                  <div className="workbench-chip-grid">
                    {group.tools.map((tool) => (
                      <code className="wb-tool-chip" key={tool}>{tool}</code>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="workbench-detail-empty">暂无专属工具</p>
          )}
          <p className="workbench-core-note">
            bash / shell、文件读写编辑、搜索与计划等系统工具始终可用，不会因选择工作台而消失。
          </p>
        </section>

        <section className="workbench-detail-section">
          <div className="workbench-detail-heading">
            <h4>MCP 连接</h4>
            <span>
              {connections.state === 'loading'
                ? '正在读取'
                : connections.state === 'error'
                  ? '读取失败'
                  : `${mcp.length} 个连接`}
            </span>
          </div>
          {connections.state === 'loading' ? (
            <p className="expert-members-loading" role="status">
              <Spinner /> 正在读取工作台连接…
            </p>
          ) : connections.state === 'error' ? (
            <div className="expert-members-error" role="status">
              工作台连接暂时无法读取。
              <button type="button" className="text-button" onClick={onRetry}>重试</button>
            </div>
          ) : mcp.length ? (
            <div className="workbench-tool-groups">
              {mcp.map((plugin) => (
                <div className="workbench-tool-group" key={plugin.id}>
                  <div className="workbench-tool-group-head">
                    <strong>{plugin.name}</strong>
                    <McpConnectionStatus plugin={plugin} />
                  </div>
                  <div className="workbench-chip-grid">
                    {plugin.approvedTools.map((tool) => (
                      <code className="wb-tool-chip" key={tool}>{tool}</code>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="workbench-detail-empty">暂无 MCP 连接</p>
          )}
        </section>

        <div className="workbench-detail-footer">
          <div className="workbench-manage-links">
            <button type="button" className="button secondary small-button" onClick={() => onManage('skills')}>
              管理技能
            </button>
            <button type="button" className="button secondary small-button" onClick={() => onManage('builtin')}>
              管理工具
            </button>
            <button type="button" className="button secondary small-button" onClick={() => onManage('mcp')}>
              管理 MCP
            </button>
          </div>
          <button type="button" className="button primary" onClick={onUse}>使用</button>
        </div>
      </div>
    </Modal>
  );
}

type ProjectChoice = { project: Project; compatible: boolean };

function UseTeamModal({ team, onClose }: { team: TeamDef; onClose: () => void }) {
  const w = useWorkspace();
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const projects = useMemo<ProjectChoice[]>(() => {
    return w.local.projects
      .filter((project) => project.status !== 'archived' && project.access !== 'revoked')
      .map((project) => ({
        project,
        compatible: expertTeamMatchesEngine(team.id, project.engine),
      }))
      .sort((a, b) => Number(b.compatible) - Number(a.compatible));
  }, [w.local.projects, team.id]);
  const compatibleProjects = projects.filter((choice) => choice.compatible);
  useEffect(() => {
    const current = projects.find((choice) => choice.project.id === selectedId);
    if (current?.compatible) return;
    const preferred =
      compatibleProjects.find((choice) => choice.project.id === w.session?.projectId)
      ?? compatibleProjects[0];
    if (preferred) setSelectedId(preferred.project.id);
  }, [projects, compatibleProjects, selectedId, w.session?.projectId]);
  const selected = projects.find((choice) => choice.project.id === selectedId);
  const compatibleSelected = selected?.compatible ?? false;

  const confirm = () => {
    if (!selected || !compatibleSelected || w.creatingSession) return;
    void w.newSession(selected.project.id, team.id);
    onClose();
  };

  const goCreate = () => {
    onClose();
    w.setPage('projects');
  };

  return (
    <Modal title={`使用「${team.name}」`} description="选择一个项目，进入带该工作台的新会话。" onClose={onClose}>
      <div className="use-team-modal">
        {projects.length === 0 ? (
          <div className="use-team-empty">
            <p>还没有可使用的项目，请先创建或连接一个项目目录。</p>
            <button type="button" className="button primary" onClick={goCreate}>
              去创建项目
            </button>
          </div>
        ) : compatibleProjects.length === 0 ? (
          <div className="use-team-empty">
            <p>
              现有项目的引擎都与「{team.name}」不匹配。请新建一个对应引擎的项目
              （{teamEngineHint(team.id)}），或改用其他工作台。
            </p>
            <button type="button" className="button primary" onClick={goCreate}>
              去创建项目
            </button>
          </div>
        ) : (
          <>
            <ul className="use-team-projects" role="radiogroup" aria-label="选择项目">
              {projects.map(({ project, compatible }) => {
                const active = selectedId === project.id;
                return (
                  <li key={project.id}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={!compatible}
                      className={`use-team-project${active ? ' selected' : ''}${compatible ? '' : ' incompatible'}`}
                      onClick={() => setSelectedId(project.id)}
                      title={compatible ? project.name : '该项目引擎与工作台不匹配'}
                    >
                      <span className="use-team-radio" aria-hidden="true" />
                      <span className="use-team-project-info">
                        <strong>{project.name}</strong>
                        <small>
                          {projectEngineLabel(project.engine || '通用')}
                          {project.access === 'read' ? ' · 只读' : ''}
                        </small>
                      </span>
                      <span className={`use-team-badge${compatible ? ' ok' : ' off'}`}>
                        {compatible ? '适配' : '引擎不匹配'}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <div className="use-team-footer">
              <button type="button" className="button secondary" onClick={onClose}>取消</button>
              <button
                type="button"
                className="button primary"
                disabled={!compatibleSelected || w.creatingSession}
                onClick={confirm}
              >
                {w.creatingSession ? '正在进入…' : '进入对话'}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function teamEngineHint(teamId: ExpertTeamId): string {
  if (teamId === 'game-godot') return 'Godot';
  if (teamId === 'game-canvas-2d') return 'Web / Canvas 2D';
  if (teamId === 'game-threejs-3d') return 'Three.js';
  return '通用或对应游戏引擎';
}
