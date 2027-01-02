import { useState, useCallback, useRef } from 'react';
import { CircleDot, Files, Pencil, RefreshCw } from 'lucide-react';
import { SkillRecorder } from './SkillRecorder';
import { useWorkspace } from '../context';
import { api, post, patch, currentAuthUser } from '../api';
import { hasNativeSkillImport, selectSkillDirectory } from '../desktop';
import { SearchBox, Status, Toggle, Modal, Empty, formatTime } from '../components/UI';
import { SkillResources, skillSize } from './SkillResources';
import { SkillMarket } from './SkillMarket';
import {
  fixedWorkbenchSkill,
  gameExpertTeam,
  gameProductionTeamForEngine,
  skillInScope,
  skillScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import { CapabilityScopeFields, readCapabilityScope } from './CapabilityScopeFields';
import {
  CapabilityScopeFilter,
  expertScope,
  type ScopeFilter,
} from './CapabilityScopeDisplay';
import { currentCapabilities, skillRange, skillState } from './capability-state';
import { CapabilityCard, CapabilityContextNote, CapabilityStatus, CapabilityGroups, CapabilitySettingRow, enabledFirst, globalEnablementHint } from './CapabilityCard';
import { skillCategories } from '../../../../packages/shared/types';
import type {
  Skill,
  SkillSummary,
  SkillImportPreview,
  SkillMarketEntry,
  SkillMarketPackage,
} from '../../../../packages/shared/types';
function skillGroup(category: string) {
  if (category === '程序' || category === '开发工具') return '程序开发';
  if (['验证', '测试', '质量检查', '运行与验证'].includes(category)) return '测试与验证';
  return category;
}

const endpoint = (skill: SkillSummary) =>
  `${skill.origin === 'local' ? '/local' : '/api'}/skills/${encodeURIComponent(skill.id)}`;
const skillLocation = (skill: SkillSummary) =>
  skill.origin === 'local' ? `本机技能包 · ${skill.fileCount} 个文件` : '云端 Markdown';

function SkillConfiguration({
  skill,
  loading,
  importing,
  onClose,
  onEdit,
  onResources,
  onReplace,
  onDelete,
}: {
  skill: SkillSummary;
  loading: boolean;
  importing: boolean;
  onClose: () => void;
  onEdit: () => void;
  onResources: () => void;
  onReplace: () => void;
  onDelete: () => void;
}) {
  const w = useWorkspace();
  const [enabled, setEnabled] = useState(skill.enabled);
  const [saving, setSaving] = useState(false);
  const [scopeChanged, setScopeChanged] = useState(false);
  const locked = fixedWorkbenchSkill(skill);
  const scope = skillScope(skill);
  const busy = loading || importing || saving;
  const dirty = enabled !== skill.enabled || scopeChanged;
  return (
    <Modal
      title={`配置 · ${skill.name}`}
      description={`${skill.category} · ${skillLocation(skill)} · 更新于 ${formatTime(skill.updatedAt)}`}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const next = locked ? scope : readCapabilityScope(new FormData(event.currentTarget));
          if (busy || !dirty) return;
          setSaving(true);
          void w
            .perform(async () => {
              await patch(endpoint(skill), {
                enabled,
                ...(scopeChanged ? { scope: next } : {}),
                ...(skill.revision !== undefined ? { revision: skill.revision } : {}),
              });
              await w.refresh();
              onClose();
            }, '技能配置已保存')
            .finally(() => setSaving(false));
        }}
      >
        <CapabilitySettingRow
          label="全局启停"
          description={globalEnablementHint}
        >
          <Status>{enabled ? '已允许' : '已停用'}</Status>
          <Toggle
            checked={enabled}
            label={`全局启用${skill.name}`}
            disabled={busy}
            onChange={() => setEnabled(!enabled)}
          />
        </CapabilitySettingRow>
        <CapabilityScopeFields
          scope={scope}
          projects={w.local.projects.filter(
            (project) => project.status !== 'archived' && project.access !== 'revoked',
          )}
          defaultProjectId={w.session?.projectId}
          lockedRange={locked ? skillRange(skill, w.local.projects) : undefined}
          onChange={(next) => setScopeChanged(JSON.stringify(next) !== JSON.stringify(scope))}
        />
        <div className="capability-config-links" aria-label="技能内容与资源">
          <button
            type="button"
            className="button secondary small-button"
            disabled={busy || dirty}
            onClick={onEdit}
          >
            <Pencil size={14} aria-hidden="true" /> 编辑内容
          </button>
          {skill.origin === 'local' && (
            <>
              <button
                type="button"
                className="button secondary small-button"
                disabled={busy || dirty}
                onClick={onResources}
              >
                <Files size={15} aria-hidden="true" /> 查看资源
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={busy || dirty}
                onClick={onReplace}
              >
                <RefreshCw size={14} aria-hidden="true" /> 更新技能包
              </button>
            </>
          )}
        </div>
        {dirty && <p className="capability-config-note">保存配置后可编辑内容或管理资源。</p>}
        <footer>
          <button
            type="button"
            className="button danger-quiet"
            disabled={busy || dirty}
            onClick={onDelete}
          >
            删除技能
          </button>
          <button type="button" className="button secondary" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button className="button primary" disabled={busy || !dirty}>
            {saving ? '保存中…' : '保存配置'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function Skills({ teamId }: { teamId?: ExpertTeamId }) {
  const w = useWorkspace();
  const scopeProjects = w.local.projects.filter(
    (project) => project.status !== 'archived' && project.access !== 'revoked',
  );
  const [view, setView] = useState<'library' | 'market'>(teamId ? 'library' : 'market');
  const [marketQuery, setMarketQuery] = useState('');
  const [recording, setRecording] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const [marketEntry, setMarketEntry] = useState<SkillMarketEntry>();
  const [downloadId, setDownloadId] = useState('');
  const [query, setQuery] = useState(''),
    [source, setSource] = useState('all');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [configuredSkill, setConfiguredSkill] = useState<SkillSummary>();
  const configured =
    configuredSkill &&
    w.skills.find(
      (skill) => skill.id === configuredSkill.id && skill.origin === configuredSkill.origin,
    );
  const closeConfiguration = useCallback(() => setConfiguredSkill(undefined), []);
  const configTrigger = useRef<HTMLElement | null>(null);
  const finishConfiguration = useCallback(() => {
    const trigger = configTrigger.current;
    closeConfiguration();
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus();
      else document.querySelector<HTMLElement>('.skills-page .capability-scope-filter')?.focus();
    });
  }, [closeConfiguration]);
  const [editor, setEditor] = useState<Skill | null | undefined>();
  const [busy, setBusy] = useState(false),
    [loadingId, setLoadingId] = useState('');
  const [preview, setPreview] = useState<SkillImportPreview>(),
    [resources, setResources] = useState<SkillSummary>();
  const [deleting, setDeleting] = useState<SkillSummary>();
  const folderInput = useRef<HTMLInputElement>(null),
    markdownInput = useRef<HTMLInputElement>(null),
    replacement = useRef<string | undefined>(undefined),
    previewOwner = useRef('');
  const close = useCallback(() => setEditor(undefined), []);
  const closePreview = useCallback(() => {
      const grant = preview?.grantId;
      setPreview(undefined);
      setMarketEntry(undefined);
      if (grant && currentAuthUser() === previewOwner.current)
        void api(`/local/skill-stages/${encodeURIComponent(grant)}`, { method: 'DELETE' }).catch(
          () => {},
        );
    }, [preview?.grantId]),
    closeResources = useCallback(() => setResources(undefined), []),
    closeDelete = useCallback(() => setDeleting(undefined), []);
  const scoped = w.skills.filter((skill) => {
    const scope = skillScope(skill);
    if (teamId) return scope.kind === 'expert-team' && skillInScope(skill, '', teamId);
    return scope.kind !== 'expert-team' && (scopeFilter === 'all' || scope.kind === scopeFilter);
  });
  const activeProject = w.local.projects.find((project) => project.id === w.session?.projectId);
  const ctx = currentCapabilities(w);
  const activeTeam = ctx.team ?? gameProductionTeamForEngine(activeProject?.engine)?.id;
  const range = (skill: SkillSummary) => skillRange(skill, w.local.projects);
  const needle = query.trim().toLowerCase();
  const list = enabledFirst(
    scoped.filter(
      (skill) =>
        (source === 'all' || (skill.origin || 'cloud') === source) &&
        `${skill.name} ${skill.description} ${skill.category} ${skillGroup(skill.category)} ${range(skill) || '全局'}`
          .toLowerCase()
          .includes(needle),
    ),
    (skill) => skillState(skill, ctx).active,
  );
  const openEditor = async (skill: SkillSummary) => {
    setLoadingId(skill.id);
    await w.perform(async () => setEditor(await api<Skill>(endpoint(skill))));
    setLoadingId('');
  };
  const prepareImport = async (replaceId?: string) => {
    replacement.current = replaceId;
    if (!hasNativeSkillImport()) {
      folderInput.current?.click();
      return;
    }
    setBusy(true);
    await w.perform(async () => {
      const value = await selectSkillDirectory(replaceId);
      if (value) {
        previewOwner.current = currentAuthUser();
        setPreview(value);
      }
    });
    setBusy(false);
  };
  const downloadSkill = async (entry: SkillMarketEntry) => {
    const owner = currentAuthUser();
    setDownloadId(entry.id);
    try {
      await w.perform(async () => {
        const bundle = await api<SkillMarketPackage>(
          `/api/skill-market/${encodeURIComponent(entry.id)}/${encodeURIComponent(entry.version)}`,
        );
        if (currentAuthUser() !== owner) throw new Error('账号已切换，请重新下载技能。');
        const value = await post<SkillImportPreview>('/local/skills/prepare', bundle);
        if (currentAuthUser() !== owner) return;
        if (value.sha256 !== entry.sha256) {
          await api(`/local/skill-stages/${encodeURIComponent(value.grantId)}`, {
            method: 'DELETE',
          }).catch(() => {});
          throw new Error('下载的技能包与市场版本不一致，请重新打开市场后重试。');
        }
        previewOwner.current = owner;
        setMarketEntry(entry);
        setPreview(value);
      });
    } finally {
      setDownloadId('');
    }
  };
  const showLibrary = (source: 'all' | 'local') => {
    setView('library');
    setMarketQuery('');
    setSource(source);
    setQuery('');
    setScopeFilter('all');
  };
  const uploadFolder = async (input: HTMLInputElement) => {
    const files = [...(input.files || [])];
    input.value = '';
    if (!files.length) return;
    const owner = currentAuthUser(),
      target = replacement.current;
    setBusy(true);
    await w.perform(async () => {
      if (
        files.length > 128 ||
        files.some((file) => file.size > 2 * 1048576) ||
        files.reduce((sum, file) => sum + file.size, 0) > 8 * 1048576
      )
        throw new Error('技能包最多 128 个文件、总计 8 MB，单文件最多 2 MB');
      const rootName = files[0].webkitRelativePath.split('/')[0];
      if (!rootName || !files.every((file) => file.webkitRelativePath.startsWith(rootName + '/')))
        throw new Error('请选择包含 SKILL.md 的完整技能目录');
      const prepared = [];
      for (const file of files) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let start = 0; start < bytes.length; start += 32768)
          binary += String.fromCharCode(...bytes.subarray(start, start + 32768));
        prepared.push({
          path: file.webkitRelativePath.slice(rootName.length + 1),
          base64: btoa(binary),
        });
      }
      if (currentAuthUser() !== owner) throw new Error('账号已切换，请重新选择技能目录');
      const value = await post<SkillImportPreview>('/local/skills/prepare', {
        rootName,
        replaceId: target,
        files: prepared,
      });
      if (currentAuthUser() !== owner) return;
      previewOwner.current = owner;
      setPreview(value);
    });
    setBusy(false);
  };
  return (
    <div className="page-scroll">
      <div className="page-content skills-page">
        <div className="skills-toolbar">
          <nav className="skill-view-nav" aria-label="技能页面">
            <button aria-pressed={view === 'market'} onClick={() => setView('market')}>
              技能市场
            </button>
            <button
              aria-pressed={view === 'library'}
              disabled={!!downloadId}
              onClick={() => {
                setView('library');
                setMarketQuery('');
              }}
            >
              我的技能
            </button>
          </nav>
          <div className="skill-page-actions">
            {view === 'market' ? (
              <SearchBox
                inputRef={search}
                value={marketQuery}
                onChange={setMarketQuery}
                placeholder="搜索市场技能…"
              />
            ) : (
              <>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void prepareImport()}
                >
                  导入技能包
                </button>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => markdownInput.current?.click()}
                >
                  导入 Markdown
                </button>
                <button className="button secondary" disabled={busy} onClick={() => setEditor(null)}>
                  创建技能
                </button>
              </>
            )}
            <button
              className="button primary"
              disabled={busy || !!downloadId}
              onClick={() => setRecording(true)}
            >
              <CircleDot size={16} aria-hidden="true" /> 录制技能
            </button>
          </div>
        </div>
        {view === 'market' ? (
          <SkillMarket
            query={marketQuery}
            clearQuery={() => {
              setMarketQuery('');
              search.current?.focus();
            }}
            teamId={teamId}
            key={w.cloud.user.id}
            installed={
              new Set(
                w.skills
                  .filter((skill) => skill.origin === 'local')
                  .map((skill) => skill.bundleSha256),
              )
            }
            busyId={downloadId}
            onDownload={(entry) => void downloadSkill(entry)}
            onShowLibrary={showLibrary}
          />
        ) : (
          <>
            <input
              hidden
              type="file"
              multiple
              aria-label="选择技能包目录"
              ref={(node) => {
                folderInput.current = node;
                node?.setAttribute('webkitdirectory', '');
              }}
              onChange={(e) => void uploadFolder(e.currentTarget)}
            />
            <input
              hidden
              type="file"
              accept=".md,.markdown"
              aria-label="选择 Markdown 技能"
              ref={markdownInput}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                if (!file) return;
                const owner = currentAuthUser();
                void w.perform(async () => {
                  if (file.size > 120000) throw new Error('Markdown 技能最多 30,000 字符');
                  const content = await file.text();
                  if (content.length > 30000) throw new Error('Markdown 技能最多 30,000 字符');
                  if (currentAuthUser() !== owner) return;
                  setEditor({
                    id: '',
                    name: file.name.replace(/\.(md|markdown)$/i, '').slice(0, 80),
                    description: '',
                    category: '自定义',
                    content,
                    enabled: true,
                    origin: 'cloud',
                    updatedAt: new Date().toISOString(),
                  });
                });
              }}
            />
            <div className="collection-toolbar">
              <div className="tabs">
                {[
                  ['all', '全部'],
                  ['local', '本机'],
                  ['cloud', '云端'],
                ].map(([value, label]) => (
                  <button
                    key={value}
                    className={source === value ? 'selected' : ''}
                    onClick={() => setSource(value)}
                  >
                    {label}
                    <span>
                      {
                        scoped.filter(
                          (skill) => value === 'all' || (skill.origin || 'cloud') === value,
                        ).length
                      }
                    </span>
                  </button>
                ))}
              </div>
              <div className="capability-list-controls">
                {!teamId && <CapabilityScopeFilter value={scopeFilter} onChange={setScopeFilter} />}
                <SearchBox inputRef={search} value={query} onChange={setQuery} placeholder="搜索技能…" />
              </div>
            </div>
            {busy && (
              <p className="form-hint" role="status">
                正在检查技能包…
              </p>
            )}
            <CapabilityContextNote team={ctx.team} filter={teamId} />
            <span className="sr-only" role="status">共 {list.length} 项技能</span>
            <CapabilityGroups
              key={needle}
              items={list}
              order={['策划', '程序开发', '美术', '测试与验证', '内容创作', '综合', '自定义']}
              category={(skill) => skillGroup(skill.category)}
            >
              {(skill) => (
                <CapabilityCard
                  key={`${skill.origin}-${skill.id}`}
                  catalogId={skill.slug || skill.id}
                  name={skill.name}
                  summary={[skill.origin === 'local' ? '本机' : '云端', range(skill)].filter(Boolean).join(' · ')}
                  description={skill.description}
                  status={<CapabilityStatus state={skillState(skill, ctx)} />}
                  onConfigure={(button) => {
                    configTrigger.current = button;
                    setConfiguredSkill(skill);
                  }}
                />
              )}
            </CapabilityGroups>
            {!list.length && (
              <Empty
                title={needle || scopeFilter !== 'all' || source !== 'all' ? '未找到技能' : '暂无技能'}
                action={
                  needle ? (
                    <button className="button secondary" onClick={() => {
                      setQuery('');
                      search.current?.focus();
                    }}>清空关键词</button>
                  ) : scopeFilter !== 'all' || source !== 'all' ? (
                    <button
                      className="button secondary"
                      onClick={() => {
                        setQuery('');
                        setScopeFilter('all');
                        setSource('all');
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
      </div>
      {recording && (
        <SkillRecorder
          key={w.cloud.user.id}
          teamId={teamId}
          onClose={() => setRecording(false)}
          onSaved={() => { setRecording(false); showLibrary('all'); }}
        />
      )}
      {configured && !resources && !preview && editor === undefined && !deleting && (
        <SkillConfiguration
          key={`${configured.origin}-${configured.id}-${configured.revision}`}
          skill={configured}
          loading={loadingId === configured.id}
          importing={busy}
          onClose={finishConfiguration}
          onEdit={() => void openEditor(configured)}
          onResources={() => setResources(configured)}
          onReplace={() => void prepareImport(configured.id)}
          onDelete={() => setDeleting(configured)}
        />
      )}
      {resources && <SkillResources skill={resources} onClose={closeResources} />}
      {preview && (
        <Modal
          title={
            marketEntry ? '安装本机技能' : preview.replaceId ? '更新本机技能包' : '导入本机技能包'
          }
          description={`${marketEntry ? `${marketEntry.publisher} · v${marketEntry.version} · ` : ''}${preview.files.length} 个文件 · ${skillSize(preview.totalBytes)} · 保存在此设备`}
          onClose={closePreview}
          wide
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const values = new FormData(e.currentTarget);
              setBusy(true);
              void w
                .perform(async () => {
                  if (currentAuthUser() !== previewOwner.current)
                    throw new Error('账号已切换，请重新打开技能包预览。');
                  const value = await post<{ skill: SkillSummary; duplicate: boolean }>(
                    '/local/skills/import',
                    {
                      grantId: preview.grantId,
                      name: values.get('name'),
                      category: values.get('category'),
                      enabled: values.get('enabled') === 'on',
                      scope: readCapabilityScope(values),
                    },
                  );
                  await w.refresh();
                  closePreview();
                  w.notify(
                    value.duplicate
                      ? '技能包已存在，保留现有设置'
                      : marketEntry
                        ? '技能已安装到本机'
                        : '技能包已导入',
                  );
                })
                .finally(() => setBusy(false));
            }}
          >
            <div className="form-grid">
              <label>
                显示名称
                <input
                  name="name"
                  required
                  maxLength={80}
                  defaultValue={
                    preview.replaceId
                      ? w.skills.find((skill) => skill.id === preview.replaceId)?.name
                      : (marketEntry?.name ?? preview.name)
                  }
                />
              </label>
              <label>
                分类
                <select
                  aria-label="分类"
                  name="category"
                  defaultValue={
                    preview.replaceId
                      ? w.skills.find((skill) => skill.id === preview.replaceId)?.category
                      : (marketEntry?.category ?? '自定义')
                  }
                >
                  {skillCategories.map((category) => (
                    <option key={category}>{category}</option>
                  ))}
                </select>
              </label>
            </div>
            <CapabilityScopeFields
              scope={(() => {
                const existing = w.skills.find((skill) => skill.id === preview.replaceId);
                if (existing) return skillScope(existing);
                if (teamId) return expertScope(teamId);
                const suggested = skillScope({ id: marketEntry?.id ?? '', slug: preview.name });
                return suggested.kind === 'expert-team' && suggested.expertTeamId === gameExpertTeam.id
                  ? expertScope(activeTeam)
                  : suggested;
              })()}
              projects={scopeProjects}
              defaultProjectId={w.session?.projectId}
            />
            <p className="skill-import-description">{preview.description}</p>
            <details className="skill-instructions">
              <summary>查看 SKILL.md 指引</summary>
              <pre>{preview.instructions}</pre>
            </details>
            <div className="skill-import-files" aria-label="技能包文件清单">
              {preview.files.map((file) => (
                <div key={file.path}>
                  <span>{file.path}</span>
                  <small>{skillSize(file.bytes)}</small>
                </div>
              ))}
            </div>
            {preview.ignored.length > 0 && (
              <p className="form-hint">已忽略仓库或缓存项：{preview.ignored.join('、')}</p>
            )}
            <label className="checkbox-label">
              <input
                name="enabled"
                type="checkbox"
                defaultChecked={
                  preview.replaceId
                    ? w.skills.find((skill) => skill.id === preview.replaceId)?.enabled
                    : !marketEntry
                }
              />
              {marketEntry ? '安装后启用，可在会话中选择' : '导入后启用，可在会话中选择'}
            </label>
            <p className="form-hint">
              支持指引、参考文档和素材。脚本作为资源文本保存，执行权限由独立工具控制。每包最多 128
              个文件、总计 8 MB，单文件最多 2 MB。
            </p>
            <footer>
              <button type="button" className="button secondary" onClick={closePreview}>
                取消
              </button>
              <button className="button primary" disabled={busy}>
                {marketEntry
                  ? busy
                    ? '安装中…'
                    : '确认安装'
                  : busy
                    ? '导入中…'
                    : preview.replaceId
                      ? '确认更新'
                      : '确认导入'}
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {editor !== undefined && (
        <Modal
          title={editor?.id ? '编辑技能' : '创建技能'}
          description={
            editor?.origin === 'local'
              ? '在本机 SKILL.md 的 description 中写明何时使用、能解决什么问题。资源文件保持原样。'
              : '使用 Markdown 编写工作指导，保存到当前账号。'
          }
          onClose={close}
          wide
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setBusy(true);
              const form = new FormData(e.currentTarget);
              const values = Object.fromEntries(form);
              void w
                .perform(async () => {
                  const data =
                    editor?.origin === 'local'
                      ? {
                          name: values.name,
                          category: values.category,
                          content: values.content,
                          revision: editor.revision || 0,
                        }
                      : {
                          name: values.name,
                          category: values.category,
                          description: values.description,
                          content: values.content,
                          ...(editor?.id
                            ? { revision: editor.revision || 0 }
                            : { enabled: true, scope: readCapabilityScope(form) }),
                        };
                  if (editor?.id) await patch(endpoint(editor), data);
                  else await post('/api/skills', data);
                  await w.refresh();
                  close();
                }, '技能已保存')
                .finally(() => setBusy(false));
            }}
          >
            <div className="form-grid">
              <label>
                技能名称
                <input
                  required
                  maxLength={80}
                  name="name"
                  defaultValue={editor?.name}
                  placeholder="例如：战斗系统设计"
                />
              </label>
              <label>
                分类
                <select
                  aria-label="分类"
                  name="category"
                  defaultValue={editor?.category || '自定义'}
                >
                  {skillCategories.map((category) => (
                    <option key={category}>{category}</option>
                  ))}
                </select>
              </label>
            </div>
            {!editor?.id && (
              <CapabilityScopeFields
                scope={
                  teamId ? expertScope(teamId) : skillScope(editor ?? { id: '' })
                }
                projects={scopeProjects}
                defaultProjectId={w.session?.projectId}
              />
            )}
            {editor?.origin !== 'local' && (
              <label>
                一句话描述
                <input
                  name="description"
                  maxLength={300}
                  defaultValue={editor?.description}
                  placeholder="在什么情况下使用，能解决什么问题？"
                />
              </label>
            )}
            <label>
              技能内容{' '}
              <span className="label-hint">
                {editor?.origin === 'local' ? 'SKILL.md' : 'Markdown'}
              </span>
              <textarea
                className="code-editor"
                rows={12}
                name="content"
                required
                maxLength={30000}
                defaultValue={
                  editor?.content ||
                  '# 工作目标\n\n## 执行步骤\n1. 先了解项目背景与约束。\n2. 给出可验证的结果。\n\n## 验收标准\n'
                }
                spellCheck={false}
              />
            </label>
            <footer>
              <button type="button" className="button secondary" onClick={close}>
                取消
              </button>
              <button className="button primary" disabled={busy}>
                {busy ? '保存中…' : '保存技能'}
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {deleting && (
        <Modal
          title="删除这个技能？"
          description={`「${deleting.name}」将从${deleting.origin === 'local' ? '本机技能列表' : '当前账号'}移除，既有会话和执行归档保留。`}
          onClose={closeDelete}
        >
          <footer>
            <button className="button secondary" onClick={closeDelete}>
              取消
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void w
                  .perform(async () => {
                    await api(endpoint(deleting), { method: 'DELETE' });
                    await w.refresh();
                    closeDelete();
                    closeConfiguration();
                  }, '技能已删除')
                  .finally(() => setBusy(false));
              }}
            >
              确认删除
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
