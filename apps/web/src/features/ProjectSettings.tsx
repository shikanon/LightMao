import { useEffect, useId, useState } from 'react';
import { Folder, SlidersHorizontal } from 'lucide-react';
import { api, patch } from '../api';
import { useWorkspace } from '../context';
import { ToolTabs } from '../components/ToolTabs';
import { Modal, Spinner, Status } from '../components/UI';
import { expertTeamById, gameExpertTeam, gameProductionTeamForEngine } from '../../../../packages/shared/expert-teams';
import { projectEngineLabel } from '../../../../packages/shared/game-engines';
import type { Project } from '../../../../packages/shared/types';
import { ProjectCapabilityControls } from './ProjectCapabilities';
import './project-settings.css';
import { ProjectMemory } from './ProjectMemory';

const tabs = [
  { id: 'general', label: '基本信息', icon: Folder },
  { id: 'capabilities', label: '技能与工具', icon: SlidersHorizontal },
  { id: 'memory', label: '项目经验' },
] as const;
type ProjectSettingsTab = (typeof tabs)[number]['id'];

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

export function ProjectDefaultTeamField({
  project, engine = project?.engine, preselect = false,
}: { project?: Project; engine?: string; preselect?: boolean }) {
  const team = gameProductionTeamForEngine(engine);
  const legacy = project?.expertTeamId === gameExpertTeam.id;
  if (project && !project.expertTeamId && !team) return null;
  return (
    <label>
      默认工作台
      <select name="expertTeamId" defaultValue={project?.expertTeamId ?? (preselect ? team?.id ?? '' : '')}>
        <option value="">不使用工作台</option>
        {team && <option value={team.id}>{team.name}</option>}
        {legacy && <option value={gameExpertTeam.id}>{gameExpertTeam.name}</option>}
      </select>
      <small>{team || legacy
        ? '未单独选择工作台的会话跟随此设置。已授权的通用能力保持可用。'
        : '暂无适配的工作台'}</small>
    </label>
  );
}

export function ProjectSettings({ project, onClose }: { project: Project; onClose: () => void }) {
  const w = useWorkspace();
  const [tab, setTab] = useState<ProjectSettingsTab>('general');
  const [openedCapabilities, setOpenedCapabilities] = useState(false);
  const [busy, setBusy] = useState(false);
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
                <details className="project-settings-facts">
                  <summary>
                    <span>项目目录</span>
                    <span>{projectEngineLabel(project.engine)}</span>
                    <Status tone={disconnected ? 'orange' : 'neutral'}>
                      {disconnected ? '已断开' : project.access === 'read' ? '只读' : '可读写'}
                    </Status>
                  </summary>
                  <code>{project.root}</code>
                  <p
                    className={`project-settings-worktree${worktree?.enabled ? '' : ' muted'}`}
                    aria-disabled={!worktree?.enabled}
                  >
                    Git worktree：
                    {worktree?.reason ?? (archived || disconnected ? '项目不可用' : '正在检查…')}
                  </p>
                </details>
                <ProjectIdentityFields project={project} />
                <ProjectDefaultTeamField project={project} />
                <footer>
                  <button className="button primary" disabled={busy}>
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
