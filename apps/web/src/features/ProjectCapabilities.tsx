import { useEffect, useState, type ReactNode } from 'react';
import { Lightbulb, Plug, Puzzle, Search } from 'lucide-react';
import { api, patch } from '../api';
import { ToolTabs } from '../components/ToolTabs';
import { Empty, SearchBox, Spinner, Status } from '../components/UI';
import { useWorkspace } from '../context';
import {
  builtinPluginToolsByScope,
  capabilityInScope,
  capabilityPaused,
  gameProductionTeamForEngine,
  mcpScope,
  skillInScope,
  skillScope,
  type ProjectCapabilityKind,
  type ProjectCapabilityPauses,
} from '../../../../packages/shared/expert-teams';
import type { McpPlugin, Project } from '../../../../packages/shared/types';
import { CapabilityScopeBadge, expertScope, globalScope } from './CapabilityScopeDisplay';
import { McpConnectionStatus } from './McpConnectionStatus';
import './project-capabilities.css';

const categories = [
  { id: 'skills', label: '技能', icon: Lightbulb },
  { id: 'plugins', label: '内置插件', icon: Puzzle },
  { id: 'mcp', label: '外部插件（MCP）', icon: Plug },
] as const;

type Entry = {
  id: string;
  name: string;
  source: ReactNode;
  enabled: boolean;
  unavailable?: ReactNode;
};

export function ProjectCapabilityControls({ project }: { project: Project }) {
  const w = useWorkspace();
  const [kind, setKind] = useState<ProjectCapabilityKind>('skills');
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState('');
  const [mcp, setMcp] = useState<McpPlugin[]>();
  const [mcpError, setMcpError] = useState('');
  const [retry, setRetry] = useState(0);
  const path = `/local/projects/${encodeURIComponent(project.id)}/capabilities`;
  const pauses = project.capabilityPauses;
  const teamId = project.expertTeamId ?? gameProductionTeamForEngine(project.engine)?.id ?? null;

  useEffect(() => {
    let active = true;
    setMcpError('');
    void api<McpPlugin[]>(`/local/mcp-plugins?projectId=${encodeURIComponent(project.id)}`)
      .then((result) => {
        if (active) setMcp(result);
      })
      .catch((error) => {
        if (active) setMcpError(error.message);
      });
    return () => {
      active = false;
    };
  }, [project.id, retry]);

  const badge = (scope: ReturnType<typeof skillScope>) => (
    <CapabilityScopeBadge scope={scope} projects={w.local.projects} />
  );
  const entries: Entry[] =
    kind === 'skills'
      ? w.skills.flatMap((skill) => {
          const scope = skillScope(skill);
          if (!skillInScope(skill, project.id, teamId)) return [];
          return [{ id: skill.id, name: skill.name, enabled: skill.enabled,
            source: badge(scope.kind === 'expert-team' && teamId ? expertScope(teamId) : scope) }];
        })
      : kind === 'plugins'
        ? w.cloud.plugins
            .filter((plugin) => plugin.installed)
            .flatMap((plugin) => {
              const { global, expertTeam } = builtinPluginToolsByScope(plugin, teamId ?? undefined);
              if (!global.length && (!teamId || !expertTeam.length)) return [];
              return [{
                id: plugin.id,
                name: plugin.name,
                enabled: plugin.enabled && plugin.available !== false,
                unavailable: plugin.available === false ? <Status>已下架</Status> : undefined,
                source: (
                  <>
                    {global.length > 0 && badge(globalScope)}
                    {teamId && expertTeam.length > 0 && badge(expertScope(teamId))}
                  </>
                ),
              }];
            })
        : (mcp ?? []).flatMap((plugin) => {
            const scope = mcpScope(plugin);
            if (!capabilityInScope(scope, project.id, teamId)) return [];
            return [{
              id: plugin.id,
              name: plugin.name,
              enabled: plugin.enabled,
              source: badge(scope),
              unavailable: <McpConnectionStatus plugin={plugin} showGlobal />,
            }];
          });
  const needle = query.trim().toLowerCase();
  const visible = entries.filter(({ name }) => name.toLowerCase().includes(needle));
  const category = categories.find((item) => item.id === kind)!;
  const CategoryIcon = category.icon;

  async function change(entry: Entry, paused: boolean) {
    setPending(`${kind}:${entry.id}`);
    try {
      await w.perform(
        async () => {
          await patch<ProjectCapabilityPauses>(path, { kind, capabilityId: entry.id, paused });
          await w.refresh();
        },
        paused ? `已在「${project.name}」停用` : `「${project.name}」已恢复跟随全局`,
      );
    } finally {
      setPending('');
    }
  }

  return (
    <div className="project-capabilities">
      <p className="project-capability-note">
        {kind === 'mcp'
          ? '仅影响本项目。停用后会拦截尚未发出的工具调用，已发出的请求无法撤回。'
          : '仅影响本项目，普通会话和工作台都遵循此设置。'}
      </p>
      <ToolTabs
        label="项目能力类型"
        items={categories}
        selected={kind}
        onSelect={(next) => {
          setKind(next);
          setQuery('');
        }}
        variant="segment"
      >
        <div className="project-capability-search">
          <SearchBox value={query} onChange={setQuery} placeholder={`搜索${category.label}…`} />
          <span>{visible.length} 项</span>
        </div>
        {kind === 'mcp' && mcpError ? (
          <div className="project-capability-feedback" role="alert">
            <p>无法读取 MCP 连接：{mcpError}</p>
            <button className="button secondary small-button" onClick={() => setRetry(retry + 1)}>
              重试
            </button>
          </div>
        ) : kind === 'mcp' && !mcp ? (
          <p className="project-capability-feedback" role="status">
            <Spinner /> 正在读取 MCP 连接…
          </p>
        ) : !visible.length ? (
          <Empty
            icon={needle ? <Search size={22} /> : <CategoryIcon size={22} />}
            title={
              needle ? '没有搜索结果' : kind === 'mcp' ? '暂无 MCP 连接' : `暂无${category.label}`
            }
            description={
              needle
                ? '试试其他名称。'
                : kind === 'skills'
                  ? '可在侧栏「技能」中安装或导入。'
                  : '可在侧栏「插件」中管理。'
            }
          />
        ) : (
          <ul className="project-capability-list" aria-label={`项目${category.label}`}>
            {visible.map((entry) => {
              const paused = capabilityPaused(pauses, kind, entry.id);
              const busy = pending === `${kind}:${entry.id}`;
              const action = paused ? '恢复跟随全局' : '在此项目停用';
              return (
                <li className="project-capability-item" key={entry.id}>
                  <div className="project-capability-identity">
                    <strong>{entry.name}</strong>
                    <div className="project-capability-badges">{entry.source}</div>
                  </div>
                  <div className="project-capability-controls">
                    {paused ? (
                      <Status tone="orange">项目已停用</Status>
                    ) : entry.enabled ? (
                      <Status>跟随全局</Status>
                    ) : (
                      (entry.unavailable ?? <Status>全局已停用</Status>)
                    )}
                    {(paused || entry.enabled) && (
                      <button
                        type="button"
                        className="button secondary small-button"
                        aria-label={`${action}：${entry.name}`}
                        aria-disabled={!!pending}
                        onClick={() => {
                          if (!pending) void change(entry, !paused);
                        }}
                      >
                        {busy && <Spinner />}
                        {paused ? '跟随全局' : '停用'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </ToolTabs>
    </div>
  );
}
