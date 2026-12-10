import { useEffect, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, Gamepad2, Lightbulb, Plug, Puzzle } from 'lucide-react';
import {
  builtinPluginToolsByScope,
  bundledGameSkill,
  gameExpertTeam,
  gameProductionTeams,
  mcpScope,
  skillInScope,
  skillScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import type { McpPlugin } from '../../../../packages/shared/types';
import { api } from '../api';
import { Spinner, Status } from '../components/UI';
import { useWorkspace } from '../context';
import { McpConnectionStatus } from './McpConnectionStatus';

export type TeamMemberList = 'skills' | 'builtin' | 'mcp';

function TeamMembers({
  icon,
  title,
  count,
  action,
  onManage,
  children,
}: {
  icon: ReactNode;
  title: string;
  count: string;
  action: string;
  onManage: () => void;
  children: ReactNode;
}) {
  return (
    <details className="expert-team-members">
      <summary>
        <span>
          {icon}
          {title}
        </span>
        <span>
          {count}
          <ChevronDown size={15} aria-hidden="true" />
        </span>
      </summary>
      <div className="expert-team-member-body">
        {children}
        <button type="button" className="button secondary small-button" onClick={onManage}>
          {action} <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>
    </details>
  );
}

function TeamTools({
  name,
  tools,
  state,
  children,
}: {
  name: string;
  tools: string[];
  state: ReactNode;
  children?: ReactNode;
}) {
  const identity = (
    <span className="expert-member-identity">
      <strong>{name}</strong>
      {children}
    </span>
  );
  if (!tools.length)
    return (
      <div className="expert-member-line">
        {identity}
        {state}
      </div>
    );
  return (
    <details className="expert-member-tools">
      <summary className="expert-member-line">
        {identity}
        <span className="expert-member-state">
          {state}
          <ChevronDown size={14} aria-hidden="true" />
        </span>
      </summary>
      <div className="code-tags">
        {tools.map((tool) => (
          <code key={tool}>{tool}</code>
        ))}
      </div>
    </details>
  );
}

type Connections = { state: 'loading' | 'error' } | { state: 'loaded'; items: McpPlugin[] };

export function ExpertTeams({ onManage }: { onManage: (members: TeamMemberList, team: ExpertTeamId) => void }) {
  const w = useWorkspace();
  const [connections, setConnections] = useState<Connections>({ state: 'loading' });
  const [retry, setRetry] = useState(0);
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
  return (
    <div className="page-scroll">
      <div className="page-content tools-page">
        <header className="tools-heading">
          <h1>专家团</h1>
          <p>游戏制作按技术路线组织。通用会话只在选用专家团后才会加载对应的游戏能力。</p>
        </header>
        <div className="expert-team-list">
          {[...gameProductionTeams, ...(showLegacy ? [gameExpertTeam] : [])].map((team) => (
            <ExpertTeamCard key={team.id} team={team} connections={connections}
              onRetry={() => setRetry((value) => value + 1)}
              onManage={(list) => onManage(list, team.id)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function ExpertTeamCard({ team, connections, onRetry, onManage }: {
  team: { id: ExpertTeamId; name: string; description: string };
  connections: Connections;
  onRetry: () => void;
  onManage: (members: TeamMemberList) => void;
}) {
  const w = useWorkspace();
  const skills = w.skills.filter((skill) => {
    const scope = skillScope(skill);
    return scope.kind === 'expert-team' && skillInScope(skill, '', team.id);
  });
  const builtins = w.cloud.plugins
    .map((plugin) => ({
      plugin,
      ...builtinPluginToolsByScope(plugin, team.id),
    }))
    .filter(({ expertTeam }) => expertTeam.length);
  const enabledBuiltins = builtins.filter(
    ({ plugin }) => plugin.available !== false && plugin.installed && plugin.enabled,
  );
  const mcp = connections.state === 'loaded' ? connections.items.filter((plugin) => {
    const scope = mcpScope(plugin);
    return scope.kind === 'expert-team' && scope.expertTeamId === team.id;
  }) : [];

  return (
        <article className="expert-team-card" aria-labelledby={`${team.id}-team-name`}>
          <header>
            <div className="expert-team-icon">
              <Gamepad2 size={24} aria-hidden="true" />
            </div>
            <div>
              <p>内置专家团</p>
              <h2 id={`${team.id}-team-name`}>{team.name}</h2>
              <span>{team.description}</span>
            </div>
          </header>
          <div className="expert-team-usage">
            <strong>如何启用团内能力</strong>
            <p>
              在匹配引擎的项目中，在输入框选用该团，或设为项目默认值。主 Agent 随后可发现团内已启用的技能和工具，MCP
              仍需授权。
            </p>
            <button type="button" className="text-button" onClick={() => w.setPage('projects')}>
              管理项目默认值 <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </div>
          <TeamMembers
            icon={<Lightbulb size={17} aria-hidden="true" />}
            title="技能"
            count={`${skills.length} 项 · ${skills.filter((skill) => skill.enabled).length} 项已启用`}
            action="管理团内技能"
            onManage={() => onManage('skills')}
          >
            {skills.length ? (
              <ul className="expert-member-list skill-members">
                {skills.map((skill) => (
                  <li className="expert-member-line" key={`${skill.origin}-${skill.id}`}>
                    <span className="expert-member-identity">
                      <strong>{skill.name}</strong>
                      <small>{skill.origin === 'local' ? '本机技能包' : '云端 Markdown'}</small>
                    </span>
                    <Status tone={skill.enabled ? 'green' : 'neutral'}>
                      {skill.enabled ? '已启用' : '已停用'}
                    </Status>
                  </li>
                ))}
              </ul>
            ) : (
              <p>团内还没有技能。可在技能页创建、导入或调整已有技能的安装范围。</p>
            )}
          </TeamMembers>
          <TeamMembers
            icon={<Puzzle size={17} aria-hidden="true" />}
            title="内置工具"
            count={`${builtins.length} 个插件 · ${enabledBuiltins.length} 个已启用`}
            action="管理团内插件"
            onManage={() => onManage('builtin')}
          >
            <p>这里只列出各插件归属本团的工具。展开插件可查看工具清单。</p>
            {builtins.length ? (
              <ul className="expert-member-list">
                {builtins.map(({ plugin, global, expertTeam }) => {
                  const enabled = plugin.available !== false && plugin.installed && plugin.enabled;
                  const label =
                    plugin.available === false
                      ? '已下架'
                      : !plugin.installed
                        ? '未安装'
                        : enabled
                          ? '已启用'
                          : '已停用';
                  return (
                    <li key={plugin.id}>
                      <TeamTools
                        name={plugin.name}
                        tools={expertTeam}
                        state={
                          <Status
                            tone={
                              enabled ? 'green' : plugin.available === false ? 'orange' : 'neutral'
                            }
                          >
                            {label}
                          </Status>
                        }
                      >
                        <small>
                          {expertTeam.length} 个团内工具{global.length > 0 ? ' · 另有全局工具' : ''}
                        </small>
                      </TeamTools>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p>暂无内置工具。</p>
            )}
          </TeamMembers>
          <TeamMembers
            icon={<Plug size={17} aria-hidden="true" />}
            title="MCP 连接"
            count={
              connections.state === 'loading'
                ? '正在读取'
                : connections.state === 'error'
                  ? '读取失败'
                  : `${mcp.length} 个连接 · ${mcp.filter((plugin) => plugin.enabled).length} 个已启用`
            }
            action="管理团内 MCP"
            onManage={() => onManage('mcp')}
          >
            {connections.state === 'loading' ? (
              <p className="expert-members-loading" role="status">
                <Spinner />
                正在读取团内连接…
              </p>
            ) : connections.state === 'error' ? (
              <div className="expert-members-error" role="status">
                团内连接暂时无法读取。
                <button
                  type="button"
                  className="text-button"
                  onClick={onRetry}
                >
                  重试
                </button>
              </div>
            ) : mcp.length ? (
              <ul className="expert-member-list">
                {mcp.map((plugin) => (
                  <li key={plugin.id}>
                    <TeamTools
                      name={plugin.name}
                      tools={plugin.approvedTools}
                      state={<McpConnectionStatus plugin={plugin} />}
                    >
                      <small>{plugin.approvedTools.length} 个工具已授权</small>
                    </TeamTools>
                  </li>
                ))}
              </ul>
            ) : (
              <p>尚无团内连接。添加或编辑 MCP 连接时，将安装范围设为该专家团即可加入。</p>
            )}
          </TeamMembers>
        </article>
  );
}
