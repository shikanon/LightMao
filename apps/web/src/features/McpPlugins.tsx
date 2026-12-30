import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import {
  Plug,
  Plus,
  FileCode,
  ShieldCheck,
  RefreshCw,
  Trash2,
  Pencil,
  FolderOpen,
} from 'lucide-react';
import { mcpResponseMiB, type McpPlugin, type McpFileGrant } from '../../../../packages/shared/types';
import {
  mcpInstallCount,
  mcpInstallLimit,
  mcpScope,
  type CapabilityScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import { CapabilityScopeFields, readCapabilityScope } from './CapabilityScopeFields';
import {
  CapabilityScopeBadge,
  CapabilityScopeFilter,
  CapabilityScopeRow,
  expertScope,
  type ScopeFilter,
} from './CapabilityScopeDisplay';
import { McpConnectionStatus } from './McpConnectionStatus';
import { currentCapabilities, mcpState, teamRange } from './capability-state';
import { CapabilityStatus, CapabilityCard, CapabilitySettingRow, enabledFirst, globalEnablementHint } from './CapabilityCard';
import { useWorkspace } from '../context';
import { api as get, api, post, patch } from '../api';
import { hasDesktopActions, selectMcpFile } from '../desktop';
import { Modal, Empty, Spinner } from '../components/UI';

function secretObject(text: string) {
  const value: unknown = JSON.parse(text);
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some((v) => typeof v !== 'string')
  )
    throw new Error('凭据须为 JSON 对象，所有值均为字符串');
  return value;
}
function McpEditor({
  projectId,
  plugin,
  teamMembers,
  teamId,
  onClose,
  onSaved,
}: {
  projectId: string;
  plugin?: McpPlugin;
  teamMembers: boolean;
  teamId?: ExpertTeamId;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const w = useWorkspace();
  const [transport, setTransport] = useState<'stdio' | 'http'>(plugin?.transport || 'stdio');
  const [grant, setGrant] = useState<McpFileGrant>(),
    [busy, setBusy] = useState(false),
    [choosing, setChoosing] = useState(false);
  async function choose() {
    setChoosing(true);
    try {
      const selected = await w.perform(() => selectMcpFile(projectId));
      if (selected) setGrant(selected);
    } finally {
      setChoosing(false);
    }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await w.perform(
        async () => {
          const common = {
            name: String(form.get('name') || '').trim(),
            access: String(form.get('access')),
            responseLimitMiB: Number(form.get('responseLimitMiB')),
            domains:
              transport === 'stdio'
                ? String(form.get('domains') || '')
                    .split(/[,，\s]+/)
                    .filter(Boolean)
                : [],
            ...(transport === 'http'
              ? { endpoint: String(form.get('endpoint') || '').trim() }
              : {}),
            ...(String(form.get('credentials') || '').trim()
              ? {
                  [transport === 'stdio' ? 'env' : 'headers']: secretObject(
                    String(form.get('credentials')),
                  ),
                }
              : {}),
          };
          const scope = readCapabilityScope(form);
          const value = plugin
            ? await patch<McpPlugin>(`/local/mcp-plugins/${plugin.id}`, { ...common, scope })
            : await post<McpPlugin>('/local/mcp-plugins', {
                ...common,
                scope,
                projectId,
                transport,
                ...(grant ? { grantId: grant.grantId } : {}),
              });
          await onSaved();
          return value;
        },
        plugin ? '连接已保存，请重新探测并授权工具' : '插件已添加，探测工具后可选择授权',
      );
      if (result) onClose();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={plugin ? '编辑 MCP 连接' : '添加 MCP 连接'}
      description={
        plugin
          ? '保存连接配置后需重新探测并授权工具。'
          : '选择主 Agent 在哪里发现此连接。添加后需探测并授权工具。'
      }
      onClose={onClose}
    >
      <form className="form-stack" onSubmit={(event) => void save(event)}>
        <label>
          连接名称
          <input
            name="name"
            defaultValue={plugin?.name}
            maxLength={60}
            required
            placeholder="例如：文档检索工具"
          />
        </label>
        {!plugin && (
          <label>
            连接方式
            <select
              value={transport}
              onChange={(e) => {
                setTransport(e.target.value as 'stdio' | 'http');
                setGrant(undefined);
              }}
              aria-label="MCP 连接方式"
            >
              <option value="stdio">本地插件文件</option>
              <option value="http">远程 Streamable HTTP</option>
            </select>
          </label>
        )}
        {transport === 'stdio' ? (
          <div className="mcp-file-picker">
            <FileCode size={22} />
            <div>
              <strong>
                {grant?.filename || plugin?.filename || '选择自包含的 JavaScript 文件'}
              </strong>
              <small>
                {grant
                  ? `${(grant.bytes / 1024).toFixed(1)} KB · SHA-256 ${grant.sha256.slice(0, 12)}…`
                  : '支持 .cjs / .mjs，最多 5 MB；依赖须提前打包。'}
              </small>
            </div>
            {!plugin && (
              <button
                type="button"
                className="button secondary small-button"
                disabled={!hasDesktopActions() || choosing || busy}
                onClick={() => void choose()}
              >
                <FolderOpen size={15} />
                {choosing ? '选择中…' : '选择文件'}
              </button>
            )}
            {!hasDesktopActions() && !plugin && (
              <p className="form-hint">本地文件需在桌面端选择。浏览器可添加远程连接。</p>
            )}
          </div>
        ) : (
          <label>
            服务地址
            <input
              name="endpoint"
              defaultValue={plugin?.endpoint}
              type="url"
              required
              placeholder="https://example.com/mcp"
            />
            <small>支持 HTTPS、本机和内网 HTTP，最多跟随 8 次跳转。跨站需 HTTPS，不转发凭据。</small>
          </label>
        )}
        <CapabilityScopeFields
          key={plugin?.id ?? (grant?.filename === 'game-assets.cjs' ? 'game-example' : 'new')}
          scope={
            !plugin && teamMembers
              ? expertScope(teamId)
              : mcpScope(plugin ?? { projectId, filename: grant?.filename })
          }
          projects={w.local.projects.filter(
            (p) =>
              p.status !== 'archived' && p.access !== 'revoked' && (!!plugin || p.id === projectId),
          )}
          defaultProjectId={projectId}
        />
        <label>
          授权范围
          <select name="access" defaultValue={plugin?.access || 'read'} aria-label="MCP 授权范围">
            <option value="read">只读工具</option>
            <option value="write">允许具有副作用的工具</option>
          </select>
          <small>
            {transport === 'stdio'
              ? '本地插件仅能访问当前项目。写入还需项目本身已授权读写。'
              : '远程工具的只读属性由服务方声明，实际执行行为由服务方负责。'}
          </small>
        </label>
        {transport === 'stdio' && (
          <label>
            允许访问的域名
            <input
              name="domains"
              defaultValue={plugin?.domains.join(', ')}
              placeholder="留空表示不联网；多个域名用逗号分隔"
            />
            <small>域名放行涵盖该域名的端口及路径，请仅添加插件所需的服务。</small>
          </label>
        )}
        <label>
          单次响应上限（MiB）
          <input
            name="responseLimitMiB"
            type="number"
            min={mcpResponseMiB.min}
            max={mcpResponseMiB.max}
            defaultValue={plugin?.responseLimitMiB ?? mcpResponseMiB.default}
            required
          />
          <small>可设为 {mcpResponseMiB.min}–{mcpResponseMiB.max}。各次响应独立计算，大响应会占用更多内存。</small>
        </label>
        <label>
          {transport === 'stdio' ? '插件专用环境变量（JSON，可选）' : '请求头（JSON，可选）'}
          <textarea
            key={transport}
            name="credentials"
            rows={3}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              transport === 'stdio' ? '{"SERVICE_API_KEY":"…"}' : '{"Authorization":"Bearer …"}'
            }
          />
          <small>
            {plugin?.hasCredentials
              ? '已保存凭据，不回显。留空保留，填写 {} 清除。'
              : '仅保存在本机加密配置中；不会自动传入方舟、云盘或登录凭据。'}
          </small>
        </label>
        <footer>
          <button type="button" className="button secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            className="button primary"
            disabled={busy || choosing || (!plugin && transport === 'stdio' && !grant)}
          >
            {busy && <Spinner />}
            {plugin ? '保存连接' : '添加连接'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
function McpReview({
  plugin,
  projectId,
  onClose,
  onApproved,
}: {
  plugin: McpPlugin;
  projectId: string;
  onClose: () => void;
  onApproved: () => Promise<void>;
}) {
  const w = useWorkspace(),
    [selected, setSelected] = useState(plugin.approvedTools),
    [filter, setFilter] = useState(''),
    [shown, setShown] = useState(40),
    [busy, setBusy] = useState(false);
  const scope = mcpScope(plugin);
  const filtered = plugin.tools.filter(t => (t.name + ' ' + t.description).toLowerCase().includes(filter.toLowerCase()));
  async function approve() {
    setBusy(true);
    try {
      const result = await w.perform(async () => {
        const value = await post<McpPlugin>(`/local/mcp-plugins/${plugin.id}/approve`, {
          catalogHash: plugin.catalogHash,
          tools: selected,
          projectId,
        });
        await onApproved();
        return value;
      }, '所选 MCP 工具已授权，按安装范围生效');
      if (result) onClose();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={`授权工具 · ${plugin.name}`}
      description={`${plugin.tools.length} 个工具 · 授权并启用后仍按安装范围和项目设置发现`}
      onClose={onClose}
      wide
    >
      <CapabilityScopeRow>
        <CapabilityScopeBadge scope={scope} projects={w.local.projects} />
      </CapabilityScopeRow>
      <div className="setting-note">
        <ShieldCheck size={17} />
        <p>
          {plugin.transport === 'stdio'
            ? `本地进程${plugin.access === 'read' ? '只读' : '可读写'}调用它的项目，${plugin.domains.length ? `可联网至：${plugin.domains.join('、')}` : '不联网'}。探测会运行插件；仅勾选需要的工具。`
            : '以下名称、描述和只读属性由远程服务提供。所选工具可能向服务方发送调用参数，请核对服务及用途。'}
        </p>
      </div>
      {!!plugin.skippedTools?.length && <details>
        <summary>{plugin.skippedTools.length} 项不兼容，已单独跳过</summary>
        {plugin.skippedTools.map(t => <p key={t.name}>{t.name} · {t.reason}</p>)}
      </details>}
      {plugin.tools.length > 8 && <input type="search" aria-label="搜索 MCP 工具" placeholder="按名称或说明查找工具"
        value={filter} onChange={e => { setFilter(e.target.value); setShown(40); }} />}
      <div className="mcp-review-toolbar">
        <button
          className="text-button"
          onClick={() => setSelected(plugin.tools.filter((t) => t.readOnly).map((t) => t.name))}
        >
          选择声明为只读的工具
        </button>
        <span>{selected.length} 项已选</span>
      </div>
      <div className="mcp-tool-list">
        {filtered.slice(0, shown).map((tool) => {
          const blocked = plugin.access === 'read' && !tool.readOnly;
          return (
            <article key={tool.name}>
              <label className="mcp-tool-choice">
                <input
                  type="checkbox"
                  disabled={busy || blocked}
                  checked={selected.includes(tool.name)}
                  onChange={() =>
                    setSelected((values) =>
                      values.includes(tool.name)
                        ? values.filter((n) => n !== tool.name)
                        : [...values, tool.name],
                    )
                  }
                />
                <span>
                  <strong>{tool.name}</strong>
                  <small>
                    {blocked
                      ? '需更改授权范围后重新探测'
                      : tool.readOnly
                        ? '服务声明：只读'
                        : '可能产生副作用'}
                  </small>
                </span>
              </label>
              <p>{tool.description || '未提供描述'}</p>
              <details>
                <summary>参数结构</summary>
                <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
              </details>
            </article>
          );
        })}
      </div>
      {filtered.length > shown && <button className="text-button" onClick={() => setShown(n => n + 40)}>
        继续显示（已显示 {shown} / {filtered.length}）
      </button>}
      {!plugin.tools.length && <p className="form-hint">服务未提供工具，无法启用。</p>}
      <footer>
        <button className="button secondary" onClick={onClose} disabled={busy}>
          取消
        </button>
        <button
          className="button primary"
          disabled={busy || !selected.length}
          onClick={() => void approve()}
        >
          {busy && <Spinner />}授权并启用
        </button>
      </footer>
    </Modal>
  );
}
export function McpPlugins({ teamId }: { teamId?: ExpertTeamId }) {
  const w = useWorkspace();
  const projects = w.local.projects.filter(
    (p) => p.status !== 'archived' && p.access !== 'revoked',
  );
  const [requestedProject, setRequestedProject] = useState(w.session?.projectId);
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const projectSelect = useRef<HTMLSelectElement>(null);
  function selectProject(id: string) {
    const hasFocus = document.activeElement === projectSelect.current;
    setRequestedProject(id);
    if (hasFocus)
      requestAnimationFrame(() => projectSelect.current?.focus({ preventScroll: true }));
  }
  const projectId = projects.find((p) => p.id === requestedProject)?.id || projects[0]?.id;
  if (!projectId)
    return (
      <Empty
        icon={<FolderOpen size={24} />}
        title="先准备一个项目"
        description="请新建或恢复项目"
        action={
          <button className="button secondary" onClick={() => w.setPage('projects')}>
            前往项目管理
          </button>
        }
      />
    );
  return (
    <McpProjectConnections
      key={projectId}
      projectId={projectId}
      projects={projects}
      onSelectProject={selectProject}
      projectSelect={projectSelect}
      scopeFilter={scopeFilter}
      teamId={teamId}
      onScopeFilter={setScopeFilter}
    />
  );
}

function McpProjectConnections({
  projectId,
  projects,
  onSelectProject,
  projectSelect,
  scopeFilter,
  teamId,
  onScopeFilter,
}: {
  projectId: string;
  projects: { id: string; name: string }[];
  onSelectProject: (id: string) => void;
  projectSelect: RefObject<HTMLSelectElement | null>;
  scopeFilter: ScopeFilter;
  teamId?: ExpertTeamId;
  onScopeFilter: (value: ScopeFilter) => void;
}) {
  const w = useWorkspace();
  const [items, setItems] = useState<McpPlugin[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [pending, setPending] = useState('');
  const [retry, setRetry] = useState(0);
  const [configuredId, setConfiguredId] = useState<string>();
  const [editor, setEditor] = useState<{ plugin?: McpPlugin }>(),
    [review, setReview] = useState<McpPlugin>(),
    [remove, setRemove] = useState<McpPlugin>();
  const configTrigger = useRef<HTMLElement | null>(null);
  const closeConfig = useCallback(() => {
    const trigger = configTrigger.current;
    configTrigger.current = null;
    setConfiguredId(undefined);
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus();
      else projectSelect.current?.focus();
    });
  }, [projectSelect]);
  const closeEditor = useCallback(() => setEditor(undefined), []),
    closeReview = useCallback(() => setReview(undefined), []),
    closeRemove = useCallback(() => setRemove(undefined), []);
  const path = `/local/mcp-plugins?projectId=${encodeURIComponent(projectId)}`;
  const ctx = currentCapabilities(w, projectId);
  const usage = (scope: CapabilityScope) => `${mcpInstallCount(items, scope)}/${mcpInstallLimit}`;
  const visible = enabledFirst(
    items.filter((plugin) => {
      const scope = mcpScope(plugin);
      if (teamId) return scope.kind === 'expert-team' && scope.expertTeamId === teamId;
      return scope.kind !== 'expert-team' && (scopeFilter === 'all' || scope.kind === scopeFilter);
    }),
    (plugin) => mcpState(plugin, ctx).active,
  );
  const configured = items.find((plugin) => plugin.id === configuredId);
  const load = useCallback(async () => {
    setItems(await get<McpPlugin[]>(path));
  }, [path]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void get<McpPlugin[]>(path)
      .then((values) => {
        if (active) setItems(values);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [path, retry]);
  async function probe(plugin: McpPlugin) {
    const trigger = configTrigger.current;
    setPending(plugin.id);
    try {
      const value = await w.perform(async () => {
        try {
          return await post<McpPlugin>(`/local/mcp-plugins/${plugin.id}/probe`, { projectId });
        } finally {
          await load();
        }
      });
      if (value && trigger === configTrigger.current) setReview(value);
    } finally {
      setPending('');
    }
  }
  async function disable(plugin: McpPlugin) {
    setPending(plugin.id);
    try {
      await w.perform(async () => {
        await patch(`/local/mcp-plugins/${plugin.id}`, { enabled: false });
        await load();
      }, 'MCP 连接已全局停用');
    } finally {
      setPending('');
    }
  }
  async function uninstall() {
    if (!remove) return;
    setPending(remove.id);
    try {
      const ok = await w.perform(async () => {
        await api(`/local/mcp-plugins/${remove.id}`, { method: 'DELETE' });
        await load();
        return true;
      }, 'MCP 插件已卸载');
      if (ok) {
        setRemove(undefined);
        closeConfig();
      }
    } finally {
      setPending('');
    }
  }
  return (
    <section className="mcp-section">
      <div className="mcp-toolbar">
        <label>
          <span>项目视图</span>
          <select
            ref={projectSelect}
            value={projectId}
            disabled={!!pending}
            aria-label="MCP 项目视图"
            onChange={(e) => onSelectProject(e.target.value)}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {!teamId && <CapabilityScopeFilter value={scopeFilter} onChange={onScopeFilter} />}
        <button
          className="button primary"
          disabled={loading || !!pending}
          onClick={() => setEditor({})}
        >
          <Plus size={16} />
          添加 MCP 连接
        </button>
      </div>
      {!loading && !error && (
        <p className="form-hint">
          已安装
          {teamId
            ? ` · 当前工作台 ${usage(expertScope(teamId))}`
            : ` · 当前项目 ${usage({ kind: 'project', projectId })} · 全局 ${usage({ kind: 'global' })}`}
        </p>
      )}
      {loading ? (
        <div className="mcp-loading" role="status">
          <Spinner />
          读取连接…
        </div>
      ) : error ? (
        <Empty
          icon={<Plug size={25} />}
          title="连接列表暂时不可用"
          description={error}
          action={
            <button className="button secondary" onClick={() => setRetry((value) => value + 1)}>
              重试
            </button>
          }
        />
      ) : !visible.length ? (
        <Empty
          icon={<Plug size={25} />}
          title={scopeFilter === 'all' ? '还没有 MCP 连接' : '这个范围还没有 MCP 连接'}
          description="添加本地插件文件或远程服务，再选择要授权的工具。"
          action={
            scopeFilter === 'all' ? undefined : (
              <button className="button secondary" onClick={() => onScopeFilter('all')}>
                查看全部范围
              </button>
            )
          }
        />
      ) : (
        <div className="capability-grid">
          {visible.map((plugin) => {
            const scope = mcpScope(plugin);
            const host =
              plugin.endpoint && URL.canParse(plugin.endpoint)
                ? new URL(plugin.endpoint).host
                : undefined;
            return (
              <CapabilityCard
                key={plugin.id}
                catalogId={plugin.id}
                pluginIcon="MCP"
                name={plugin.name}
                summary={
                  [scope.kind === 'expert-team' ? teamRange((id) => scope.expertTeamId === id) : '',
                    plugin.transport === 'stdio' ? plugin.filename || '本地 MCP 插件' : host || '远程 MCP 服务']
                    .filter(Boolean).join(' · ')
                }
                status={<CapabilityStatus state={mcpState(plugin, ctx)} />}
                onConfigure={(button) => {
                  configTrigger.current = button;
                  setConfiguredId(plugin.id);
                }}
              />
            );
          })}
        </div>
      )}
      {configured && !editor && !review && !remove && (
        <Modal
          title={`配置 · ${configured.name}`}
          description={configured.transport === 'stdio' ? '本地 MCP 插件' : '远程 MCP 服务'}
          onClose={closeConfig}
        >
          <CapabilitySettingRow label="全局启停" description={globalEnablementHint}>
            <McpConnectionStatus plugin={configured} />
            {configured.enabled && (
              <button
                type="button"
                className="button secondary small-button"
                disabled={!!pending}
                onClick={() => void disable(configured)}
              >
                全局停用
              </button>
            )}
          </CapabilitySettingRow>
          <div className="capability-scope-fields">
            <CapabilityScopeRow>
              <CapabilityScopeBadge scope={mcpScope(configured)} projects={projects} />
            </CapabilityScopeRow>
            <p className="capability-config-note">
              {mcpScope(configured).kind === 'expert-team'
                ? '选用该工作台时，主 Agent 才能发现已启用的连接。'
                : mcpScope(configured).kind === 'project'
                  ? '主 Agent 只在这个项目中发现已启用的连接。'
                  : '主 Agent 可在所有项目中发现已启用的连接。'}
            </p>
          </div>
          <CapabilitySettingRow
            label="工具授权"
            description={`${configured.approvedTools.length} / ${configured.tools.length} 个工具已授权`}
          >
            <span className="capability-config-note">
              {configured.access === 'read' ? '只读工具' : '允许副作用'}
            </span>
          </CapabilitySettingRow>
          {configured.approvedTools.length > 0 && (
            <details className="capability-config-details">
              <summary>查看已授权工具</summary>
              <div className="code-tags">
                {configured.approvedTools.map((tool) => (
                  <code key={tool}>{tool}</code>
                ))}
              </div>
            </details>
          )}
          {configured.lastProbe?.error && <p className="mcp-error">{configured.lastProbe.error}</p>}
          <div className="capability-config-links">
            <button
              type="button"
              className="button secondary small-button"
              disabled={!!pending}
              onClick={() => setEditor({ plugin: configured })}
            >
              <Pencil size={14} aria-hidden="true" /> 编辑连接
            </button>
          </div>
          <footer>
            <button
              type="button"
              className="button danger-quiet"
              disabled={!!pending}
              onClick={() => setRemove(configured)}
            >
              <Trash2 size={14} aria-hidden="true" /> 卸载
            </button>
            <button type="button" className="button secondary" onClick={closeConfig}>
              关闭
            </button>
            <button
              type="button"
              className={`button ${configured.enabled ? 'secondary' : 'primary'}`}
              disabled={!!pending}
              onClick={() => void probe(configured)}
            >
              {pending === configured.id ? <Spinner /> : <RefreshCw size={14} aria-hidden="true" />}
              {!configured.enabled && configured.approvedTools.length
                ? '重新授权并启用'
                : '探测并授权'}
            </button>
          </footer>
        </Modal>
      )}
      {editor && (
        <McpEditor
          projectId={projectId}
          plugin={editor.plugin}
          teamMembers={!!teamId}
          teamId={teamId}
          onClose={closeEditor}
          onSaved={async () => {
            await load();
            if (editor.plugin) closeConfig();
          }}
        />
      )}
      {review && (
        <McpReview plugin={review} projectId={projectId} onClose={closeReview} onApproved={load} />
      )}
      {remove && (
        <Modal title="卸载 MCP 插件" description={remove.name} onClose={closeRemove}>
          <p>停止当前插件连接并移除配置，已有会话和执行记录保留。</p>
          <footer>
            <button className="button secondary" onClick={closeRemove} disabled={!!pending}>
              取消
            </button>
            <button
              className="button danger-quiet"
              disabled={!!pending}
              onClick={() => void uninstall()}
            >
              确认卸载
            </button>
          </footer>
        </Modal>
      )}
    </section>
  );
}
