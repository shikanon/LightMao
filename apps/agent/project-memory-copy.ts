import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, linkSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { createProjectContextDirectory } from './project-context-directory.ts';
import { join } from 'node:path';
import type { Store } from '../../packages/shared/store.ts';
import type { Project } from '../../packages/shared/types.ts';
import { memoryContentSha } from './memory-evidence.ts';
import type { MemoryConditions } from './memory-conditions.ts';

type Note = MemoryConditions & { title: string; body: string; category: string; approvalOrigin?: string };
type Reference = Pick<Note, 'title' | 'body' | 'appliesWhen' | 'withdrawWhen'>;
type Receipt = { id: string; projectId: string; sha256: string; bytes: number };
const kind = 'project-memory-copy-v1';

// An export, never a source of approval. Do not serialize evidence, private
// frontmatter, global preferences, conversation overrides or review drafts.
function document(title: string, notes: Note[], references: Reference[] = []) {
  if (!notes.length && !references.length) return;
  const lines = ['# ' + title, '', 'LightMao 根据本项目的记忆生成。手动修改后将保留此文件，最新内容可通过 `project_memory` 查询。', ''];
  const append = (note: Reference, heading: string) => {
    lines.push(heading + note.title.replace(/[\r\n]+/g, ' '), '');
    if (note.appliesWhen) lines.push('- 适用条件为' + note.appliesWhen);
    if (note.withdrawWhen) lines.push('- 撤回条件为' + note.withdrawWhen);
    if (note.appliesWhen || note.withdrawWhen) lines.push('');
    lines.push(note.body.trim(), '');
  };
  for (const note of notes) append(note, '## ');
  if (references.length) {
    lines.push('## Agent 的暂定经验', '', '以下经验只供本项目参考，使用前先核对当前情况。', '');
    for (const note of references) append(note, '### ');
  }
  return lines.join('\n');
}

// ProjectService.get can resolve to a task's temporary checkout. A portable
// copy belongs only to the persistent, authenticated primary directory.
function writable(store: Store, owner: string, project: Project) {
  const current = store.get<Project & { internalTaskId?: string }>('project', project.id, owner);
  if (!current || current.internalTaskId || current.status === 'archived' || current.access !== 'write' ||
      current.root !== project.root || current.revision !== project.revision || !current.rootIdentity ||
      current.rootIdentity.dev !== project.rootIdentity?.dev || current.rootIdentity.ino !== project.rootIdentity.ino)
    return false;
  const stat = lstatSync(current.root, { bigint: true });
  return stat.isDirectory() && String(stat.dev) === current.rootIdentity.dev &&
    String(stat.ino) === current.rootIdentity.ino && realpathSync.native(current.root) === current.root;
}

function stamp(stat?: BigIntStats) {
  return stat && [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':');
}
const identity = (path: string) => stamp(lstatSync(path, { bigint: true, throwIfNoEntry: false }));

/** Replace or retract only exact bytes previously published by this account
 * for this project. A pre-existing file is user-owned, even if it looks generated. */
async function publish(store: Store, owner: string, project: Project, filename: string, text?: string) {
  const id = memoryContentSha(JSON.stringify([owner, project.id, project.rootIdentity, filename]));
  const receipt = store.get<Receipt>(kind, id, owner);
  if (!text && !receipt) return;
  if (!writable(store, owner, project)) return;
  const directory = join(project.root, '.lightmao');
  if (!lstatSync(directory, { throwIfNoEntry: false })) {
    if (!text) return;
    createProjectContextDirectory(project.root);
  }
  const dir = lstatSync(directory, { bigint: true });
  const authorized = () => {
    if (!writable(store, owner, project)) return false;
    const current = lstatSync(directory, { bigint: true });
    return current.isDirectory() && current.ino === dir.ino && current.dev === dir.dev &&
      realpathSync.native(directory) === directory;
  };
  if (!authorized()) return;
  const path = join(directory, filename);
  const initial = identity(path);
  const sha256 = text && memoryContentSha(text);
  if (initial) {
    const stat = lstatSync(path);
    if (!receipt || receipt.projectId !== project.id || !stat.isFile() || stat.nlink !== 1 ||
        stat.size !== receipt.bytes || sha256 === receipt.sha256) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino || opened.dev !== stat.dev ||
          opened.size !== receipt.bytes || !authorized() || identity(path) !== initial) return;
      const data = Buffer.alloc(receipt.bytes + 1);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      if (bytesRead !== receipt.bytes ||
          createHash('sha256').update(data.subarray(0, bytesRead)).digest('hex') !== receipt.sha256) return;
    } finally {
      await file.close();
    }
  }
  if (!authorized() || identity(path) !== initial) return;
  if (!text || !sha256) {
    if (initial) unlinkSync(path);
    store.remove(kind, id, owner);
    return;
  }
  const temp = join(directory, '.' + randomUUID() + '.tmp');
  const file = await open(temp, 'wx', 0o600);
  try {
    let staged;
    try {
      if (!authorized()) return;
      await file.writeFile(text, 'utf8');
      staged = await file.stat({ bigint: true });
    } finally {
      await file.close();
    }
    if (!authorized() || identity(path) !== initial || staged.nlink !== 1n || identity(temp) !== stamp(staged)) return;
    if (initial) renameSync(temp, path);
    else linkSync(temp, path);
    store.put<Receipt>(kind, owner, { id, projectId: project.id, sha256, bytes: Buffer.byteLength(text) });
  } finally {
    if (authorized() && identity(temp)) unlinkSync(temp);
  }
}

export async function publishProjectMemoryCopy(
  store: Store, owner: string, project: Project, notes: Note[], references: Reference[],
) {
  const design = notes.filter(note =>
    ['architecture', 'design'].includes(note.category) ||
    (note.category === 'decisions' && note.approvalOrigin !== 'user-declaration'));
  for (const [filename, body] of [
    ['MEMORY.md', document('项目记忆', notes, references)],
    ['DESIGN.md', document('设计与决策', design)],
  ] as const) {
    // An unavailable sidecar must not fail the committed memory decision.
    // The next idle pass can retry independently for each file.
    await publish(store, owner, project, filename, body).catch(() => undefined);
  }
}
