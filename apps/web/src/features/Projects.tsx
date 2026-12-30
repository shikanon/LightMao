import { useState, useCallback, useId, useRef, useLayoutEffect } from 'react';
import {
  Folder,
  FolderOpen,
  Plus,
  FolderInput,
  Archive,
  ShieldCheck,
  Unplug,
  RefreshCw,
  SlidersHorizontal,
  MoreHorizontal,
} from 'lucide-react';
import { ProjectContextMenu } from '../components/ProjectContextMenu';
import { useWorkspace } from '../context';
import { api, post, patch } from '../api';
import { authorizeProjectDirectory, confirmProjectDirectory, hasDesktopActions, selectProjectDirectory, revealProjectPath } from '../desktop';
import { PageHeading, Modal, Spinner, Status, SearchBox, Empty } from '../components/UI';
import { ProjectIdentityFields, ProjectSettings } from './ProjectSettings';
import { projectPathError } from './project-form';
import type { Project, ProjectDirectoryGrant, Session } from '../../../../packages/shared/types';

type ProjectEditorMode =
  | { mode: 'create' | 'import'; project?: never }
  | { mode: 'connect'; project: Project };

export function ProjectEditor({
  mode,
  project,
  onClose,
}: ProjectEditorMode & { onClose: () => void }) {
  const w = useWorkspace();
  const [pending, setPending] = useState<'choose' | 'submit'>(),
    [access, setAccess] = useState<'read' | 'write'>(project?.access === 'write' ? 'write' : 'read'),
    [selection, setSelection] = useState<ProjectDirectoryGrant>(),
    [directory, setDirectory] = useState(''),
    [directoryError, setDirectoryError] = useState('');
  const busy = !!pending;
  const errorId = useId();
  const pathInput = useRef<HTMLInputElement>(null);
  const desktop = hasDesktopActions();
  useLayoutEffect(() => {
    const input = pathInput.current;
    if (input && selection) input.scrollLeft = input.scrollWidth;
  }, [selection]);
  function changeDirectory(value: string, grant?: ProjectDirectoryGrant) {
    setSelection(grant);
    setDirectory(value);
    setDirectoryError(grant ? '' : projectPathError(value));
  }
  const directoryMode = mode === 'import' || mode === 'connect';
  const invalidPath = !directoryMode && !selection && !!projectPathError(directory);
  function chooseDirectory() {
    setPending('choose');
    void selectProjectDirectory(mode === 'create' ? 'write' : access)
      .then((grant) => {
        if (grant) changeDirectory(grant.root, grant);
      })
      .catch((error) => setDirectoryError(error.message || '无法选择目录，请重试。'))
      .finally(() => setPending(undefined));
  }
  const title =
    mode === 'create'
      ? '创建项目'
      : mode === 'import'
        ? '导入已有项目'
        : '项目目录授权';
  return (
    <Modal
      title={title}
      description={mode === 'connect' ? '权限只适用于此项目绑定的目录。'
        : mode === 'import' ? '文件保留在原目录，导入后项目与该目录绑定。' : undefined}
      onClose={onClose}
    >
      <form
        className={mode === 'create' ? 'project-create' : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          if (mode === 'create' && !selection) {
            const error = projectPathError(directory);
            if (error) {
              setDirectoryError(error);
              pathInput.current?.focus();
              return;
            }
          }
          setDirectoryError('');
          setPending('submit');
          const values = Object.fromEntries(new FormData(event.currentTarget));
          void w
            .perform(
              async () => {
                let result: Project;
                if (mode === 'connect') {
                  const grant = await authorizeProjectDirectory(project.id, access);
                  if (!grant) return;
                  result = await post(`/local/projects/${project.id}/connect`, {
                    grantId: grant.grantId,
                  });
                } else if (mode === 'import')
                  result = await post('/local/projects/import', {
                    name: values.name,
                    description: values.description,
                    grantId: selection!.grantId,
                  });
                else {
                  const root = selection?.root ?? directory.trim();
                  if (!root) {
                    result = await post('/local/projects', values);
                  } else {
                    try {
                      const grant = selection && Date.parse(selection.expiresAt) > Date.now()
                        ? selection
                        : await confirmProjectDirectory(root);
                      if (!grant) return;
                      changeDirectory(grant.root, grant);
                      result = await post('/local/projects', { ...values, grantId: grant.grantId });
                    } catch (error) {
                      setSelection(undefined);
                      setDirectoryError(error instanceof Error ? error.message : '项目目录不可用，请重新选择。');
                      return;
                    }
                  }
                }
                if (mode === 'create' || mode === 'import') {
                  const session = await post<Session>('/local/sessions', { projectId: result.id });
                  await w.refresh();
                  w.openSession(session.id);
                } else await w.refresh();
                onClose();
                w.notify(mode === 'connect' ? '项目目录已重新授权'
                  : mode === 'import' ? '项目已连接' : '项目已创建');
              },
            )
            .finally(() => setPending(undefined));
        }}
      >
        {mode === 'import' && <ProjectIdentityFields />}
        {mode === 'create' && (
          <>
            <label className="project-create-name">
              项目名称
              <span>
                <Folder size={15} strokeWidth={1.6} />
                <input
                  data-initial-focus
                  name="name"
                  placeholder="哥本哈根之旅"
                  required
                  pattern=".*\S.*"
                  maxLength={60}
                />
              </span>
            </label>
            <div className="project-source" role="group" aria-label="项目位置">
              <div className="project-source-heading">
                项目目录
                {directory.trim() && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => {
                      changeDirectory('');
                      pathInput.current?.focus();
                    }}
                  >
                    恢复默认
                  </button>
                )}
              </div>
              <div className="project-source-panel">
                <FolderOpen size={16} strokeWidth={1.6} aria-hidden="true" />
                {desktop ? (
                  <>
                    <input
                      ref={pathInput}
                      aria-label="项目目录"
                      aria-invalid={!!directoryError}
                      aria-describedby={directoryError ? errorId : undefined}
                      placeholder="默认目录"
                      data-tooltip={directory || '可粘贴完整路径'}
                      value={directory}
                      disabled={busy}
                      spellCheck={false}
                      onChange={(event) => changeDirectory(event.target.value)}
                    />
                    <button
                      type="button"
                      className="project-source-add"
                      disabled={busy}
                      onClick={chooseDirectory}
                    >
                      {pending === 'choose' ? '正在选择…' : directory.trim() ? '更换文件夹' : '选择文件夹'}
                    </button>
                  </>
                ) : (
                  <span>默认目录</span>
                )}
              </div>
            </div>
          </>
        )}
        {directoryMode && (
          <>
            {mode === 'connect' && (
              <div className="project-selected-directory">
                <strong>{project.name}</strong>
                <code>{project.root}</code>
              </div>
            )}
            <fieldset className="project-access-picker">
              <legend>Agent 的目录权限</legend>
              {(['read', 'write'] as const).map((value) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="directoryAccess"
                    checked={access === value}
                    value={value}
                    onChange={() => {
                      setAccess(value);
                      setDirectoryError('');
                      setSelection(undefined);
                    }}
                  />
                  <span>
                    <strong>{value === 'read' ? '只读' : '允许读写'}</strong>
                    <small>
                      {value === 'read'
                        ? '读取代码和资料，不修改文件'
                        : '可按你的要求创建或修改项目文件'}
                    </small>
                  </span>
                </label>
              ))}
            </fieldset>
            {mode === 'import' && (
              <button
                type="button"
                className="button secondary project-folder-choice"
                disabled={busy}
                onClick={chooseDirectory}
              >
                <FolderOpen size={17} />
                {pending === 'choose' ? '正在选择…' : selection ? '重新选择文件夹' : '选择本地文件夹'}
              </button>
            )}
            {mode === 'import' && selection && (
              <div className="project-selected-directory">
                <strong>
                  {selection.name}
                  <Status tone="green">{selection.engine}</Status>
                </strong>
                <code>{selection.root}</code>
                <p>{selection.access === 'read' ? '只读授权' : '读写授权'} · 选择后 5 分钟内确认</p>
              </div>
            )}
            <p className="form-hint">
              {desktop
                ? '与 Agent 工作时，相关文件内容可能发送给你选择的模型。'
                : '请在 LightMao 桌面端授权本地项目目录。'}
            </p>
          </>
        )}
        {directoryError && <p role="alert" id={errorId} className="project-directory-error">{directoryError}</p>}
        <footer>
          {directoryMode && (
            <button type="button" className="button secondary" onClick={onClose}>
              取消
            </button>
          )}
          <button className="button primary" disabled={busy || invalidPath || (mode === 'import' && !selection) || (mode === 'connect' && !desktop)}>
            {pending === 'submit' && <Spinner />}
            {mode === 'connect'
              ? '确认授权'
              : mode === 'import'
                ? '连接项目'
                : '创建项目'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

function ProjectCardMenu({
  project,
  onConnect,
  onConfirm,
}: {
  project: Project;
  onConnect: () => void;
  onConfirm: (action: 'archive' | 'revoke') => void;
}) {
  const w = useWorkspace();
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  const dismiss = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) trigger?.focus({ preventScroll: true });
    setTrigger(undefined);
  }, [trigger]);
  const disconnected = project.access === 'revoked';
  return (
    <>
      <button
        type="button"
        className="icon-button"
        data-tooltip="更多操作"
        aria-label={`更多操作：${project.name}`}
        aria-haspopup="menu"
        aria-expanded={!!trigger}
        onClick={(event) => setTrigger(trigger ? undefined : event.currentTarget)}
      >
        <MoreHorizontal size={18} aria-hidden="true" />
      </button>
      {trigger && (
        <ProjectContextMenu
          name={project.name}
          position={trigger}
          onDismiss={dismiss}
          actions={[
            {
              label: '在文件管理器中显示',
              icon: FolderOpen,
              disabled: !hasDesktopActions() || disconnected,
              run: () => void w.perform(() => revealProjectPath(project.id)),
            },
            { label: '目录授权', icon: ShieldCheck, run: onConnect },
            {
              label: '断开目录',
              icon: Unplug,
              disabled: disconnected,
              run: () => onConfirm('revoke'),
            },
            { label: '归档项目', icon: Archive, run: () => onConfirm('archive') },
          ]}
        />
      )}
    </>
  );
}

export function Projects() {
  const w = useWorkspace();
  const [query, setQuery] = useState(''),
    [tab, setTab] = useState<'all' | 'active' | 'archived'>('all');
  const [editor, setEditor] = useState<ProjectEditorMode>();
  const [confirm, setConfirm] = useState<{ project: Project; action: 'archive' | 'revoke' }>(),
    [busy, setBusy] = useState(false),
    [configuredProjectId, setConfiguredProjectId] = useState<string>();
  const closeEditor = useCallback(() => setEditor(undefined), []),
    closeSettings = useCallback(() => setConfiguredProjectId(undefined), []),
    closeConfirm = useCallback(() => setConfirm(undefined), []);
  const configuredProject = w.local.projects.find((project) => project.id === configuredProjectId);
  const projects = w.local.projects
    .filter(
      (p) =>
        (tab === 'all' || (p.status || 'active') === tab) &&
        `${p.name} ${p.description} ${p.engine}`.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => Number(a.status === 'archived') - Number(b.status === 'archived'));
  async function open(project: Project) {
    const result = await api<{ items: { id: string }[] }>(
      `/local/sessions?projectId=${encodeURIComponent(project.id)}&state=${project.status === 'archived' || project.access === 'revoked' ? 'all' : 'active'}&limit=1`,
    );
    const session = result.items[0];
    if (session) w.openSession(session.id);
    else await w.newSession(project.id);
  }
  return (
    <div className="page-scroll">
      <div className="page-content projects-page">
        <PageHeading
          title="项目管理"
          description="连接已有项目文件夹，或为新的任务创建目录。"
          action={
            <div className="project-page-actions">
              <button className="button secondary" onClick={() => setEditor({ mode: 'import' })}>
                <FolderInput size={17} />
                导入已有项目
              </button>
              <button className="button primary" onClick={() => setEditor({ mode: 'create' })}>
                <Plus size={17} />
                新建项目
              </button>
            </div>
          }
        />
        <div className="collection-toolbar">
          <div className="tabs">
            {(['all', 'active', 'archived'] as const).map((value) => (
              <button
                key={value}
                aria-pressed={tab === value}
                className={tab === value ? 'selected' : ''}
                onClick={() => setTab(value)}
              >
                {value === 'all' ? '全部' : value === 'active' ? '进行中' : '已归档'}
                <span>
                  {value === 'all' ? w.local.projects.length : w.local.projects.filter((p) => (p.status || 'active') === value).length}
                </span>
              </button>
            ))}
          </div>
          <SearchBox value={query} onChange={setQuery} placeholder="搜索项目…" />
        </div>
        <div className="project-card-list">
          {projects.map((p) => (
            <article className="project-card" key={p.id}>
              <div className="project-card-top">
                <div className="project-card-icon">
                  <Folder size={25} strokeWidth={1.5} />
                </div>
                <div>
                  <h2>{p.name}</h2>
                  <p>{p.description || '为这个项目留下一句话。'}</p>
                </div>
                <Status tone={p.status === 'archived' || p.access === 'revoked' ? 'neutral' : 'green'}>
                  {p.status === 'archived' ? '已归档' : p.access === 'revoked' ? '目录已断开' : p.access === 'read' ? '只读' : '可读写'}
                </Status>
              </div>
              <div className="project-card-meta">
                <span>{p.engine}</span>
                <span>{p.source === 'imported' ? '已导入工程' : '工作台创建'}</span>
                <span>
                  {w.local.sessionCounts?.[p.id]?.total ??
                    w.local.sessions.filter((s) => s.projectId === p.id).length}{' '}
                  个会话
                </span>
              </div>
              <code className="project-root-path" data-tooltip={p.root}>
                {p.root}
              </code>
              <div className="project-card-footer">
                <div className="project-card-primary-actions">
                  <button
                    className="button secondary small-button"
                    disabled={
                      !(
                        w.local.sessionCounts?.[p.id]?.total ??
                        w.local.sessions.filter((s) => s.projectId === p.id).length
                      ) &&
                      (p.status === 'archived' || p.access === 'revoked')
                    }
                    onClick={() => void w.perform(() => open(p))}
                  >
                    {p.status === 'archived' || p.access === 'revoked' ? '查看会话' : '打开项目'}
                  </button>
                  <button
                    className="button secondary small-button"
                    aria-label={`项目配置：${p.name}`}
                    aria-haspopup="dialog"
                    onClick={() => setConfiguredProjectId(p.id)}
                  >
                    <SlidersHorizontal size={15} aria-hidden="true" />
                    项目配置
                  </button>
                </div>
                <div>
                  {p.status === 'archived' ? (
                    <button
                      className="text-button"
                      aria-label={`恢复项目${p.name}`}
                      onClick={() =>
                        void w.perform(async () => {
                          await patch(`/local/projects/${p.id}`, { status: 'active' });
                          await w.refresh();
                        }, '项目已恢复，定时任务可手动重新启用')
                      }
                    >
                      <RefreshCw size={14} />
                      恢复项目
                    </button>
                  ) : (
                    <ProjectCardMenu
                      project={p}
                      onConnect={() => setEditor({ mode: 'connect', project: p })}
                      onConfirm={(action) => setConfirm({ project: p, action })}
                    />
                  )}
                </div>
              </div>
            </article>
          ))}
        </div>
        {!projects.length && (
          <Empty
            icon={<Folder size={30} />}
            title={
              query ? '没有找到相关项目' : tab === 'archived' ? '还没有归档项目' : '从一个项目开始'
            }
            description={
              tab === 'archived'
                ? '归档会保留本地文件与会话，恢复后可以继续工作。'
                : '创建新项目，或在桌面端连接已有工程。'
            }
          />
        )}
      </div>
      {editor && <ProjectEditor {...editor} onClose={closeEditor} />}
      {configuredProject && <ProjectSettings project={configuredProject} onClose={closeSettings} />}
      {confirm && (
        <Modal
          title={confirm.action === 'archive' ? '归档这个项目？' : '断开项目目录？'}
          description={`「${confirm.project.name}」的文件与会话会保留，当前运行将停止，定时任务会暂停。`}
          onClose={closeConfirm}
        >
          <p className="form-hint">
            {confirm.action === 'archive'
              ? '归档后，其他项目可以使用此目录。恢复项目前，请确保目录未被其他项目占用。'
              : '断开后，其他项目可以使用此目录。重新授权时，原目录须处于空闲状态。'}
          </p>
          <footer>
            <button className="button secondary" onClick={closeConfirm}>
              取消
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void w
                  .perform(
                    async () => {
                      await patch(
                        `/local/projects/${confirm.project.id}`,
                        confirm.action === 'archive'
                          ? { status: 'archived' }
                          : { access: 'revoked' },
                      );
                      await w.refresh();
                      closeConfirm();
                    },
                    confirm.action === 'archive' ? '项目已归档' : '目录已断开',
                  )
                  .finally(() => setBusy(false));
              }}
            >
              {confirm.action === 'archive' ? '确认归档' : '确认断开'}
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
