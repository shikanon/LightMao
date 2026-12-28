import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { LocalBootstrap, RunActivity, SessionView } from '../../../../packages/shared/types';
import type { ProjectArtifact } from '../../../../packages/shared/artifacts';
import { remarkTables } from '../components/MarkdownContent';
import { api, authenticatedFetch, post } from '../api';
import { messageFiles, type FileRange } from './message-files';
import { linkedProjectFile } from './project-preview-paths';

const parser = unified().use(remarkParse).use(remarkTables);
const supported =
  /\.(mp3|wav|m4a|aac|ogg|md|markdown|txt|log|csv|tsv|json|ya?ml|png|jpe?g|webp|gif|mp4|webm|mov|qt|pdf)$/i;
const chunkSize = 1536 * 1024;
const maxSize = 64 * 1024 * 1024;

async function numberedFiles({ first, last }: FileRange, session: SessionView) {
  const dir = first.slice(0, first.lastIndexOf('/') + 1);
  if (last.slice(0, last.lastIndexOf('/') + 1) !== dir) return [];
  const pattern = /^(\d{1,4})(?:[_ -].*)?(\.\w+)$/;
  const start = pattern.exec(first.slice(dir.length)),
    end = pattern.exec(last.slice(dir.length));
  if (
    !start ||
    !end ||
    start[2] !== end[2] ||
    !/\.(wav|mp3|m4a|aac|ogg)$/i.test(start[2]) ||
    +end[1] <= +start[1] ||
    +end[1] - +start[1] > 30
  )
    return [];
  const query = new URLSearchParams({ path: dir.slice(0, -1) || '.', sessionId: session.id });
  const entries = await api<{ name: string; type: string }[]>(
    '/local/projects/' + session.projectId + '/files?' + query,
  );
  const names = entries.filter((e) => e.type === 'file').map((e) => e.name);
  if (!names.includes(first.slice(dir.length)) || !names.includes(last.slice(dir.length)))
    return [];
  return names
    .filter((name) => {
      const match = pattern.exec(name);
      return (
        match &&
        match[1].length === start[1].length &&
        match[2] === start[2] &&
        +match[1] > +start[1] &&
        +match[1] < +end[1] &&
        !/[\\/]/.test(name)
      );
    })
    .sort()
    .map((name) => dir + name);
}

async function collect(session: SessionView) {
  const [local, runs] = await Promise.all([
    api<LocalBootstrap>('/local/bootstrap'),
    api<RunActivity[]>('/local/sessions/' + session.id + '/activity').catch(() => []),
  ]);
  const project = local.projects.find((p) => p.id === session.projectId);
  if (!project || project.status === 'archived' || project.access === 'revoked')
    throw Error('项目不可用');
  const root = session.worktree?.path || project.root;
  const outputs = new Map(runs.map((run) => [run.id, run.results?.files]));
  const manifest = new Map<string, string[]>();
  let remaining = 160,
    listings = 6;
  for (const m of session.messages.slice(-50).reverse()) {
    if (m.role !== 'assistant' || !remaining) continue;
    const { paths, ranges } = messageFiles(parser.parse(m.text.slice(0, 16000)), {
      root,
      files: m.runId ? outputs.get(m.runId) : undefined,
    });
    for (const range of ranges) {
      if (listings-- <= 0) break;
      for (const path of await numberedFiles(range, session).catch(() => []))
        if (linkedProjectFile(encodeURI(path), root) === path) paths.add(path);
    }
    const files = [...paths].filter((p) => supported.test(p)).slice(0, Math.min(40, remaining));
    if (files.length) manifest.set(m.id, files);
    remaining -= files.length;
  }
  return manifest;
}

// Bound to one signed-in renderer. Never forward a phone-supplied path to the Agent.
export class PhoneFiles {
  private catalog?: { key: string; until: number; files: Map<string, string[]> };
  private expiry?: ReturnType<typeof setTimeout>;
  private transfer?: {
    session: string;
    message: string;
    path: string;
    token: string;
    blob: Blob;
    until: number;
  };

  async list(session: SessionView, fresh = false) {
    const key = JSON.stringify([
      session.id,
      session.projectId,
      session.updatedAt,
      session.revision,
      session.messages.slice(-50).map((m) => m.id),
    ]);
    if (!fresh && this.catalog?.key === key && this.catalog.until > Date.now())
      return this.catalog.files;
    const files = await collect(session);
    this.catalog = { key, files, until: Date.now() + 30000 };
    return files;
  }

  async preview(session: SessionView, q: Record<string, unknown>) {
    const offset = Number(q.offset);
    if (
      typeof q.path !== 'string' ||
      typeof q.message !== 'string' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % chunkSize
    )
      throw Error('无效的文件请求');
    const path = q.path;
    if (offset === 0) {
      clearTimeout(this.expiry);
      this.transfer = undefined;
      const files = await this.list(session, true);
      if (!files.get(q.message)?.includes(path)) throw Error('文件已失效，请刷新会话');
      const item = await post<ProjectArtifact>(
        '/local/projects/' + session.projectId + '/artifacts',
        { path, sessionId: session.id },
      );
      if (item.bytes > maxSize) throw Error('手机预览最大 64 MiB，请在电脑查看');
      const response = await authenticatedFetch('/local/artifacts/' + item.id + '/content');
      if (!response.ok || Number(response.headers.get('content-length')) > maxSize)
        throw Error('无法读取预览');
      const blob = await response.blob();
      if (!blob.size || blob.size > maxSize) throw Error('文件为空或超出预览大小');
      this.transfer = {
        session: session.id,
        message: q.message,
        path,
        token: crypto.randomUUID(),
        blob,
        until: Date.now() + 180000,
      };
      this.expiry = setTimeout(() => {
        this.transfer = undefined;
      }, 180000);
    }
    const transfer = this.transfer;
    if (
      !transfer ||
      transfer.session !== session.id ||
      path !== transfer.path ||
      q.message !== transfer.message ||
      (offset && q.token !== transfer.token) ||
      transfer.until < Date.now() ||
      offset >= transfer.blob.size
    )
      throw Error('预览已过期，请重新打开');
    const { blob, token } = transfer;
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(Error('文件读取失败'));
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.readAsDataURL(blob.slice(offset, offset + chunkSize));
    });
    if (offset + chunkSize >= blob.size) {
      clearTimeout(this.expiry);
      this.transfer = undefined;
    }
    return { data, token, offset, size: blob.size };
  }
}
