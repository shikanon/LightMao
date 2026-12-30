import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, realpath, lstat, readdir, writeFile, rm, readFile } from 'node:fs/promises';
import { isAbsolute, resolve, relative, sep, join, basename, dirname, parse } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Store } from '../../packages/shared/store.ts';
import { now, type Project, type ProjectDirectoryGrant } from '../../packages/shared/types.ts';
import type {
  ProjectCapabilityKind, ProjectCapabilityPauses,
} from '../../packages/shared/expert-teams.ts';
import { expertTeamMatchesEngine } from '../../packages/shared/expert-teams.ts';
import { projectPath } from './sandbox.ts';
import { detectProjectEngine } from './project-engine-detection.ts';
import { isProjectAvailable as occupiesDirectory } from '../../packages/shared/project-state.ts';

const fail = (statusCode: number, message: string, code: string): never => {
  throw Object.assign(new Error(message), { statusCode, code });
};
function assertTeamEngine(team: Project['expertTeamId'], engine: string) {
  if (!expertTeamMatchesEngine(team, engine))
    fail(400, '所选游戏制作工作台与项目引擎不匹配。', 'EXPERT_TEAM_ENGINE_MISMATCH');
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const contains = (parent: string, child: string) => {
  const path = relative(parent, child);
  return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
};

type Grant = Omit<ProjectDirectoryGrant, 'grantId'> & {
  id: string;
  rootIdentity: { dev: string; ino: string };
  usedProjectId?: string;
};
type Directory = Pick<Grant, 'root' | 'rootIdentity'>;
type PauseRecord = { id: string; pauses: ProjectCapabilityPauses };
const pauseRecords = 'project-capability-pauses';
const localRecords = { mcp: 'mcp-plugin', skills: 'local-skill' } as const;
const locallyManaged = (kind: ProjectCapabilityKind, id: string) =>
  kind === 'mcp' || (kind === 'skills' && id.startsWith('local:'));

function assertBinding(project: Project, selected: Directory, expectedRoot?: string) {
  const expected = project.rootIdentity;
  if (
    project.root !== selected.root ||
    (expectedRoot && expectedRoot !== project.root) ||
    (expected && (expected.dev !== selected.rootIdentity.dev || expected.ino !== selected.rootIdentity.ino))
  )
    fail(409, '项目仅绑定原目录。若目录已被替换或移动，请将原目录恢复到原位置。其他目录请新建或导入项目。', 'PROJECT_DIRECTORY_CHANGED');
}

function unavailable(): never {
  return fail(409, '项目目录不可用，请将原目录恢复到原位置并检查访问权限。', 'PROJECT_DIRECTORY_UNAVAILABLE');
}

export class ProjectService {
  constructor(
    readonly store: Store,
    readonly dataDir: string,
  ) {}

  // Tools re-open projects by id. Keep authorization and configuration live while
  // routing all file access in this async call chain to the verified checkout.
  private static checkout = new AsyncLocalStorage<{
    owner: string;
    project: Project;
    store: Store;
  }>();
  withWorktree<T>(owner: string, project: Project, work: () => T): T {
    return ProjectService.checkout.run({ owner, project, store: this.store }, work);
  }
  // A session checkout is only a file access scope, never a new project binding.
  private boundProject(id: string, userId: string): Project {
    const project = this.store.get<Project>('project', id, userId);
    if (!project) return fail(404, '项目不存在', 'PROJECT_NOT_FOUND');
    return { source: 'created', status: 'active', access: 'write', revision: 0, ...project };
  }
  get(id: string, userId: string): Project {
    const project = this.boundProject(id, userId);
    const scope = ProjectService.checkout.getStore();
    if (scope?.store === this.store && scope.owner === userId && scope.project.id === id) {
      if (scope.project.revision !== (project.revision ?? 0))
        return fail(409, '项目授权已变更，请重新打开工作树', 'PROJECT_AUTH_CHANGED');
      return { ...project, root: scope.project.root, rootIdentity: scope.project.rootIdentity };
    }
    return project;
  }
  list(userId: string) {
    return this.store
      .list<Project & { internalTaskId?: string }>('project', userId)
      .filter((p) => !p.internalTaskId)
      .map((p) => this.get(p.id, userId));
  }
  private savePauses(userId: string, id: string, pauses: ProjectCapabilityPauses) {
    if (Object.keys(pauses).length) this.store.put(pauseRecords, userId, { id, pauses });
    else this.store.remove(pauseRecords, id, userId);
    return pauses;
  }
  capabilityPauses(userId: string, id: string): ProjectCapabilityPauses {
    const pauses = this.store.get<PauseRecord>(pauseRecords, id, userId)?.pauses ?? {};
    // Repair stale IDs from older versions. A disabled, out-of-scope or offline
    // capability is still installed. Only the local catalogs are authoritative.
    let changed = false;
    for (const kind of ['mcp', 'skills'] as const) {
      const ids = pauses[kind];
      if (!ids?.some((key) => locallyManaged(kind, key))) continue;
      const installed = new Set(
        this.store.db
          .prepare(
            'SELECT id FROM records WHERE owner=? AND kind=? AND id IN (SELECT value FROM json_each(?))',
          )
          .all(userId, localRecords[kind], JSON.stringify(ids))
          .map((row) => row.id),
      );
      const retained = ids.filter((key) => !locallyManaged(kind, key) || installed.has(key));
      if (retained.length === ids.length) continue;
      changed = true;
      if (retained.length) pauses[kind] = retained;
      else delete pauses[kind];
    }
    return changed ? this.savePauses(userId, id, pauses) : pauses;
  }
  uninstallCapability(userId: string, kind: keyof typeof localRecords, capabilityId: string) {
    // Shared installations can have pauses in other projects, including archives.
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.remove(localRecords[kind], capabilityId, userId);
      for (const { id, pauses } of this.store.list<PauseRecord>(pauseRecords, userId)) {
        const ids = pauses[kind];
        if (!ids?.includes(capabilityId)) continue;
        const retained = ids.filter((key) => key !== capabilityId);
        if (retained.length) pauses[kind] = retained;
        else delete pauses[kind];
        this.savePauses(userId, id, pauses);
      }
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
  }
  setCapabilityPause(
    userId: string,
    id: string,
    kind: ProjectCapabilityKind,
    capabilityId: string,
    paused: boolean,
  ): ProjectCapabilityPauses {
    const project = this.get(id, userId);
    if (project.status === 'archived' || project.access === 'revoked')
      return fail(409, '请先恢复项目，再配置技能与工具', 'PROJECT_UNAVAILABLE');
    if (
      paused &&
      kind !== 'plugins' &&
      locallyManaged(kind, capabilityId) &&
      !this.store.get(localRecords[kind], capabilityId, userId)
    )
      return fail(404, '此技能或连接已卸载，请刷新列表', 'PROJECT_CAPABILITY_NOT_FOUND');
    const pauses = this.capabilityPauses(userId, id);
    const ids = new Set(pauses[kind]);
    if (paused) ids.add(capabilityId);
    else ids.delete(capabilityId);
    if (ids.size > 500) return fail(400, '此项目停用的能力已达上限', 'PROJECT_CAPABILITY_LIMIT');
    if (ids.size) pauses[kind] = [...ids];
    else delete pauses[kind];
    return this.savePauses(userId, id, pauses);
  }
  async identity(root: string) {
    const canonical = await realpath(root);
    const stat = await lstat(canonical, { bigint: true });
    if (!stat.isDirectory()) return fail(400, '请选择项目文件夹', 'PROJECT_DIRECTORY_INVALID');
    return { root: canonical, rootIdentity: { dev: String(stat.dev), ino: String(stat.ino) } };
  }
  async create(
    userId: string,
    input: {
      name: string;
      description: string;
      engine: string;
      expertTeamId?: Project['expertTeamId'];
      grantId?: string;
    },
    reservation?: { id: string; workId: string; check: () => void },
  ) {
    assertTeamEngine(input.expertTeamId, input.engine);
    // External directories belong to the user. Never scaffold or recursively clean them up.
    if (input.grantId !== undefined) {
      const { grantId, engine, ...metadata } = input;
      return this.connect(userId, grantId, { ...metadata, createEngine: engine });
    }
    const id = reservation?.id ?? randomUUID(),
      root = resolve(this.dataDir, 'workspaces', userId, id);
    if (reservation && !/^[a-f0-9-]{36}$/.test(id))
      fail(400, '无效的项目预留标识', 'PROJECT_RESERVATION_INVALID');
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    reservation?.check();
    const kind = 'personal-project-reservation';
    const prior = reservation && this.store.get<Directory & { workId: string }>(kind, id, userId);
    const readme =
      input.engine === '通用'
        ? `# ${input.name}\n\n${input.description || '一个新项目。'}\n`
        : `# ${input.name}\n\n${input.description || (input.expertTeamId ? '一个新的游戏项目。' : '一个新项目。')}\n\n引擎：${input.engine}\n`;
    // A retry may only resume our own recorded directory. An unexpected folder
    // with the same path must not be scaffolded, adopted, or recursively removed.
    if (!prior) await mkdir(root, { mode: 0o700 });
    try {
      const directory = await this.identity(root);
      if (reservation) {
        if (
          prior &&
          (prior.workId !== reservation.workId ||
            prior.root !== directory.root ||
            prior.rootIdentity.dev !== directory.rootIdentity.dev ||
            prior.rootIdentity.ino !== directory.rootIdentity.ino)
        )
          fail(409, '预留的项目目录已变更，请检查原目录。', 'PROJECT_DIRECTORY_CHANGED');
        if (!prior) this.store.put(kind, userId, { id, ...directory, workId: reservation.workId });
        reservation.check();
        if (this.store.get<Project>('project', id, userId)) {
          return this.requireAccess(id, userId, true, directory.root);
        }
      }
      const path = join(root, 'README.md');
      const files = prior ? await readdir(root) : [];
      if (!files.length) await writeFile(path, readme, { flag: 'wx', mode: 0o600 });
      else if (
        files.length !== 1 ||
        files[0] !== 'README.md' ||
        !(await lstat(path)).isFile() ||
        (await readFile(path, 'utf8')) !== readme
      )
        fail(409, '预留的项目目录已有其他文件，请检查后再继续。', 'PROJECT_DIRECTORY_CHANGED');
      const checked = await this.identity(root);
      if (
        checked.root !== directory.root ||
        checked.rootIdentity.dev !== directory.rootIdentity.dev ||
        checked.rootIdentity.ino !== directory.rootIdentity.ino
      )
        fail(409, '项目目录发生变化。', 'PROJECT_DIRECTORY_CHANGED');
      reservation?.check();
      return this.store.put<Project>('project', userId, {
        id,
        ...input,
        ...checked,
        source: 'created',
        status: 'active',
        access: 'write',
        revision: 1,
        createdAt: now(),
        updatedAt: now(),
      });
    } catch (error) {
      if (!reservation) await rm(root, { recursive: true, force: true });
      throw error;
    }
  }
  async requireAccess(id: string, userId: string, write = false, expectedRoot?: string) {
    let project = this.get(id, userId);
    if (project.status === 'archived')
      return fail(409, '项目已归档，请先恢复项目', 'PROJECT_ARCHIVED');
    if (project.access === 'revoked')
      return fail(403, '项目目录已断开，请在项目管理中重新授权', 'PROJECT_AUTH_REQUIRED');
    if (write && project.access !== 'write')
      return fail(403, '此项目为只读，请在桌面端授权读写', 'PROJECT_READ_ONLY');
    let current;
    try {
      current = await this.identity(project.root);
    } catch {
      return unavailable();
    }
    assertBinding(project, current, expectedRoot);
    if (!project.rootIdentity) {
      // Legacy prototypes only created managed directories. Do not silently
      // trust a legacy record that points outside its owner's workspace.
      const owned = resolve(await realpath(this.dataDir), 'workspaces', userId);
      if (!contains(owned, current.root) || current.root === owned)
        return fail(403, '该目录需要在桌面端重新授权', 'PROJECT_AUTH_REQUIRED');
      const bound = this.boundProject(id, userId);
      assertBinding(bound, current);
      if (bound.revision !== project.revision)
        return fail(409, '项目授权刚刚变更，请重试', 'PROJECT_AUTH_CHANGED');
      project = {
        ...bound,
        rootIdentity: current.rootIdentity,
        revision: (bound.revision || 0) + 1,
      };
      this.store.put('project', userId, project);
    }
    if (this.get(id, userId).revision !== project.revision)
      return fail(409, '项目授权刚刚变更，请重试', 'PROJECT_AUTH_CHANGED');
    return project;
  }
  async useFullAccess(id: string, userId: string) {
    const project = await this.requireAccess(id, userId);
    if (project.access !== 'read') return project;
    const bound = this.boundProject(id, userId);
    if (bound.revision !== project.revision)
      return fail(409, '项目授权刚刚变更，请重试', 'PROJECT_AUTH_CHANGED');
    assertBinding(bound, { root: project.root, rootIdentity: project.rootIdentity! });
    return this.store.put('project', userId, {
      ...bound,
      access: 'write' as const,
      revision: (project.revision || 0) + 1,
      updatedAt: now(),
    });
  }
  private assertNoOverlap(root: string, exceptId?: string) {
    for (const other of this.store.list<Project>('project')) {
      if (other.id === exceptId || !occupiesDirectory(other)) continue;
      if (contains(other.root, root) || contains(root, other.root))
        return fail(
          409,
          '目录与已连接项目重叠。请打开已有项目，或先在项目管理中归档该项目或断开目录。',
          'PROJECT_DIRECTORY_OVERLAP',
        );
    }
  }
  async grant(
    userId: string,
    directory: string,
    access: 'read' | 'write',
    projectId?: string,
    prepareDirectory = false,
  ): Promise<ProjectDirectoryGrant> {
    if (!isAbsolute(directory) || directory.includes('\0'))
      return fail(400, '请选择有效的项目目录', 'PROJECT_DIRECTORY_INVALID');
    const existing = projectId ? this.boundProject(projectId, userId) : undefined;
    if (prepareDirectory && (access !== 'write' || projectId))
      return fail(400, '新项目目录需要读写授权', 'PROJECT_DIRECTORY_INVALID');
    let selected, root: string;
    try {
      selected = await this.identity(directory);
      root = selected.root;
    } catch (error) {
      if (existing) return unavailable();
      if (!prepareDirectory || (error as NodeJS.ErrnoException).code !== 'ENOENT')
        return fail(400, '所选目录不可用，请重新选择项目文件夹', 'PROJECT_DIRECTORY_INVALID');
      const parent = await realpath(dirname(directory)).catch(() => null);
      if (!parent) return fail(400, '请先创建上级文件夹', 'PROJECT_DIRECTORY_INVALID');
      root = join(parent, basename(directory));
    }
    if (existing && selected) assertBinding(existing, selected);
    if (prepareDirectory && root !== directory)
      return fail(409, '目录路径已改变，请重新确认', 'PROJECT_DIRECTORY_CHANGED');
    const blockedRoots = [
      parse(root).root,
      homedir(),
      '/Users',
      '/Applications',
      '/System',
      '/Library',
      '/usr',
      '/bin',
      '/sbin',
      '/private',
      '/private/tmp',
      '/private/var',
      '/private/etc',
      '/etc',
      '/tmp',
      '/var',
      '/Volumes',
    ];
    if (blockedRoots.includes(root) || basename(root).startsWith('.'))
      return fail(400, '请选择具体的项目文件夹', 'PROJECT_DIRECTORY_INVALID');
    const privateRoot = await realpath(this.dataDir);
    if ((contains(privateRoot, root) || contains(root, privateRoot)) && existing?.root !== root)
      return fail(400, '运行数据目录不能作为项目目录', 'PROJECT_DIRECTORY_INVALID');
    this.assertNoOverlap(root, projectId);
    if (!selected) {
      try {
        await mkdir(root, { mode: 0o700 });
        selected = await this.identity(root);
      } catch {
        return fail(400, '无法创建项目目录，请检查路径和写入权限', 'PROJECT_DIRECTORY_INVALID');
      }
      if (selected.root !== root)
        return fail(409, '目录路径已改变，请重新确认', 'PROJECT_DIRECTORY_CHANGED');
    }
    let engine = existing?.engine;
    if (engine === undefined) {
      const entries = await readdir(root, { withFileTypes: true });
      const files = entries.filter((e) => e.isFile()).map((e) => e.name);
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      engine = await detectProjectEngine(root, files, dirs);
    }
    const token = randomBytes(32).toString('base64url'),
      expiresAt = new Date(Date.now() + 5 * 60000).toISOString();
    this.store.put<Grant>('project-grant', userId, {
      id: digest(token),
      ...selected,
      name: basename(root),
      engine,
      access,
      expiresAt,
      projectId,
    });
    for (const grant of this.store.list<Grant>('project-grant', userId))
      if (Date.parse(grant.expiresAt) < Date.now() - 86400000)
        this.store.remove('project-grant', grant.id, userId);
    return { grantId: token, root, name: basename(root), engine, access, expiresAt, projectId };
  }
  async connect(
    userId: string,
    token: string,
    input: {
      name?: string;
      description?: string;
      expertTeamId?: Project['expertTeamId'];
      createEngine?: string;
    },
    projectId?: string,
    busy?: () => boolean,
  ) {
    const grantId = digest(token);
    let grant = this.store.get<Grant>('project-grant', grantId, userId);
    if (!grant || grant.projectId !== projectId)
      return fail(403, '请通过桌面文件夹选择器授权此目录', 'PROJECT_GRANT_REQUIRED');
    if (input.createEngine !== undefined && grant.access !== 'write')
      return fail(403, '新项目目录需要读写授权', 'PROJECT_READ_ONLY');
    if (grant.usedProjectId && !projectId) return this.get(grant.usedProjectId, userId);
    if (!grant.usedProjectId && Date.parse(grant.expiresAt) <= Date.now())
      return fail(409, '目录选择已过期，请重新选择', 'PROJECT_GRANT_EXPIRED');
    const selected = await this.identity(grant.root).catch((error) => {
      if (projectId) return unavailable();
      throw error;
    });
    // Recheck after async filesystem work so concurrent submissions consume a
    // grant once and cannot create two projects for the same folder.
    grant = this.store.get<Grant>('project-grant', grantId, userId);
    if (!grant || grant.projectId !== projectId)
      return fail(403, '请通过桌面文件夹选择器授权此目录', 'PROJECT_GRANT_REQUIRED');
    const old = projectId ? this.boundProject(projectId, userId) : undefined;
    if (old) assertBinding(old, selected);
    if (
      selected.root !== grant.root ||
      selected.rootIdentity.dev !== grant.rootIdentity?.dev ||
      selected.rootIdentity.ino !== grant.rootIdentity?.ino
    )
      return fail(409, '所选目录已改变，请重新选择', 'PROJECT_DIRECTORY_CHANGED');
    if (grant.usedProjectId) return old ?? this.get(grant.usedProjectId, userId);
    if (Date.parse(grant.expiresAt) <= Date.now())
      return fail(409, '目录选择已过期，请重新选择', 'PROJECT_GRANT_EXPIRED');
    if (busy?.()) return fail(409, '请先停止项目中的运行，再修改目录权限', 'PROJECT_BUSY');
    this.assertNoOverlap(grant.root, projectId);
    const expertTeamId = input.expertTeamId === undefined ? old?.expertTeamId : input.expertTeamId;
    const engine = old?.engine ?? input.createEngine ?? grant.engine;
    assertTeamEngine(expertTeamId, engine);
    const project: Project = {
      ...old,
      id: old?.id || randomUUID(),
      name: input.name || old?.name || grant.name,
      description: input.description ?? old?.description ?? '',
      expertTeamId,
      engine,
      root: old?.root ?? selected.root,
      rootIdentity: old?.rootIdentity ?? selected.rootIdentity,
      source: old?.source ?? (input.createEngine === undefined ? 'imported' : 'created'),
      access: grant.access,
      status: old?.status || 'active',
      createdAt: old?.createdAt || now(),
      updatedAt: now(),
      revision: (old?.revision || 0) + 1,
    };
    this.store.db.exec('BEGIN');
    try {
      this.store.put('project', userId, project);
      this.store.put('project-grant', userId, { ...grant, usedProjectId: project.id });
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    return project;
  }
  patch(
    userId: string,
    id: string,
    patch: {
      name?: string;
      description?: string;
      expertTeamId?: Project['expertTeamId'];
      status?: 'active' | 'archived';
      access?: 'revoked';
    },
  ) {
    const project = this.boundProject(id, userId);
    if ('root' in patch || 'rootIdentity' in patch || 'id' in patch)
      return fail(400, '项目创建后不能修改目录绑定。', 'PROJECT_DIRECTORY_FIXED');
    assertTeamEngine(patch.expertTeamId, project.engine);
    const updated = {
      ...project,
      ...patch,
      revision: (project.revision || 0) + 1,
      updatedAt: now(),
    };
    // Restoring an archive does not go through grant/connect. Another project
    // may have claimed this folder or a parent/child in the meantime.
    if (!occupiesDirectory(project) && occupiesDirectory(updated))
      this.assertNoOverlap(project.root, project.id);
    return this.store.put<Project>('project', userId, updated);
  }
  async nativeTarget(userId: string, id: string, path?: string) {
    const project = await this.requireAccess(id, userId);
    return { path: path ? await projectPath(project.root, path) : project.root };
  }
}
