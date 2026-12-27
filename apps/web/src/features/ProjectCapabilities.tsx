import { contentCreationTeam, contentPlugin } from '../../../../packages/shared/content-creation';
import { useEffect, useState, type ReactNode } from 'react';
import { Lightbulb, Puzzle, Search } from 'lucide-react';
import { api, patch } from '../api';
import { ToolTabs } from '../components/ToolTabs';
import { Empty, SearchBox, Spinner, Status } from '../components/UI';
import { capabilityContext, pluginDisplay, pluginSearchAlias } from './capability-state';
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
  { id: 'tools', label: '工具', icon: Puzzle },
] as const;

type Entry = {
  kind: ProjectCapabilityKind;
  id: string;
  name: string;
  searchAlias?: string;
  source: ReactNode;
  enabled: boolean;
  unavailable?: ReactNode;
};

export function ProjectCapabilityControls({ project }: { project: Project }) {
  const w = useWorkspace();
  const [kind, setKind] = useState<(typeof categories)[number]['id']>('skills');
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState('');
  const [mcp, setMcp] = useState<McpPlugin[]>();
  const [mcpError, setMcpError] = useState('');
  const [retry, setRetry] = useState(0);
  const path = `/local/projects/${encodeURIComponent(project.id)}/capabilities`;
  const pauses = project.capabilityPauses;
  const teamId = capabilityContext(project, w.session).team ?? gameProductionTeamForEngine(project.engine)?.id ?? null;

  useEffect(() => {
    let active = true;
    setMcpError('');
    setMcp(undefined);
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
  // A project can pause an extension before using its compatible workbench.
  // The two tool sources share a list, but have independent server permissions.
  const entries: Entry[] = [];
  if (kind === 'skills') {
    for (const skill of w.skills) {
      if (!skillInScope(skill, project.id, teamId)) continue;
      const scope = skillScope(skill);
      entries.push({
        kind: 'skills',
        id: skill.id,
        name: skill.name,
        enabled: skill.enabled,
        source: badge(scope.kind === 'expert-team' && teamId ? expertScope(teamId) : scope),
      });
    }
  } else {
    for (const plugin of w.cloud.plugins) {
      if (!plugin.installed) continue;
      const { global, expertTeam } = builtinPluginToolsByScope(plugin, teamId ?? undefined);
      if (!global.length && (!teamId || !expertTeam.length)) continue;
      const display = pluginDisplay(teamId === contentCreationTeam.id ? contentPlugin(plugin) : plugin);
      entries.push({
        kind: 'plugins',
        id: plugin.id,
        name: display.name,
        searchAlias: pluginSearchAlias(plugin.id),
        enabled: plugin.enabled && plugin.available !== false,
        unavailable: plugin.available === false ? <Status>已下架</Status> : undefined,
        source: (
          <>
            {global.length > 0 && badge(globalScope)}
            {teamId && expertTeam.length > 0 && badge(expertScope(teamId))}
          </>
        ),
      });
    }
    for (const plugin of mcp ?? []) {
      const scope = mcpScope(plugin);
      if (!capabilityInScope(scope, project.id, teamId)) continue;
      entries.push({
        kind: 'mcp',
        id: plugin.id,
        name: plugin.name,
        searchAlias: 'MCP',
        enabled: plugin.enabled,
        source: (
          <>
            <Status>MCP</Status>
            {badge(scope)}
          </>
        ),
        unavailable: <McpConnectionStatus plugin={plugin} showGlobal />,
      });
    }
  }
  const needle = query.trim().toLowerCase();
  const visible = entries.filter((entry) =>
    `${entry.name} ${entry.searchAlias ?? ''}`.toLowerCase().includes(needle),
  );
  const category = categories.find((item) => item.id === kind)!;
  const CategoryIcon = category.icon;

  async function change(entry: Entry, paused: boolean) {
    setPending(`${entry.kind}:${entry.id}`);
    try {
      await w.perform(
        async () => {
          await patch<ProjectCapabilityPauses>(path, {
            kind: entry.kind,
            capabilityId: entry.id,
            paused,
          });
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
        仅影响本项目。工作台专属能力需选用对应工作台才生效。
        {kind === 'tools' && '停用无法撤回已发出的请求。'}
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
        {kind === 'tools' && mcpError ? (
          <div className="project-capability-feedback" role="alert">
            <p>无法读取 MCP 连接：{mcpError}</p>
            <button className="button secondary small-button" onClick={() => setRetry(retry + 1)}>
              重试
            </button>
          </div>
        ) : kind === 'tools' && !mcp ? (
          <p className="project-capability-feedback" role="status">
            <Spinner /> 正在读取 MCP 连接…
          </p>
        ) : null}
        {!visible.length ? (
          kind === 'tools' && !mcp ? null : (
            <Empty
              icon={needle ? <Search size={22} /> : <CategoryIcon size={22} />}
              title={needle ? '没有搜索结果' : `暂无${category.label}`}
              description={
                needle
                  ? '试试其他名称。'
                  : kind === 'skills'
                    ? '可在「工具 → 技能」中安装或导入。'
                    : '可在「工具 → 插件」中管理。'
              }
            />
          )
        ) : (
          <ul className="project-capability-list" aria-label={`项目${category.label}`}>
            {visible.map((entry) => {
              const paused = capabilityPaused(pauses, entry.kind, entry.id);
              const busy = pending === `${entry.kind}:${entry.id}`;
              const action = paused ? '恢复跟随全局' : '在此项目停用';
              return (
                <li className="project-capability-item" key={`${entry.kind}:${entry.id}`}>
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
