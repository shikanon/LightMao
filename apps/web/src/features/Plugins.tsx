import { useCallback, useState } from 'react';
import {
  Eye,
  FilePenLine,
  Film,
  FolderCode,
  Gamepad2,
  Image,
  Music,
  Puzzle,
  ScanLine,
  Search,
  Shapes,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { patch } from '../api';
import { ToolTabs } from '../components/ToolTabs';
import { Empty, Modal, SearchBox, Spinner, Status } from '../components/UI';
import { useWorkspace } from '../context';
import type { Plugin } from '../../../../packages/shared/types';
import {
  builtinPluginToolsByScope,
  expertTeamById,
  gameProductionTeams,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import {
  CapabilityScopeBadge,
  CapabilityScopeFilter,
  expertScope,
  globalScope,
  type ScopeFilter,
} from './CapabilityScopeDisplay';
import { CapabilityCard, CapabilityGroups, CapabilitySettingRow, enabledFirst, globalEnablementHint } from './CapabilityCard';
import { McpPlugins } from './McpPlugins';

const icons: Record<string, LucideIcon> = {
  Eye,
  FilePenLine,
  Film,
  FolderCode,
  Gamepad2,
  Image,
  Music,
  ScanLine,
  Shapes,
  Users,
};
const sources = [
  { id: 'builtin', label: '内置插件' },
  { id: 'mcp', label: 'MCP 连接' },
] as const;
const filters = [
  { id: 'all', label: '全部' },
  { id: 'installed', label: '已安装' },
] as const;

function pluginGroup(category: string) {
  if (category === '素材生成' || category === '素材工具') return '素材制作';
  if (category === '质量检查') return '运行与验证';
  return category;
}

function builtinEnabled(plugin: Plugin) {
  return plugin.available !== false && plugin.installed && plugin.enabled;
}

function BuiltinStatus({ plugin }: { plugin: Plugin }) {
  return (
    <Status
      tone={plugin.available === false ? 'orange' : builtinEnabled(plugin) ? 'green' : 'neutral'}
    >
      {plugin.available === false
        ? '已下架'
        : !plugin.installed
          ? '未安装'
          : plugin.enabled
            ? '已启用'
            : '已停用'}
    </Status>
  );
}

export function Plugins({ teamMembers, teamId }: { teamMembers?: 'builtin' | 'mcp'; teamId?: ExpertTeamId }) {
  const w = useWorkspace();
  const [source, setSource] = useState<(typeof sources)[number]['id']>(teamMembers ?? 'builtin');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>(
    teamMembers === 'builtin' ? 'expert-team' : 'all',
  );
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<(typeof filters)[number]['id']>('all');
  const [detailId, setDetailId] = useState<string>();
  const [pending, setPending] = useState('');
  const close = useCallback(() => setDetailId(undefined), []);
  const plugins = w.cloud.plugins.map((plugin) => ({
    plugin,
    ...builtinPluginToolsByScope(plugin, teamMembers === 'builtin' ? teamId : undefined),
  }));
  const detail = plugins.find(({ plugin }) => plugin.id === detailId);
  const scoped = plugins.filter(
    ({ global, expertTeam }) =>
      scopeFilter === 'all' ||
      (scopeFilter === 'global' ? global.length > 0 : expertTeam.length > 0),
  );
  const counts = {
    all: scoped.length,
    installed: scoped.filter(({ plugin }) => plugin.installed).length,
  };
  const needle = query.trim().toLowerCase();
  const visible = enabledFirst(
    scoped.filter(
      ({ plugin: p, global, expertTeam }) =>
        (filter === 'all' || p.installed) &&
        `${p.name} ${p.description} ${p.category} ${pluginGroup(p.category)} ${p.id} ${global.length ? '全局' : ''} ${expertTeam.length ? '游戏制作专家团' : ''}`
          .toLowerCase()
          .includes(needle),
    ),
    ({ plugin }) => builtinEnabled(plugin),
  );

  async function update(p: Plugin, change: { installed?: boolean; enabled?: boolean }) {
    setPending(p.id);
    try {
      const result = await w.perform(
        async () => {
          await patch(`/api/plugins/${p.id}`, change);
          await w.refresh();
          return true;
        },
        change.installed === false
          ? '插件已卸载'
          : change.installed
            ? '插件已安装并全局启用'
            : change.enabled
              ? '插件已全局启用'
              : '插件已全局停用',
      );
      if (result && filter === 'installed' && change.installed === false) close();
    } finally {
      setPending('');
    }
  }

  return (
    <div className="page-scroll">
      <div className="page-content tools-page">
        <ToolTabs
          label="插件来源"
          items={sources}
          selected={source}
          onSelect={setSource}
          variant="segment"
        >
          {source === 'mcp' ? (
            <McpPlugins teamId={teamMembers === 'mcp' ? teamId : undefined} />
          ) : (
            <>
              <div className="catalog-toolbar">
                <div className="catalog-filters" role="group" aria-label="按安装状态筛选">
                  {filters.map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={filter === id}
                      onClick={() => setFilter(id)}
                    >
                      {label}
                      <span>{counts[id]}</span>
                    </button>
                  ))}
                </div>
                <div className="capability-list-controls">
                  <CapabilityScopeFilter value={scopeFilter} onChange={setScopeFilter} builtin />
                  <SearchBox value={query} onChange={setQuery} placeholder="搜索插件…" />
                </div>
              </div>
              {visible.length ? (
                <CapabilityGroups
                  key={needle}
                  items={visible}
                  order={['游戏引擎', '开发工具', '素材制作', '运行与验证']}
                  category={({ plugin }) => pluginGroup(plugin.category)}
                >
                  {({ plugin }) => (
                    <CapabilityCard
                      key={plugin.id}
                      name={plugin.name}
                      description={plugin.description}
                      icon={icons[plugin.icon] || Puzzle}
                      color={plugin.color}
                      status={<BuiltinStatus plugin={plugin} />}
                      onConfigure={() => setDetailId(plugin.id)}
                    />
                  )}
                </CapabilityGroups>
              ) : (
                <Empty
                  icon={needle ? <Search size={23} /> : <Puzzle size={23} />}
                  title={
                    needle || scopeFilter !== 'all'
                      ? '没有匹配的插件'
                      : filter === 'installed'
                        ? '还没有安装插件'
                        : '暂无内置插件'
                  }
                  action={
                    needle || filter === 'installed' || scopeFilter !== 'all' ? (
                      <button
                        className="button secondary"
                        onClick={() => {
                          setQuery('');
                          setFilter('all');
                          setScopeFilter('all');
                        }}
                      >
                        查看全部
                      </button>
                    ) : undefined
                  }
                />
              )}
            </>
          )}
        </ToolTabs>
      </div>
      {detail && (
        <Modal
          title={`配置 · ${detail.plugin.name}`}
          description={`${detail.plugin.category} · ${detail.plugin.publisher} · v${detail.plugin.version}`}
          onClose={close}
        >
          <p className="detail-description">{detail.plugin.description}</p>
          <CapabilitySettingRow label="全局启停" description={globalEnablementHint}>
            <BuiltinStatus plugin={detail.plugin} />
            {detail.plugin.available !== false && (
              <button
                type="button"
                className="button secondary small-button"
                disabled={!!pending}
                onClick={() =>
                  void update(
                    detail.plugin,
                    detail.plugin.installed
                      ? { enabled: !detail.plugin.enabled }
                      : { installed: true, enabled: true },
                  )
                }
              >
                {pending === detail.plugin.id && <Spinner />}
                {!detail.plugin.installed
                  ? '安装并全局启用'
                  : detail.plugin.enabled ? '全局停用' : '全局启用'}
              </button>
            )}
          </CapabilitySettingRow>
          <h3>{detail.plugin.installed ? '安装范围与工具' : '安装后的范围与工具'}</h3>
          <div className="plugin-scope-groups">
            {[
              {
                scope: globalScope,
                tools: detail.global,
                hint: '插件启用后，主 Agent 可在所有项目中发现。',
              },
              ...(teamMembers === 'builtin' && teamId ? [expertTeamById(teamId)!] : gameProductionTeams)
                .map((team) => ({
                  scope: expertScope(team.id),
                  tools: builtinPluginToolsByScope(detail.plugin, team.id).expertTeam,
                  hint: '插件启用后，选用该专家团时主 Agent 才能发现。',
                })),
            ]
              .filter(({ tools }) => tools.length)
              .map(({ scope, tools, hint }) => (
                <div key={scope.kind === 'expert-team' ? scope.expertTeamId : scope.kind}>
                  <CapabilityScopeBadge scope={scope} />
                  <p>{hint}</p>
                  <div className="code-tags">
                    {tools.map((tool) => (
                      <code key={tool}>{tool}</code>
                    ))}
                  </div>
                </div>
              ))}
          </div>
          <details className="capability-config-details">
            <summary>查看插件权限</summary>
            <ul className="permission-list">
              {detail.plugin.capabilities.map((permission) => (
                <li key={permission}>
                  <ShieldCheck size={16} aria-hidden="true" />
                  {permission}
                </li>
              ))}
            </ul>
            <p className="form-hint">
              {detail.plugin.id === 'godot'
                ? '还需在「运行与验证」中为具体项目授权本机 Godot。'
                : '内置工具仅在已授权项目目录内工作。'}
            </p>
          </details>
          <footer>
            {detail.plugin.installed && detail.plugin.available !== false && (
              <button
                className="button danger-quiet"
                disabled={!!pending}
                onClick={() => void update(detail.plugin, { installed: false })}
              >
                卸载插件
              </button>
            )}
            <button className="button secondary" onClick={close}>
              关闭
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
