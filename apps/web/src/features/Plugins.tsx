import { contentCreationTeam, contentPlugin } from '../../../../packages/shared/content-creation';
import { isPermanentPlugin } from '../../../../packages/shared/builtin-plugins';
import { useCallback, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { patch } from '../api';
import { ToolTabs } from '../components/ToolTabs';
import { Empty, Modal, SearchBox, Spinner, Status, Toggle } from '../components/UI';
import { useWorkspace } from '../context';
import type { Plugin } from '../../../../packages/shared/types';
import {
  builtinPluginToolsByScope,
  expertTeamById,
  pluginsInExpertScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import { CapabilityScopeBadge, expertScope, globalScope } from './CapabilityScopeDisplay';
import {
  builtinState,
  currentCapabilities,
  pluginDisplay,
  pluginSearchAlias,
  pluginBlockReason,
  teamRange,
} from './capability-state';
import {
  CapabilityContextNote,
  CapabilityStatus,
  CapabilityCard,
  CapabilityGroups,
  CapabilitySettingRow,
  enabledFirst,
} from './CapabilityCard';
import { McpPlugins } from './McpPlugins';

const sources = [
  { id: 'builtin', label: '内置插件' },
  { id: 'mcp', label: '外部插件（MCP）' },
] as const;

function pluginGroup(category: string) {
  if (category === '素材生成' || category === '素材工具') return '素材制作';
  if (category === '运行与验证') return '质量检查';
  return category;
}

export function Plugins({ teamId }: { teamId?: ExpertTeamId }) {
  const w = useWorkspace();
  const ctx = currentCapabilities(w);
  const fullAccess = w.cloud.permissions?.mode === 'full';
  const [source, setSource] = useState<(typeof sources)[number]['id']>('builtin');
  const search = useRef<HTMLInputElement>(null);
  const project = w.local.projects.find((p) => p.id === ctx.projectId);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [detailId, setDetailId] = useState<string>();
  const [pending, setPending] = useState('');
  const close = useCallback(() => setDetailId(undefined), []);
  const computer = w.local.runtime.computer;
  const browserNames = computer?.browsers
    .map((b) => (b === 'msedge' ? 'Edge' : 'Chrome'))
    .join('、');
  const computerHint =
    computer === undefined
      ? '当前客户端未报告电脑操作能力。'
      : !computer
        ? '当前客户端没有电脑操作宿主，请使用桌面端。'
        : (computer.nativeWindows ? '支持 Mac 应用窗口。' : '仅支持独立网页，不能接管已有窗口。') +
          (browserNames
            ? '已检测到 ' + browserNames + '，不共享登录状态。'
            : '未检测到 Edge 或 Chrome。');
  const catalog = (
    teamId === contentCreationTeam.id
      ? w.cloud.plugins.map(contentPlugin)
      : teamId
        ? w.cloud.plugins
        : pluginsInExpertScope(w.cloud.plugins, null)
  ).map(pluginDisplay).map((plugin) => ({
    plugin:
      plugin.id === 'frontend-engine' && !teamId
        ? { ...plugin, category: '开发工具' }
        : plugin.id !== 'computer-use'
          ? plugin
          : {
              ...plugin,
              description: computerHint + ' 仅限已授权的普通交互会话。',
              capabilities: computer?.nativeWindows
                ? plugin.capabilities
                : [
                    computerHint,
                    ...(browserNames ? ['读取网页控件和截图，点击、填写、滚动与下载文件'] : []),
                  ],
            },
    ...builtinPluginToolsByScope(plugin, teamId),
    state: builtinState(plugin, ctx, w.cloud.features, teamId),
  }));
  const plugins = catalog.map((entry) => ({
    ...entry,
    block: entry.state.active
      ? pluginBlockReason(entry.plugin, project, w.local.runtime, catalog, fullAccess)
      : undefined,
  }));
  const detail = plugins.find(({ plugin }) => plugin.id === detailId);
  const permanent = detail && isPermanentPlugin(detail.plugin.id);
  const block = detail?.block;
  const scoped = plugins.filter(({ expertTeam }) => !teamId || expertTeam.length > 0);
  const installed = scoped.filter(({ plugin }) => plugin.installed).length;
  const needle = query.trim().toLowerCase();
  const visible = enabledFirst(
    scoped.filter(
      ({ plugin: p, global }) =>
        (filter === 'all' || p.installed === (filter === 'installed')) &&
        `${p.name} ${pluginSearchAlias(p.id)} ${p.description} ${p.category} ${pluginGroup(p.category)} ${p.id} ${global.length ? '全局' : ''} ${teamId ? expertTeamById(teamId)?.name : ''}`
          .toLowerCase()
          .includes(needle),
    ),
    ({ state }) => state.active,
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
        fullAccess && (change.enabled === false || change.installed === false)
          ? (change.installed === false ? '插件已卸载' : '插件已全局停用') +
              '，工具权限已切换为「按插件配置」'
          : change.installed === false
            ? '插件已卸载'
            : change.installed
              ? '插件已安装，按适用范围生效'
              : change.enabled
                ? '插件已允许按范围使用'
                : '插件已全局停用',
      );
      if (result && filter !== 'all' && change.installed !== undefined) close();
    } finally {
      setPending('');
    }
  }

  return (
    <div className="page-scroll">
      <div className="page-content tools-page plugins-page">
        <ToolTabs
          label="插件来源"
          items={sources}
          selected={source}
          onSelect={setSource}
          toolbar={
            source === 'builtin' && (
              <div className="catalog-toolbar">
                <select
                  className="capability-scope-filter"
                  aria-label="按安装状态筛选"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                >
                  <option value="all">全部插件 {scoped.length}</option>
                  <option value="installed">已安装 {installed}</option>
                  <option value="uninstalled">未安装 {scoped.length - installed}</option>
                </select>
                <SearchBox
                  inputRef={search}
                  value={query}
                  onChange={setQuery}
                  placeholder="搜索插件…"
                />
              </div>
            )
          }
        >
          {source === 'mcp' ? (
            <McpPlugins teamId={teamId} />
          ) : (
            <>
              <CapabilityContextNote team={ctx.team} filter={teamId} />
              <span role="status" className="sr-only">
                共 {visible.length} 个插件
              </span>
              {visible.length ? (
                <CapabilityGroups
                  key={[needle, teamId, filter].join(':')}
                  items={visible}
                  order={['官方内置', '游戏引擎', '开发工具', '素材制作', '质量检查']}
                  category={({ plugin }) => pluginGroup(plugin.category)}
                >
                  {({ plugin, state, global, expertTeam, block }) => (
                    <CapabilityCard
                      key={plugin.id}
                      catalogId={
                        plugin.id === 'frontend-engine' && !teamId
                          ? 'modern-web-guidance'
                          : plugin.id
                      }
                      pluginIcon={plugin.icon}
                      name={plugin.name}
                      description={plugin.description}
                      summary={
                        teamId === contentCreationTeam.id
                          ? plugin.description
                          : expertTeam.length
                            ? global.length
                              ? plugin.id === 'frontend-engine'
                                ? 'Web 指南通用 · 引擎限 Three.js 3D'
                                : '通用功能与工作台扩展'
                              : teamRange(
                                  (id) =>
                                    builtinPluginToolsByScope(plugin, id).expertTeam.length > 0,
                                )
                            : undefined
                      }
                      status={
                        block ? (
                          <Status tone="orange">{block}</Status>
                        ) : (
                          <CapabilityStatus state={state} />
                        )
                      }
                      onConfigure={() => setDetailId(plugin.id)}
                    />
                  )}
                </CapabilityGroups>
              ) : (
                <Empty
                  title={
                    needle || filter === 'uninstalled'
                      ? '没有匹配的插件'
                      : filter === 'installed'
                        ? '还没有安装插件'
                        : '暂无内置插件'
                  }
                  action={
                    needle ? (
                      <button
                        className="button secondary"
                        onClick={() => {
                          setQuery('');
                          search.current?.focus();
                        }}
                      >
                        清空关键词
                      </button>
                    ) : filter !== 'all' ? (
                      <button
                        className="button secondary"
                        onClick={() => {
                          setQuery('');
                          setFilter('all');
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
          <CapabilitySettingRow
            label="全局启用"
            description={
              permanent
                ? fullAccess && detail.plugin.available !== false
                  ? '不可卸载。停用后，工具权限将切换为「按插件配置」。'
                  : '不可卸载。可全局停用，也可在项目配置中单独停用。'
                : fullAccess && detail.plugin.available !== false
                  ? '停用或卸载后，工具权限将切换为「按插件配置」'
                  : undefined
            }
          >
            {pending === detail.plugin.id && <Spinner />}
            {detail.plugin.available === false ? (
              <Status>已下架</Status>
            ) : detail.plugin.installed ? (
              <Toggle
                label={'全局启用' + detail.plugin.name}
                checked={detail.plugin.enabled}
                disabled={!!pending}
                onChange={() => void update(detail.plugin, { enabled: !detail.plugin.enabled })}
              />
            ) : (
              <button
                className="button secondary small-button"
                disabled={!!pending}
                onClick={() => void update(detail.plugin, { installed: true, enabled: true })}
              >
                安装并启用
              </button>
            )}
          </CapabilitySettingRow>
          {(project || block) && (
            <CapabilitySettingRow
              label={project?.name ?? '本机状态'}
              description={project && (ctx.team ? expertTeamById(ctx.team)?.name : '当前项目')}
            >
              <span role="status">
                <Status tone={block ? 'orange' : detail.state.tone}>
                  {block ?? (detail.state.label === '已启用' ? '可用' : detail.state.label)}
                </Status>
              </span>
            </CapabilitySettingRow>
          )}
          <p className="detail-description">
            {detail.plugin.id === 'native-shell'
              ? fullAccess
                ? '全部权限下可读写当前系统用户有权访问的文件，包括项目外目录。命令及其子进程可联网并在本机启动临时服务。'
                : '按插件配置 · 命令在项目目录中运行，文件访问受系统权限限制。'
              : detail.plugin.description}
          </p>
          <details className="capability-config-details">
            <summary>
              查看工具（{detail.global.length + (teamId ? detail.expertTeam.length : 0)}）
            </summary>
            <div className="plugin-scope-groups">
              {[
                {
                  scope: globalScope,
                  tools: detail.global,
                  hint: '插件启用后，主 Agent 可在所有项目中发现。',
                },
                ...(teamId ? [expertTeamById(teamId)!] : []).map((team) => ({
                  scope: expertScope(team.id),
                  tools: builtinPluginToolsByScope(detail.plugin, team.id).expertTeam,
                  hint: '插件启用后，选用该工作台时主 Agent 才能发现。',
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
          </details>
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
            {detail.plugin.id === 'godot' && <p className="form-hint">需要本机 Godot 授权。</p>}
          </details>
          <footer>
            {!permanent && detail.plugin.installed && detail.plugin.available !== false && (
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
