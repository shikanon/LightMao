import { useCallback, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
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
import { builtinState, currentCapabilities, teamRange } from './capability-state';
import { CapabilityContextNote, CapabilityStatus, PluginRow, CapabilityGroups, CapabilitySettingRow, enabledFirst, globalEnablementHint } from './CapabilityCard';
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
  const [source, setSource] = useState<(typeof sources)[number]['id']>('builtin');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>(teamId ? 'expert-team' : 'all');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [detailId, setDetailId] = useState<string>();
  const [pending, setPending] = useState('');
  const close = useCallback(() => setDetailId(undefined), []);
  const computer = w.local.runtime.computer;
  const browserNames = computer?.browsers.map(b => b === 'msedge' ? 'Edge' : 'Chrome').join('、');
  const computerHint = computer === undefined ? '当前客户端未报告电脑操作能力。'
    : !computer ? '当前客户端没有电脑操作宿主，请使用桌面端。'
    : (computer.nativeWindows ? '支持 Mac 应用窗口。' : '仅支持独立网页，不能接管已有窗口。') +
      (browserNames ? '已检测到 ' + browserNames + '，不共享登录状态。' : '未检测到 Edge 或 Chrome。');
  const plugins = w.cloud.plugins.map((plugin) => ({
    plugin: plugin.id !== 'computer-use' ? plugin : {
      ...plugin, description: computerHint + ' 仅限已授权的普通交互会话。',
      capabilities: computer?.nativeWindows ? plugin.capabilities :
        [computerHint, ...(browserNames ? ['读取网页控件和截图，点击、填写、滚动与下载文件'] : [])],
    },
    ...builtinPluginToolsByScope(plugin, scopeFilter === 'expert-team' ? teamId : undefined),
    state: builtinState(plugin, ctx),
  }));
  const detail = plugins.find(({ plugin }) => plugin.id === detailId);
  const scoped = plugins.filter(
    ({ global, expertTeam }) =>
      scopeFilter === 'all' ||
      (scopeFilter === 'global' ? global.length > 0 : expertTeam.length > 0),
  );
  const installed = scoped.filter(({ plugin }) => plugin.installed).length;
  const needle = query.trim().toLowerCase();
  const visible = enabledFirst(
    scoped.filter(
      ({ plugin: p, global, expertTeam }) =>
        (filter === 'all' || p.installed === (filter === 'installed')) &&
        `${p.name} ${p.description} ${p.category} ${pluginGroup(p.category)} ${p.id} ${global.length ? '全局' : ''} ${expertTeam.length ? '游戏制作工作台' : ''}`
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
        change.installed === false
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
          toolbar={source === 'builtin' && (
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
              <CapabilityScopeFilter value={scopeFilter} onChange={setScopeFilter} builtin />
              <SearchBox textOnly value={query} onChange={setQuery} placeholder="搜索插件…" />
            </div>
          )}
        >
          {source === 'mcp' ? (
            <McpPlugins teamId={teamId} />
          ) : (
            <>
              <CapabilityContextNote team={ctx.team} filter={scopeFilter === 'expert-team' ? teamId : undefined} />
              {visible.length ? (
                <CapabilityGroups
                  key={[needle, scopeFilter, filter].join(':')}
                  items={visible}
                  order={['游戏引擎', '开发工具', '素材制作', '质量检查']}
                  category={({ plugin }) => pluginGroup(plugin.category)}
                >
                  {({ plugin, state, global, expertTeam }) => (
                    <PluginRow
                      key={plugin.id}
                      name={plugin.name}
                      description={plugin.description}
                      summary={expertTeam.length
                        ? global.length
                          ? plugin.id === 'frontend-engine' ? 'Web 指南通用 · 引擎限 Three.js 3D' : '通用功能与工作台扩展'
                          : teamRange((id) => builtinPluginToolsByScope(plugin, id).expertTeam.length > 0)
                        : undefined}
                      status={plugin.id === 'computer-use' && state.active && computer !== undefined &&
                        !computer?.nativeWindows && !browserNames ? <Status tone="orange">本机不可用</Status>
                        : <CapabilityStatus state={state} />}
                      onConfigure={() => setDetailId(plugin.id)}
                    />
                  )}
                </CapabilityGroups>
              ) : (
                <Empty
                  title={
                    needle || scopeFilter !== 'all' || filter === 'uninstalled'
                      ? '没有匹配的插件'
                      : filter === 'installed'
                        ? '还没有安装插件'
                        : '暂无内置插件'
                  }
                  action={
                    needle || filter !== 'all' || scopeFilter !== 'all' ? (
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
            <Status>{detail.plugin.available === false ? '已下架' : !detail.plugin.installed ? '未安装' :
              detail.plugin.enabled ? '已允许' : '已停用'}</Status>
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
                  ? '安装并启用'
                  : detail.plugin.enabled ? '全局停用' : detail.global.length ? '全局启用' : '允许工作台使用'}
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
              ...(scopeFilter === 'expert-team' && teamId ? [expertTeamById(teamId)!] : gameProductionTeams)
                .map((team) => ({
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
                ? '仅在项目具备本机 Godot 授权时可用。'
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
