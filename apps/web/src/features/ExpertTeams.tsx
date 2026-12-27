import { useEffect, useMemo, useState } from 'react';
import { Info, Lightbulb, Puzzle, SquarePen } from 'lucide-react';
import { teamIcon, workbenchLabels, workbenchProjects } from './workbench-labels';
import {
  bundledGameSkill,
  gameExpertTeam,
  workbenchTeams,
  mcpScope,
  skillScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import { projectEngineLabel } from '../../../../packages/shared/game-engines';
import { contentCreationTeam } from '../../../../packages/shared/content-creation';
import type { McpPlugin } from '../../../../packages/shared/types';
import { api } from '../api';
import { Plugins } from './Plugins';
import { Skills } from './Skills';
import { Empty, SearchBox, Modal, Spinner } from '../components/UI';
import { useWorkspace } from '../context';
import { builtinState, currentCapabilities, mcpState, skillState, workbenchMembers } from './capability-state';

export type TeamMemberList = 'skills' | 'tools';

type TeamDef = { id: ExpertTeamId; name: string; description: string };

type Connections = { state: 'loading' | 'error' } | { state: 'loaded'; items: McpPlugin[] };

function useTeamMembers(team: TeamDef, connections: Connections) {
  const w = useWorkspace();
  return workbenchMembers(team.id, w.skills, w.cloud.plugins,
    connections.state === 'loaded' ? connections.items : []);
}

function toolCount(count: number, connections: Connections) {
  if (connections.state === 'loading') return '…';
  return connections.state === 'error' ? count + '+' : count;
}

export function ExpertTeams() {
  const [installed, setInstalled] = useState(false);
  const [query, setQuery] = useState('');
  const [management, setManagement] = useState<{ team: TeamDef; list: TeamMemberList }>();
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
    ...workbenchTeams,
    ...(installed && showLegacy ? [gameExpertTeam] : []),
  ];

  const needle = query.trim().toLowerCase();
  const visible = installed ? teams : teams.filter(team =>
    [team.name, team.description, workbenchLabels[team.id].example]
      .some(value => value.toLowerCase().includes(needle)));
  if (management) return (
    <>
      <div className="team-management">
        <button className="text-button" onClick={() => setManagement(undefined)}>← 返回工作台</button>
        <strong>{management.team.name} · {management.list === 'skills' ? '技能' : '工具'}</strong>
      </div>
      {management.list === 'skills'
        ? <Skills teamId={management.team.id} />
        : <Plugins teamId={management.team.id} />}
    </>
  );
  return (
    <div className="page-scroll">
      <div className="page-content tools-page">
        <div className="skills-toolbar">
          <nav className="skill-view-nav" aria-label="工作台页面">
            <button aria-pressed={!installed} onClick={() => setInstalled(false)}>工作台市场</button>
            <button aria-pressed={installed} onClick={() => setInstalled(true)}>我的工作台</button>
          </nav>
          {!installed && <SearchBox textOnly value={query} onChange={setQuery} placeholder="搜索工作台…" />}
        </div>
        {!visible.length && (
          <Empty title="没有匹配的工作台" action={
            <button className="button secondary" onClick={() => setQuery('')}>清空关键词</button>
          } />
        )}
        <div className="expert-team-grid">
          {visible.map((team) => (
            <WorkbenchCard
              key={team.id}
              onManage={installed ? list => setManagement({ team, list }) : undefined}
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
          onManage={(list) => {
            setManagement({ team: detail, list });
            setDetail(null);
          }}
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

function StartTeamButton({ team, onChoose, onClose }: {
  team: TeamDef;
  onChoose: () => void;
  onClose?: () => void;
}) {
  const w = useWorkspace();
  const { direct } = workbenchProjects(team.id, w.local.projects);
  const offline = !w.local.runtime.online;
  return (
    <button
      key={direct?.id ?? 'picker'}
      type="button"
      className={`button ${onClose ? 'primary' : 'secondary'} workbench-use-button`}
      aria-haspopup={direct ? undefined : 'dialog'}
      disabled={w.creatingSession || (!!direct && offline)}
      data-tooltip={direct ? `在「${direct.name}」新建会话` : undefined}
      onClick={async () => {
        if (w.creatingSession) return;
        if (!direct) return onChoose();
        if (await w.newSession(direct.id, team.id)) onClose?.();
      }}
    >
      <SquarePen size={15} aria-hidden="true" />
      {direct && offline ? '本机离线' : '新建会话'}
      {direct && <span>· {direct.name}</span>}
    </button>
  );
}

function WorkbenchCard({
  team,
  connections,
  onManage,
  onOpenDetail,
  onUse,
}: {
  team: TeamDef;
  connections: Connections;
  onManage?: (list: TeamMemberList) => void;
  onOpenDetail: () => void;
  onUse: () => void;
}) {
  const Icon = teamIcon(team.id);
  const { skills, tools } = useTeamMembers(team, connections);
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
      <p className="workbench-card-desc">
        <span>示例</span>{workbenchLabels[team.id].example}
      </p>
      <div className="workbench-card-meta">
        <span data-tooltip="包含技能">
          <Lightbulb size={13} aria-hidden="true" />
          {skills.length} 技能
        </span>
        <span data-tooltip="已安装的插件和 MCP 连接">
          <Puzzle size={13} aria-hidden="true" />
          {toolCount(tools.length, connections)} 工具
        </span>
      </div>
      {onManage && (
        <div className="workbench-manage-links">
          <button className="text-button" onClick={() => onManage('skills')}>管理技能</button>
          <button className="text-button" onClick={() => onManage('tools')}>管理工具</button>
        </div>
      )}
      <div className="workbench-card-actions">
        <StartTeamButton team={team} onChoose={onUse} />
        <button
          type="button"
          className="icon-button workbench-more-button"
          aria-label={`查看「${team.name}」介绍`}
          aria-haspopup="dialog"
          data-tooltip="查看介绍"
          onClick={onOpenDetail}
        >
          <Info size={17} aria-hidden="true" />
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
  const { skills, tools } = useTeamMembers(team, connections);
  const w = useWorkspace();
  const ctx = currentCapabilities(w);
  const selected = ctx.team === team.id;
  return (
    <Modal wide title={team.name} onClose={onClose}>
      <div className="workbench-detail">
        <div className="workbench-detail-banner">
          <div className="workbench-card-icon large">
            <Icon size={30} aria-hidden="true" />
          </div>
          <p>{team.description}</p>
        </div>
        {selected && <p className="team-hint">当前会话已选用</p>}
        {team.id === contentCreationTeam.id && (
          <p className="team-hint">启用「视频素材搜索」和「视频素材检索与选段」即可搜片。图片、语音和视频生成通过 LightMao 官方后台统一计费。</p>
        )}

        <section className="workbench-detail-section">
          <div className="workbench-detail-heading">
            <h4>技能</h4>
            <span>{skills.length} 项</span>
          </div>
          {skills.length ? (
            <div className="workbench-chip-grid">
              {skills.map((skill) => {
                const state = skillState(skill, ctx);
                const off = !skill.enabled || (selected && !state.active);
                return (
                  <span
                    key={`${skill.origin}-${skill.id}`}
                    className={`wb-chip${off ? ' is-off' : ''}`}
                    data-tooltip={skill.description}
                  >
                    {skill.name}
                    {off && <em>{state.label}</em>}
                  </span>
                );
              })}
            </div>
          ) : (
            <p className="workbench-detail-empty">暂无技能</p>
          )}
        </section>

        <section className="workbench-detail-section">
          <div className="workbench-detail-heading">
            <h4>工具</h4>
            <span>{toolCount(tools.length, connections)} 项</span>
          </div>
          {tools.length > 0 && (
            <div className="workbench-chip-grid">
              {tools.map((entry) => {
                const state = entry.kind === 'mcp'
                  ? mcpState(entry.plugin, ctx)
                  : builtinState(entry.plugin, ctx, w.cloud.features, team.id);
                const off = !entry.plugin.enabled || (entry.kind === 'plugins' && entry.plugin.available === false)
                  || 'backendUnavailable' in state || (selected && !state.active);
                return (
                  <span key={entry.kind + ':' + entry.plugin.id} className={`wb-chip${off ? ' is-off' : ''}`}>
                    {entry.plugin.name}
                    {entry.kind === 'mcp' && <em>MCP</em>}
                    {off && <em>{state.label}</em>}
                  </span>
                );
              })}
            </div>
          )}
          {connections.state === 'loading' ? (
            <p className="expert-members-loading" role="status">
              <Spinner /> 正在读取外部工具…
            </p>
          ) : connections.state === 'error' ? (
            <div className="expert-members-error" role="status">
              外部工具暂时无法读取。
              <button type="button" className="text-button" onClick={onRetry}>重试</button>
            </div>
          ) : !tools.length && (
            <p className="workbench-detail-empty">暂无已安装的工具</p>
          )}
        </section>

        <div className="workbench-detail-footer">
          <div className="workbench-manage-links">
            <button type="button" className="button secondary small-button" onClick={() => onManage('skills')}>
              管理技能
            </button>
            <button type="button" className="button secondary small-button" onClick={() => onManage('tools')}>
              管理工具
            </button>
          </div>
          <StartTeamButton team={team} onChoose={onUse} onClose={onClose} />
        </div>
      </div>
    </Modal>
  );
}

function UseTeamModal({ team, onClose }: { team: TeamDef; onClose: () => void }) {
  const w = useWorkspace();
  const { choices: projects, compatible: compatibleProjects } = useMemo(
    () => workbenchProjects(team.id, w.local.projects), [team.id, w.local.projects],
  );
  const [selectedId, setSelectedId] = useState(() =>
    (compatibleProjects.find(choice => choice.project.id === w.session?.projectId)
      ?? compatibleProjects[0])?.project.id,
  );
  const selected = compatibleProjects.find(choice => choice.project.id === selectedId);

  const confirm = async () => {
    if (!selected || w.creatingSession || !w.local.runtime.online) return;
    if (await w.newSession(selected.project.id, team.id)) onClose();
  };

  const goCreate = () => {
    onClose();
    w.setPage('projects');
  };

  return (
    <Modal title={team.name} onClose={onClose}>
      <div className="use-team-modal">
        {projects.length === 0 ? (
          <div className="use-team-empty">
            <p>暂无可用项目</p>
            <button type="button" className="button primary" onClick={goCreate}>
              创建项目
            </button>
          </div>
        ) : compatibleProjects.length === 0 ? (
          <div className="use-team-empty">
            <p>
              没有与此工作台匹配的项目
            </p>
            <button type="button" className="button primary" onClick={goCreate}>
              创建项目
            </button>
          </div>
        ) : (
          <>
            <strong>选择项目</strong>
            <ul className="use-team-projects" role="radiogroup" aria-label="选择项目">
              {projects.map(({ project, compatible }) => {
                const active = selected?.project.id === project.id;
                const details = [
                  project.engine !== '通用' && projectEngineLabel(project.engine),
                  project.access === 'read' && '只读',
                ].filter(Boolean).join(' · ');
                return (
                  <li key={project.id}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={!compatible}
                      className={`use-team-project${active ? ' selected' : ''}${compatible ? '' : ' incompatible'}`}
                      onClick={() => setSelectedId(project.id)}
                      data-tooltip={compatible ? project.name : '该项目引擎与工作台不匹配'}
                    >
                      <span className="use-team-radio" aria-hidden="true" />
                      <span className="use-team-project-info">
                        <strong>{project.name}</strong>
                        {details && <small>{details}</small>}
                      </span>
                      {!compatible && <span className="use-team-badge">引擎不匹配</span>}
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
                disabled={!selected || w.creatingSession || !w.local.runtime.online}
                onClick={confirm}
              >
                {!w.local.runtime.online ? '本机离线' : w.creatingSession ? '正在创建…' : '新建会话'}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
