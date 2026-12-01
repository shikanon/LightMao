import { useCallback, useState } from 'react';
import {
  ChevronRight,
  Eye,
  FilePenLine,
  Film,
  FolderCode,
  Gamepad2,
  Image,
  Music,
  Plus,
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

export function Plugins() {
  const w = useWorkspace();
  const [source, setSource] = useState<(typeof sources)[number]['id']>('builtin');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<(typeof filters)[number]['id']>('all');
  const [detailId, setDetailId] = useState<string>();
  const [pending, setPending] = useState('');
  const close = useCallback(() => setDetailId(undefined), []);
  const plugins = w.cloud.plugins;
  const detail = plugins.find((plugin) => plugin.id === detailId);
  const counts = { all: plugins.length, installed: plugins.filter((p) => p.installed).length };
  const needle = query.trim().toLowerCase();
  const visible = plugins.filter(
    (p) =>
      (filter === 'all' || p.installed) &&
      `${p.name} ${p.description} ${p.category} ${p.id}`.toLowerCase().includes(needle),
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
            ? '插件已安装并启用'
            : change.enabled
              ? '插件已启用'
              : '插件已停用',
      );
      if (result && change.installed === false) close();
    } finally {
      setPending('');
    }
  }

  return (
    <div className="page-scroll">
      <div className="page-content tools-page">
        <header className="tools-heading">
          <h1>插件</h1>
          <p>安装内置插件来扩展 Agent 的能力，或为项目添加 MCP 连接。</p>
        </header>
        <ToolTabs
          label="插件来源"
          items={sources}
          selected={source}
          onSelect={setSource}
          variant="segment"
        >
          {source === 'mcp' ? (
            <McpPlugins />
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
                <SearchBox value={query} onChange={setQuery} placeholder="搜索插件…" />
              </div>
              {visible.length ? (
                <div className="catalog-grid">
                  {visible.map((p) => {
                    const Icon = icons[p.icon] || Puzzle;
                    const unavailable = p.available === false;
                    const status = unavailable ? '已下架' : p.enabled ? '已启用' : '已停用';
                    return (
                      <article className="catalog-plugin" key={p.id}>
                        <div className={`plugin-icon ${p.color}`}>
                          <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
                        </div>
                        <div className="catalog-plugin-content">
                          <h2 id={`catalog-plugin-${p.id}`}>
                            <button type="button" onClick={() => setDetailId(p.id)}>
                              {p.name}
                              <ChevronRight size={14} aria-hidden="true" />
                            </button>
                          </h2>
                          <p className="catalog-plugin-description">{p.description}</p>
                          <div className="catalog-plugin-meta">
                            <span>{p.category}</span>
                            {(p.installed || unavailable) && (
                              <Status
                                tone={unavailable ? 'orange' : p.enabled ? 'green' : 'neutral'}
                              >
                                {status}
                              </Status>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="button secondary catalog-action"
                          disabled={!!pending || unavailable}
                          aria-busy={pending === p.id}
                          aria-describedby={`catalog-plugin-${p.id}`}
                          onClick={() =>
                            void update(
                              p,
                              p.installed
                                ? { enabled: !p.enabled }
                                : { installed: true, enabled: true },
                            )
                          }
                        >
                          {pending === p.id ? (
                            <Spinner />
                          ) : (
                            !p.installed && !unavailable && <Plus size={14} aria-hidden="true" />
                          )}
                          {unavailable
                            ? '不可用'
                            : p.installed
                              ? p.enabled
                                ? '停用'
                                : '启用'
                              : '安装'}
                        </button>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <Empty
                  icon={needle ? <Search size={23} /> : <Puzzle size={23} />}
                  title={
                    needle
                      ? '没有匹配的插件'
                      : filter === 'installed'
                        ? '还没有安装插件'
                        : '暂无内置插件'
                  }
                  description={
                    needle
                      ? '试试其他名称、类别或关键词。'
                      : filter === 'installed'
                        ? '在全部插件中选择需要的工具。'
                        : '稍后再回来查看。'
                  }
                  action={
                    needle || filter === 'installed' ? (
                      <button
                        className="button secondary"
                        onClick={() => (needle ? setQuery('') : setFilter('all'))}
                      >
                        {needle ? '清空搜索' : '查看全部'}
                      </button>
                    ) : undefined
                  }
                />
              )}
              <p className="tools-footnote">
                <ShieldCheck size={16} aria-hidden="true" />
                内置工具按项目权限运行。点击插件名称可查看权限和工具清单。
              </p>
            </>
          )}
        </ToolTabs>
      </div>
      {detail && (
        <Modal
          title={detail.name}
          description={`${detail.publisher} · v${detail.version}`}
          onClose={close}
        >
          <p className="detail-description">{detail.description}</p>
          <h3>插件权限</h3>
          <ul className="permission-list">
            {detail.capabilities.map((permission) => (
              <li key={permission}>
                <ShieldCheck size={16} />
                {permission}
              </li>
            ))}
          </ul>
          <h3>可用工具</h3>
          <div className="code-tags">
            {detail.tools.map((tool) => (
              <code key={tool}>{tool}</code>
            ))}
          </div>
          <p className="form-hint">
            {detail.available === false
              ? '管理员已下架该插件，Agent 当前无法使用它的工具。'
              : detail.id === 'godot'
                ? '还需在「运行与验证」中为具体项目授权本机 Godot。执行工程副本中的代码，禁止联网和派生程序。'
                : '内置工具仅在已授权项目目录内工作，不执行外部安装脚本。'}
          </p>
          <footer>
            {detail.installed && (
              <button
                className="button danger-quiet"
                disabled={!!pending}
                onClick={() => void update(detail, { installed: false })}
              >
                {pending === detail.id && <Spinner />}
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
