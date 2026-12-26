import { useEffect, useId, useState } from 'react';
import { Copy, Folder, SlidersHorizontal } from 'lucide-react';
import { api, patch, post } from '../api';
import { copyText } from '../clipboard';
import { hasDesktopActions, selectProjectDirectory } from '../desktop';
import { useWorkspace } from '../context';
import { ToolTabs } from '../components/ToolTabs';
import { Modal, Spinner, Status } from '../components/UI';
import { expertTeamById, gameExpertTeam, gameProductionTeams, expertTeamMatchesEngine } from '../../../../packages/shared/expert-teams';
import { projectEngineLabel } from '../../../../packages/shared/game-engines';
import type { Project, ProjectDirectoryGrant } from '../../../../packages/shared/types';
import { ProjectCapabilityControls } from './ProjectCapabilities';
import './project-settings.css';
import { ProjectMemory } from './ProjectMemory';

const tabs = [
  { id: 'general', label: '基本信息', icon: Folder },
  { id: 'capabilities', label: '技能与工具', icon: SlidersHorizontal },
  { id: 'memory', label: '项目经验' },
] as const;
type ProjectSettingsTab = (typeof tabs)[number]['id'];

export function ProjectDirectoryField({
  project, showName = false, disabled = false, onEditing,
}: {
  project: Project;
  showName?: boolean;
  disabled?: boolean;
  onEditing?: (editing: boolean) => void;
}) {
  const w = useWorkspace();
  const [selection, setSelection] = useState<ProjectDirectoryGrant>();
  const [busy, setBusy] = useState(false);
  const pending = selection?.projectId === project.id ? selection : undefined;
  const parts = project.root.split(/[\\/]/);
  const managed = parts.at(-3) === 'workspaces' && parts.at(-1) === project.id;
  const editable = hasDesktopActions() && project.status !== 'archived';
  function preview(next?: ProjectDirectoryGrant) {
    setSelection(next);
    onEditing?.(!!next);
  }
  function choose() {
    setBusy(true);
    void w.perform(async () => {
      const grant = await selectProjectDirectory(project.access === 'write' ? 'write' : 'read', project.id);
      if (grant) preview(grant);
    }).finally(() => setBusy(false));
  }
  function confirm(grant: ProjectDirectoryGrant) {
    setBusy(true);
    void w.perform(async () => {
      await post(`/local/projects/${encodeURIComponent(project.id)}/connect`, { grantId: grant.grantId });
      preview();
      await w.refresh();
    }, `「${project.name}」的目录已更新`).finally(() => setBusy(false));
  }
  return (
    <div className="project-directory-field">
      <div className="project-directory-line">
        <div>
          {showName && <strong>{project.name}</strong>}
          <code data-tooltip={project.root}>{project.root}</code>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={`复制${project.name}路径`}
          data-tooltip="复制路径"
          onClick={() => void w.perform(() => copyText(project.root), '项目路径已复制')}
        >
          <Copy size={16} />
        </button>
        {editable && (
          <button
            type="button"
            className="button secondary small-button"
            aria-label={`${pending ? '重选' : '修改'}${project.name}的项目目录`}
            data-tooltip="在系统窗口中选择文件夹或粘贴目录路径"
            disabled={disabled || busy}
            onClick={choose}
          >
            {pending ? '重选' : '修改'}
          </button>
        )}
      </div>
      {pending && (
        <div className="project-directory-preview">
          <div aria-live="polite">
            新目录 · {pending.access === 'write' ? '可读写' : '只读'}
            <code>{pending.root}</code>
            <p>仅切换「{project.name}」的目录，原文件不会移动。</p>
            {managed && pending.root !== project.root && (
              <p>切换后无法直接选回这个内置目录。需要沿用的文件，请先复制到新目录。</p>
            )}
          </div>
          <div>
            <button type="button" className="button secondary small-button" disabled={busy} onClick={() => preview()}>
              取消
            </button>
            <button type="button" className="button primary small-button" disabled={disabled || busy || !editable} onClick={() => confirm(pending)}>
              确认切换
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ProjectIdentityFields({ project }: { project?: Project }) {
  const descriptionLabelId = useId();
  return (
    <>
      <label>
        项目名称
        <input
          name="name"
          defaultValue={project?.name}
          placeholder="例如：产品资料整理"
          required
          maxLength={60}
        />
      </label>
      <label>
        <span id={descriptionLabelId}>项目简介</span>
        <textarea
          name="description"
          aria-labelledby={descriptionLabelId}
          defaultValue={project?.description}
          placeholder="描述项目目标或需要交付的成果…"
          rows={2}
          maxLength={300}
        />
      </label>
    </>
  );
}

function ProjectDefaultTeamField({ project }: { project: Project }) {
  const teams = gameProductionTeams.filter(team => expertTeamMatchesEngine(team.id, project.engine));
  const legacy = project.expertTeamId === gameExpertTeam.id;
  if (!legacy && !teams.length) return null;
  return (
    <label>
      默认工作台
      <select name="expertTeamId" defaultValue={project.expertTeamId ?? ''}>
        <option value="">不使用工作台</option>
        {teams.map(team => <option key={team.id} value={team.id}>{team.name}</option>)}
        {legacy && <option value={gameExpertTeam.id}>{gameExpertTeam.name}</option>}
      </select>
      <small>跟随项目设置的会话将使用此工作台。</small>
    </label>
  );
}

export function ProjectSettings({ project, onClose }: { project: Project; onClose: () => void }) {
  const w = useWorkspace();
  const [tab, setTab] = useState<ProjectSettingsTab>('general');
  const [openedCapabilities, setOpenedCapabilities] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editingDirectory, setEditingDirectory] = useState(false);
  const archived = project.status === 'archived';
  const disconnected = project.access === 'revoked';
  const [worktree, setWorktree] = useState<{ enabled: boolean; reason: string }>();
  useEffect(() => {
    setWorktree(undefined);
    if (archived || disconnected) return;
    const ctl = new AbortController();
    void api<{ enabled: boolean; reason: string }>(`/local/projects/${encodeURIComponent(project.id)}/worktree`, { signal: ctl.signal })
      .then(v => { if (!ctl.signal.aborted) setWorktree(v); })
      .catch(() => { if (!ctl.signal.aborted) setWorktree({ enabled: false, reason: '无法确认检出状态' }); });
    return () => ctl.abort();
  }, [project.id, project.revision, archived, disconnected]);
  return (
    <Modal
      title={`${project.name} · 项目配置`}
      onClose={onClose}
      wide
    >
      <div className="project-settings">
        <ToolTabs
          label="项目配置类别"
          items={tabs}
          selected={tab}
          onSelect={(next) => {
            setTab(next);
            if (next === 'capabilities') setOpenedCapabilities(true);
          }}
          variant="segment"
          renderPanel={(id) =>
            id === 'general' ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy || editingDirectory) return;
                  const values = new FormData(event.currentTarget);
                  const name = String(values.get('name')).trim();
                  const description = String(values.get('description'));
                  const expertTeamId = expertTeamById(values.get('expertTeamId'))?.id ?? null;
                  if (
                    name === project.name &&
                    description === project.description &&
                    expertTeamId === (project.expertTeamId ?? null)
                  ) {
                    onClose();
                    return;
                  }
                  setBusy(true);
                  void w
                    .perform(async () => {
                      await patch(`/local/projects/${encodeURIComponent(project.id)}`, {
                        name,
                        description,
                        expertTeamId,
                      });
                      await w.refresh();
                      onClose();
                    }, '项目已更新')
                    .finally(() => setBusy(false));
                }}
              >
                <div className="project-settings-facts">
                  <div className="project-directory-heading">
                    <span>项目目录</span>
                    <span>{projectEngineLabel(project.engine)}</span>
                    <Status tone={disconnected ? 'orange' : 'neutral'}>
                      {disconnected ? '已断开' : project.access === 'read' ? '只读' : '可读写'}
                    </Status>
                  </div>
                  <ProjectDirectoryField key={project.id} project={project} disabled={busy} onEditing={setEditingDirectory} />
                  <p
                    className={`project-settings-worktree${worktree?.enabled ? '' : ' muted'}`}
                    aria-disabled={!worktree?.enabled}
                  >
                    Git worktree：
                    {worktree?.reason ?? (archived || disconnected ? '项目不可用' : '正在检查…')}
                  </p>
                </div>
                <ProjectIdentityFields project={project} />
                <ProjectDefaultTeamField project={project} />
                <footer>
                  <button className="button primary" disabled={busy || editingDirectory}>
                    {busy && <Spinner />}保存修改
                  </button>
                </footer>
              </form>
            ) : id==='memory' ? (
              tab === 'memory' && (disconnected
                ? <p className="form-hint">请先重新授权项目目录</p>
                : <ProjectMemory key={project.id} projectId={project.id} writable={!archived && project.access === 'write'} />)
            ) : (
              openedCapabilities && (
                <>
                  {archived || disconnected ? (
                    <p className="form-hint">
                      请先{archived ? '恢复项目' : '重新授权项目目录'}，再配置技能与工具。
                    </p>
                  ) : (
                    <ProjectCapabilityControls project={project} />
                  )}
                </>
              )
            )
          }
        />
      </div>
    </Modal>
  );
}
