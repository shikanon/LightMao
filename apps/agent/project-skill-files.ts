import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { skillScope } from '../../packages/shared/expert-teams.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { Project, Skill, SkillSummary } from '../../packages/shared/types.ts';
import { digest, resourcePath, skillSummary } from '../../packages/skills/format.ts';
import type { LocalSkills } from './skills.ts';
import { createProjectContextDirectory } from './project-context-directory.ts';

type Binding = Pick<Project, 'id' | 'root' | 'rootIdentity' | 'access' | 'status' | 'revision'>;
type CloudReader = (id: string) => Promise<Skill>;
type Copy = { path: string; sha256: string; bytes: number };
type Entry = { id: string; version: string; folder: string; files: Copy[] };
type Receipt = { id: string; entries: Entry[] };

const kind = 'project-skill-files';
const receiptId = (owner: string, project: Binding) =>
  digest(
    JSON.stringify([
      owner,
      project.id,
      project.root,
      project.rootIdentity?.dev,
      project.rootIdentity?.ino,
    ]),
  );
const eligible = (project: Binding) =>
  project.access === 'write' && project.status !== 'archived' && !!project.rootIdentity;
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

// A project may already contain a .lightmao directory, hand-written skills or
// symlinks. Never create a directory recursively through an unchecked component.
async function directory(root: string, parts: string[], create: boolean) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    let stat = await lstat(path).catch(missing);
    if (!stat && create) {
      if (path === join(root, '.lightmao')) createProjectContextDirectory(root);
      else
        await mkdir(path, { mode: 0o700 }).catch((error) => {
          if (error.code !== 'EEXIST') throw error;
        });
      stat = await lstat(path);
    }
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
  }
  return path;
}

function components(path: string) {
  const parts = resourcePath(path).split('/');
  if (
    process.platform === 'win32' &&
    parts.some((part) =>
      /[<>"|?*]|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?: *\.|$)/i.test(
        part,
      ),
    )
  )
    throw Error('技能文件路径不适用于 Windows');
  return parts;
}

async function unchanged(path: string, copy: Copy) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size !== copy.bytes) return false;
    const buffer = Buffer.alloc(copy.bytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const after = await lstat(path);
    return (
      bytesRead === copy.bytes &&
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.ctimeMs === after.ctimeMs &&
      digest(buffer.subarray(0, bytesRead)) === copy.sha256
    );
  } finally {
    await file.close();
  }
}

async function updateFile(
  root: string,
  folder: string,
  copy: Copy,
  previous?: Copy,
  bytes?: Buffer,
) {
  const parts = components(copy.path);
  const name = parts.pop()!;
  const parent = await directory(root, ['.lightmao', 'skills', folder, ...parts], !!bytes);
  if (!parent) return;
  const path = join(parent, name);
  const stat = await lstat(path).catch(missing);
  if (!stat) {
    if (!bytes) return;
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    return true;
  }
  if (!previous || !stat.isFile() || stat.nlink !== 1) return;
  if (bytes && previous.sha256 === copy.sha256) return true;
  if (!bytes) {
    if (await unchanged(path, previous)) await unlink(path);
    return;
  }
  const temp = join(parent, '.' + randomUUID() + '.tmp');
  await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
  try {
    if (!(await unchanged(path, previous))) return;
    await rename(temp, path);
    return true;
  } finally {
    await unlink(temp).catch(missing);
  }
}

// Prune only files listed in our private receipt and only empty directories.
// A project file can never authorize cleanup, even if it looks like a manifest.
async function retire(root: string, entry: Entry, keep?: Set<string>) {
  const directories = new Set<string>(keep ? [] : [entry.folder]);
  for (const file of entry.files) {
    if (keep?.has(file.path)) continue;
    await updateFile(root, entry.folder, file, file);
    const parts = [entry.folder, ...components(file.path)];
    for (let i = parts.length - 1; i > (keep ? 1 : 0); i--)
      directories.add(parts.slice(0, i).join('/'));
  }
  for (const folder of [...directories].sort((a, b) => b.length - a.length)) {
    const dir = await directory(root, ['.lightmao', 'skills', ...folder.split('/')], false);
    if (dir)
      await rmdir(dir).catch((error) => {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      });
  }
}

function label(skill: SkillSummary) {
  const name = (skill.slug || skill.name)
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .slice(0, 64)
    .replace(/^-+|-+$/g, '');
  return !name || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name) ? 'skill' : name;
}

/** Mirror project-owned skills. Discovery and execution still go through
 * skillAvailable and createSkillReader: a file never grants permission. */
export class ProjectSkillFiles {
  private queues = new Map<string, Promise<void>>();
  constructor(
    private store: Store,
    private local: LocalSkills,
  ) {}

  // Pausing alters discovery, not ownership. Keep paused copies available for inspection.
  private byProject(owner: string, summaries: readonly SkillSummary[]) {
    const groups = new Map<string, SkillSummary[]>();
    for (const skill of [...this.local.list(owner), ...summaries]) {
      const scope = skillScope(skill);
      if (scope.kind !== 'project') continue;
      const group = groups.get(scope.projectId) ?? [];
      group.push(skill);
      groups.set(scope.projectId, group);
    }
    return groups;
  }

  async syncAll(
    owner: string,
    projects: readonly Binding[],
    summaries: readonly SkillSummary[],
    cloud: CloudReader,
  ) {
    const groups = this.byProject(owner, summaries);
    // A previous receipt requires cleanup even when the last skill was removed.
    // Select only IDs so bootstrap never decodes unrelated resource manifests.
    const rows = this.store.db
      .prepare('SELECT id FROM records WHERE kind=? AND owner=?')
      .all(kind, owner);
    if (!groups.size && !rows.length && !this.queues.size) return;
    const receipts = new Set(rows.map((row) => row.id));
    const pending: Promise<void>[] = [];
    for (const project of projects) {
      if (!eligible(project)) continue;
      const scoped = groups.get(project.id);
      const id = receiptId(owner, project);
      if (!scoped && !receipts.has(id) && !this.queues.has(id)) continue;
      pending.push(this.enqueue(owner, project, scoped ?? [], cloud, id));
    }
    const results = await Promise.allSettled(pending);
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, '部分项目未能同步技能副本');
  }

  async sync(
    owner: string,
    project: Binding,
    summaries: readonly SkillSummary[],
    cloud: CloudReader,
  ) {
    if (!eligible(project)) return;
    const scoped = this.byProject(owner, summaries).get(project.id) ?? [];
    return this.enqueue(owner, project, scoped, cloud, receiptId(owner, project));
  }

  private async enqueue(
    owner: string,
    project: Binding,
    scoped: readonly SkillSummary[],
    cloud: CloudReader,
    id: string,
  ) {
    const prior = this.queues.get(id) ?? Promise.resolve();
    const next = prior
      .catch(() => {})
      .then(() => this.reconcile(owner, project, scoped, cloud, id));
    this.queues.set(id, next);
    try {
      await next;
    } finally {
      if (this.queues.get(id) === next) this.queues.delete(id);
    }
  }

  private async reconcile(
    owner: string,
    project: Binding,
    scoped: readonly SkillSummary[],
    cloud: CloudReader,
    id: string,
  ) {
    const receipt = this.store.get<Receipt>(kind, id, owner);
    if (!scoped.length && !receipt) return;
    const entries = new Map(receipt?.entries.map((entry) => [entry.id, entry]));
    const root = project.root;
    const check = async () => {
      const stat = await lstat(root, { bigint: true });
      const resolved = await realpath(root);
      const expected = project.rootIdentity;
      const current = this.store.get<Project & { internalTaskId?: string }>(
        'project',
        project.id,
        owner,
      );
      if (
        !stat.isDirectory() ||
        resolved !== root ||
        !expected ||
        String(stat.dev) !== expected.dev ||
        String(stat.ino) !== expected.ino ||
        !current ||
        current.internalTaskId ||
        current.root !== root ||
        current.rootIdentity?.dev !== expected.dev ||
        current.rootIdentity.ino !== expected.ino ||
        (project.revision !== undefined && (current.revision ?? 0) !== project.revision) ||
        current.status === 'archived' ||
        current.access === 'read' ||
        current.access === 'revoked'
      )
        throw Error('项目目录或权限已变化，未同步技能副本');
    };
    await check();
    const base = await directory(root, ['.lightmao', 'skills'], scoped.length > 0);
    if (!base) {
      if (!scoped.length) this.store.remove(kind, id, owner);
      return;
    }
    const save = () =>
      entries.size
        ? this.store.put(kind, owner, { id, entries: [...entries.values()] })
        : this.store.remove(kind, id, owner);
    for (const entry of entries.values()) {
      if (scoped.some((skill) => skill.id === entry.id)) continue;
      await retire(root, entry);
      entries.delete(entry.id);
      save();
    }
    const failures: unknown[] = [];
    for (const skill of scoped) {
      const previous = entries.get(skill.id);
      const version = skill.sha256;
      if (!version) continue;
      if (previous?.version === version) {
        const folder = await directory(root, ['.lightmao', 'skills', previous.folder], false);
        if (folder && (await lstat(join(folder, 'SKILL.md')).catch(missing))) continue;
      }
      const sources = await this.sources(owner, skill, cloud).catch((error) => {
        failures.push(error);
      });
      if (!sources) continue;
      await check();
      if (!(await directory(root, ['.lightmao', 'skills'], false))) return;
      const name = label(skill);
      const alternate = name + '-' + digest(id + skill.id).slice(0, 10);
      let folder = previous?.folder === alternate ? alternate : name;
      if (previous?.folder !== folder && (await lstat(join(base, folder)).catch(missing))) {
        folder = alternate;
        if (await lstat(join(base, folder)).catch(missing)) continue;
      }
      const shared = previous?.folder === folder;
      const files: Copy[] = [];
      for (const { path, bytes } of sources) {
        const copy = { path, bytes: bytes.length, sha256: digest(bytes) };
        const prior = shared ? previous.files.find((file) => file.path === path) : undefined;
        // Never record a skipped write, even when a user file matches the new version.
        if (await updateFile(root, folder, copy, prior, bytes)) files.push(copy);
      }
      if (previous)
        await retire(
          root,
          previous,
          shared ? new Set(sources.map((file) => file.path)) : undefined,
        );
      entries.set(skill.id, { id: skill.id, version, folder, files });
      save();
    }
    if (failures.length) throw new AggregateError(failures, '部分技能源文件暂不可用');
  }

  private async sources(owner: string, skill: SkillSummary, cloud: CloudReader) {
    if (skill.origin !== 'local') {
      const current = await cloud(skill.id);
      if (current.id !== skill.id || skillSummary(current).sha256 !== skill.sha256) return;
      return [{ path: 'SKILL.md', bytes: Buffer.from(current.content) }];
    }
    const current = this.local.get(owner, skill.id);
    const result: { path: string; bytes: Buffer }[] = [];
    for (const { path } of current.manifest) {
      const { bytes } = await this.local.file(owner, skill.id, path, skill.sha256);
      result.push({ path, bytes });
    }
    return result;
  }
}
