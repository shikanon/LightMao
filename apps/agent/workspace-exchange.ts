import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../../packages/shared/store.ts';
import type { WorkspaceRef } from '../../packages/shared/session-workspace.ts';
import type { SessionWorkspace } from './session-workspace.ts';
import { atomic } from './workspace-storage.ts';

const kind = 'workspace-exchange-v1';
type Entry = { id: string; owner: string; dev: string; ino: string };
const live = new Set<string>();

function pathParts(path: string) {
  if (typeof path !== 'string' || !path || path !== path.trim() || /[\\:\u0000-\u001f]/.test(path))
    throw Error('请使用有效的相对文件路径。');
  const parts = path.split('/');
  if (parts.some((p) => !p || /[. ]$/.test(p))) throw Error('文件路径不能跨越工作目录。');
  return parts;
}

function rootOf(dataDir: string, entry: Entry) {
  if (!/^[a-f0-9-]{36}$/.test(entry.id)) throw Error('临时目录标识无效。');
  const base = resolve(dataDir, 'workspace-exchanges');
  if (!lstatSync(base).isDirectory()) throw Error('临时目录根路径已被替换。');
  const root = join(base, entry.id);
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || String(stat.dev) !== entry.dev || String(stat.ino) !== entry.ino)
    throw Error('临时工作目录已变化。');
  return root;
}

function remove(db: DatabaseSync, dataDir: string, entry: Entry) {
  try {
    rmSync(rootOf(dataDir, entry), { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  db.prepare('DELETE FROM records WHERE kind=? AND owner=? AND id=?').run(
    kind,
    entry.owner,
    entry.id,
  );
}

/** Only registered temporary directories can be reclaimed. No project paths
 * or filenames supplied by a tool are used for recovery. */
export function recoverExchanges(store: Store, dataDir: string) {
  for (const row of store.db.prepare('SELECT owner,id,data FROM records WHERE kind=?').all(kind)) {
    if (live.has(String(row.id))) continue;
    try {
      const entry = JSON.parse(String(row.data)) as Entry;
      if (entry.owner === row.owner && entry.id === row.id) remove(store.db, dataDir, entry);
    } catch {
      /* A locked or unverified entry must not interrupt startup. */
    }
  }
}

// A stage names new files before the temporary path exists. Hand the model
// their absolute destinations, then accept only this exchange's outputs.
function outputManifest(directory: string, outputs: string[]) {
  const base = join(directory, 'outputs');
  const names = outputs.map(path => {
    if (isAbsolute(path)) {
      const local = relative(base, path);
      if (isAbsolute(local) || join(base, local) !== path) throw Error('输出不属于本次临时目录。');
      path = local.split(sep).join('/');
    }
    pathParts(path);
    return path;
  });
  if (new Set(names).size !== names.length) throw Error('请勿重复声明同一输出。');
  return names;
}

function readOutput(root: string, path: string) {
  const parts = pathParts(path);
  if (
    parts.some((p) => ['.cache', '__pycache__', 'node_modules', '.git'].includes(p)) ||
    /\.(?:tmp|pyc|cache)$/i.test(path)
  )
    throw Error('请从 outputs 清单移除缓存或临时文件。');
  let target = root;
  for (const segment of ['outputs', ...parts.slice(0, -1)]) {
    target = join(target, segment);
    if (!lstatSync(target).isDirectory()) throw Error('输出路径不能包含链接。');
  }
  target = join(target, parts.at(-1)!);
  const stat = lstatSync(target, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    relative(realpathSync(root), realpathSync(target)) !== relative(root, target)
  )
    throw Error('只能收集临时输出目录中的普通文件，不能使用链接。');
  const fd = openSync(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const check = () => {
      const s = fstatSync(fd, { bigint: true });
      if (
        !s.isFile() ||
        s.nlink !== 1n ||
        s.dev !== stat.dev ||
        s.ino !== stat.ino ||
        s.ctimeNs !== stat.ctimeNs ||
        s.size !== stat.size
      )
        throw Error('输出文件仍在变化，请等命令结束后再收集。');
    };
    check();
    const bytes = readFileSync(fd);
    check();
    if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes))
      throw Error('仅可收集 UTF-8 文本。二进制结果请先通过附件或资产工具保存。');
    return { path, text: bytes.toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

export class WorkspaceExchange {
  private active?: {
    entry: Entry;
    outputs: string[];
    sources: (WorkspaceRef & { path: string })[];
  };
  private closed = false;
  constructor(
    private files: SessionWorkspace,
    private dataDir: string,
  ) {}

  stage(input: WorkspaceRef[], outputs: string[] = []) {
    if (this.closed) throw Error('本次运行已结束。');
    if (!Array.isArray(input)) throw Error('请用 sources 指定输入文件版本。');
    if (!Array.isArray(outputs) || new Set(outputs).size !== outputs.length)
      throw Error('outputs 需要无重复的相对路径清单。');
    if (!this.active) outputs.forEach(pathParts);
    const sources = input.map((ref) => {
      if (!ref?.id || !Number.isSafeInteger(ref.version) || ref.version < 1)
        throw Error('需要确切的输入 id 和 version。');
      const { id, version, path } = this.files.get(ref);
      return { id, version, path, fixed: true };
    });
    if (this.active) {
      const directory = rootOf(this.dataDir, this.active.entry);
      outputs = outputManifest(directory, outputs);
      if (
        JSON.stringify(sources) !== JSON.stringify(this.active.sources) ||
        JSON.stringify(outputs) !== JSON.stringify(this.active.outputs)
      )
        throw Error('请先 collect 当前输出。');
      return { directory, sources, outputs: outputs.map(path => join(directory, 'outputs', path)) };
    }
    const base = resolve(this.dataDir, 'workspace-exchanges');
    mkdirSync(base, { recursive: true, mode: 0o700 });
    if (!lstatSync(base).isDirectory()) throw Error('临时目录根路径不能为链接。');
    const id = randomUUID(),
      directory = join(base, id);
    mkdirSync(directory, { mode: 0o700 });
    const stat = lstatSync(directory, { bigint: true });
    const { ownerId: owner, projectId, sessionId, runId } = this.files.scope;
    const entry = {
      id,
      owner,
      dev: String(stat.dev),
      ino: String(stat.ino),
      projectId,
      sessionId,
      runId,
    };
    try {
      this.files.db
        .prepare('INSERT INTO records(kind,owner,id,data) VALUES (?,?,?,?)')
        .run(kind, owner, id, JSON.stringify(entry));
      mkdirSync(join(directory, 'inputs'), { mode: 0o700 });
      mkdirSync(join(directory, 'outputs'), { mode: 0o700 });
      for (const ref of sources) {
        const file = join(directory, 'inputs', ...pathParts(ref.path));
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, this.files.text(ref), { flag: 'wx', mode: 0o400 });
      }
      this.active = { entry, sources, outputs: [...outputs] };
      live.add(id);
      return { directory, sources, outputs: outputs.map(path => join(directory, 'outputs', path)) };
    } catch (error) {
      remove(this.files.db, this.dataDir, entry);
      throw error;
    }
  }

  collect(outputs?: string[]) {
    const items = this.capture(outputs ?? this.active?.outputs);
    this.release();
    return { items };
  }

  private capture(outputs?: string[]) {
    const active = this.active;
    if (!active) throw Error('请先 stage 输入版本。');
    if (!Array.isArray(outputs) || new Set(outputs).size !== outputs.length)
      throw Error('outputs 需要无重复的相对路径清单。');
    const root = rootOf(this.dataDir, active.entry);
    const manifest = outputManifest(root, outputs).map((path) => readOutput(root, path));
    const sources = active.sources.map(({ id, version }) => ({ id, version, fixed: true }));
    const items = atomic(this.files.db, () =>
      manifest.map(({ path, text }) => {
        const base = active.sources.find((s) => s.path === path);
        const result = this.files.execute({
          action: 'candidate',
          path,
          text,
          sources,
          ...(base && { id: base.id, version: base.version }),
          operationId: active.entry.id + '/' + path,
        });
        if (!result.item) throw Error('候选未保存。');
        const { id, version } = result.item;
        return { id, version, path };
      }),
    );
    return items;
  }

  private release() {
    if (!this.active) return;
    const { entry } = this.active;
    this.active = undefined;
    live.delete(entry.id);
    remove(this.files.db, this.dataDir, entry);
  }
  close() {
    this.closed = true;
    // A failed or cancelled command can still have produced some valid files.
    // Finalization never enumerates the directory or depends on the full batch.
    try {
      for (const path of this.active?.outputs ?? []) {
        try {
          this.capture([path]);
        } catch {
          /* Missing, invalid or incomplete output. */
        }
      }
    } finally {
      this.release();
    }
  }
}
