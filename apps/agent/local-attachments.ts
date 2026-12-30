import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Store } from '../../packages/shared/store.ts';
import type { Asset } from '../../packages/shared/types.ts';

type Scope = { ownerId: string; projectId: string };
type Snapshot = {
  id: string;
  asset: Asset;
  retained?: boolean;
  transfer?: 'pending' | 'confirmed';
};
// This budget applies to whole-buffer decoders only. Staging, forwarding
// to a project, and making a read-only working copy all stream from disk.
export const attachmentDecodeBytes = 256 * 1024 * 1024;
const kind = 'conversation-local-attachment';
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const missing = () => Object.assign(Error('本机附件不存在或不属于当前项目'), { statusCode: 404 });

async function writeSnapshot(
  path: string,
  data: Buffer | AsyncIterable<Uint8Array>,
  mode: number,
  signal?: AbortSignal,
) {
  const digest = createHash('sha256');
  let size = 0;
  async function* chunks() {
    for await (const chunk of Buffer.isBuffer(data) ? [data] : data) {
      size += chunk.byteLength;
      digest.update(chunk);
      yield chunk;
    }
  }
  await writeFile(path, chunks(), { signal, flag: 'wx', mode });
  return { size, sha256: digest.digest('hex') };
}

export class LocalAttachments {
  private transfers = new Map<string, Promise<void>>();
  constructor(private options: { dataDir: string; store: Store; apiUrl: string }) {}

  private lookup(scope: Scope, id: string) {
    const row = this.options.store.get<Snapshot>(kind, id, scope.ownerId);
    if (row && row.asset.projectId !== scope.projectId) throw missing();
    return row;
  }
  list(scope: Scope) {
    return this.options.store
      .list<Snapshot>(kind, scope.ownerId)
      .filter((row) => row.asset.projectId === scope.projectId && row.retained)
      .map((row) => row.asset);
  }
  asset(scope: Scope, id: string) {
    return this.lookup(scope, id)?.asset;
  }
  retain(scope: Scope, ids: readonly string[]) {
    for (const id of ids) {
      const row = this.options.store.get<Snapshot>(kind, id, scope.ownerId);
      if (row?.asset.projectId === scope.projectId && !row.retained)
        this.options.store.put(kind, scope.ownerId, { ...row, retained: true });
    }
  }
  private path(id: string) {
    return join(this.options.dataDir, 'conversation-files', z.uuid().parse(id));
  }
  async stage(
    scope: Scope,
    id: string,
    name: string,
    mime: string,
    data: Buffer | AsyncIterable<Uint8Array>,
    expected?: Asset,
  ) {
    const destination = this.path(id);
    const parent = join(this.options.dataDir, 'conversation-files');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(parent, '.staging-'));
    try {
      const { size, sha256 } = await writeSnapshot(join(dir, 'snapshot'), data, 0o600);
      if (!size || ('truncated' in data && data.truncated))
        throw Object.assign(Error('附件为空或传输不完整，请重新选择'), { statusCode: 413 });
      const asset: Asset = {
        id,
        projectId: scope.projectId,
        name: name.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 180),
        mime,
        size,
        sha256,
        createdAt: new Date().toISOString(),
      };
      if (expected && (expected.size !== size || expected.sha256 !== asset.sha256))
        throw Error('本机附件与选中版本不符，未复制');
      const previous = this.asset(scope, id);
      if (
        previous &&
        previous.sha256 === asset.sha256 &&
        previous.name === asset.name &&
        previous.mime === mime
      )
        return previous;
      if (this.options.store.get(kind, id))
        throw Object.assign(Error('已选附件版本不同，请重新添加'), { statusCode: 409 });
      await rename(dir, destination);
      try {
        this.options.store.put(kind, scope.ownerId, { id, asset });
      } catch (error) {
        await rm(destination, { recursive: true, force: true });
        throw error;
      }
      return asset;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async copyToProject(source: Scope, id: string, target: Scope) {
    const asset = this.asset(source, id);
    if (!asset) throw missing();
    return this.stage(
      target,
      randomUUID(),
      asset.name,
      asset.mime,
      createReadStream(join(this.path(id), 'snapshot')),
      asset,
    );
  }
  async discard(scope: Scope, id: string) {
    const row = this.lookup(scope, id);
    if (!row || row.retained || row.transfer) return;
    return this.remove(scope, id);
  }
  // Only the personal namespace is erasable together with its transcript.
  // Copies retained by project sessions have a separate scope and identity.
  async erasePersonal(key: string, ids: readonly string[]) {
    const scope = { ownerId: key, projectId: key };
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        const row = this.lookup(scope, id);
        if (row && !row.transfer) await this.remove(scope, id);
      }),
    );
  }
  async expirePersonal(key: string, cutoff: number) {
    const rows = this.options.store.list<Snapshot>(kind, key);
    const scope = { ownerId: key, projectId: key };
    for (const row of rows) {
      if (row.asset.projectId === key && !row.retained && Date.parse(row.asset.createdAt) < cutoff)
        await this.discard(scope, row.id);
    }
  }
  private async remove(scope: Scope, id: string) {
    this.options.store.remove(kind, id, scope.ownerId);
    await rm(this.path(id), { recursive: true, force: true });
  }
  async readIfLocal(scope: Scope, id: string, signal?: AbortSignal) {
    return this.asset(scope, id) ? this.read(scope, id, signal) : undefined;
  }
  async read(scope: Scope, id: string, signal?: AbortSignal) {
    const asset = this.asset(scope, id);
    if (!asset) throw missing();
    if (asset.size > attachmentDecodeBytes)
      throw Error(
        '大附件已保留在本机。请用 analyze_attachment 的 view:file 取得只读副本，按需分段读取。',
      );
    const data = await readFile(join(this.path(id), 'snapshot'), { signal }).catch(() => {
      signal?.throwIfAborted();
      throw Error('本机附件已丢失或不可读，请重新选择原件');
    });
    if (data.length !== asset.size || hash(data) !== asset.sha256)
      throw Error('本机附件与选中版本不符，未继续读取，请重新选择原件');
    return { asset, data };
  }
  // Expose only a disposable copy, never the managed snapshot or the user's source path.
  async materialize(
    asset: Asset,
    data: Buffer | AsyncIterable<Uint8Array>,
    paths: Set<string>,
    signal?: AbortSignal,
  ) {
    const suffix = asset.name.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? '.bin';
    const root = join(this.options.dataDir, 'attachment-inputs');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const path = join(await realpath(root), randomUUID() + suffix);
    try {
      const { size, sha256 } = await writeSnapshot(path, data, 0o400, signal);
      if (size !== asset.size || sha256 !== asset.sha256)
        throw Error('本机附件与选中版本不符，未继续读取，请重新选择原件');
      paths.add(path);
      return path;
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
  }
  async workingCopy(scope: Scope, id: string, paths: Set<string>, signal?: AbortSignal) {
    const asset = this.asset(scope, id);
    if (!asset) throw missing();
    return this.materialize(
      asset,
      createReadStream(join(this.path(id), 'snapshot'), { signal }),
      paths,
      signal,
    );
  }
  async release(paths: Set<string>) {
    await Promise.allSettled([...paths].map((path) => rm(path, { force: true })));
    paths.clear();
  }

  async ensureCloud(scope: Scope & { token: string }, id: string, signal?: AbortSignal) {
    const row = this.lookup(scope, id);
    if (!row) return;
    if (!/^image\/(png|jpeg|webp|gif)$|^audio\/(x-)?wav$/i.test(row.asset.mime))
      throw Error('生成仅可按需使用可支持的图片或 WAV 附件，未上传原件');
    const existing = this.transfers.get(id);
    if (existing) return existing;
    const work = this.upload(scope, row, signal);
    this.transfers.set(id, work);
    try {
      await work;
    } finally {
      this.transfers.delete(id);
    }
  }
  private async upload(scope: Scope & { token: string }, row: Snapshot, signal?: AbortSignal) {
    const { id, asset } = row;
    const base = this.options.apiUrl.replace(/\/$/, '') + '/api/assets';
    const headers = { authorization: 'Bearer ' + scope.token };
    const bounded = AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
    let receipt: Asset | undefined;
    if (row.transfer) {
      const check = await fetch(base + '/' + id + '/preview', {
        headers,
        cache: 'no-store',
        redirect: 'error',
        signal: bounded,
      });
      if (check.ok) {
        receipt = ((await check.json()) as { asset: Asset }).asset;
        if (!receipt) throw Error('原上传回执不完整，未重复提交');
      } else if (check.status !== 404) throw Error('无法核实原附件上传状态，未重复提交');
      else if (row.transfer === 'confirmed') {
        throw Error('云端参考附件已被移除，请从回收站恢复或重新选择文件，未自动上传');
      } else {
        // Ask the service to verify just this intent. A missing preview alone cannot
        // distinguish a lost PUT receipt from a file the user moved to the trash.
        const checked = await fetch(base + '/reconcile', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
          redirect: 'error',
          signal: bounded,
        });
        if (!checked.ok) throw Error('无法核实原附件上传状态，未重复提交');
        const result = (await checked.json()) as { status?: string; asset?: Asset };
        if (result.status === 'trashed')
          throw Error('云端参考附件已在回收站，请恢复或重新选择文件，未自动上传');
        if (result.status === 'ready' && result.asset) receipt = result.asset;
        else if (result.status !== 'failed' && result.status !== 'missing')
          throw Error('原附件上传尚未确认，未重复提交');
      }
    }
    if (!receipt) {
      const { data } = await this.read(scope, id, bounded);
      const body = new FormData();
      body.append('file', new Blob([new Uint8Array(data)], { type: asset.mime }), asset.name);
      this.options.store.put(kind, scope.ownerId, { ...row, retained: true, transfer: 'pending' });
      const response = await fetch(base, {
        method: 'POST',
        body,
        redirect: 'error',
        signal: bounded,
        headers: { ...headers, 'x-lightmao-upload-intent': id },
      });
      if (!response.ok)
        throw Error('生成参考附件上传未完成（HTTP ' + response.status + '），未发起生成');
      receipt = (await response.json()) as Asset;
    }
    if (receipt.id !== id || receipt.sha256 !== asset.sha256 || receipt.size !== asset.size)
      throw Error('云端附件版本不匹配，未发起生成');
    if (row.transfer !== 'confirmed')
      this.options.store.put(kind, scope.ownerId, { ...row, retained: true, transfer: 'confirmed' });
  }
}

export function registerLocalAttachmentRoutes(
  app: FastifyInstance,
  files: LocalAttachments,
  authorize: (req: FastifyRequest, projectId: string) => Promise<Scope>,
  route = '/local/projects/:id/attachments',
) {
  type Project = { Params: { id: string } };
  type File = { Params: { id: string; assetId: string } };
  app.post<Project>(route, async (req, reply) => {
    const scope = await authorize(req, req.params.id);
    const id = z.uuid().parse(req.headers['x-lightmao-upload-intent']);
    const file = await req.file({ limits: { fileSize: Number.MAX_SAFE_INTEGER } });
    if (!file) return reply.code(400).send({ error: '请选择附件' });
    return files.stage(scope, id, file.filename, file.mimetype, file.file);
  });
  app.get<Project>(route, async (req) => files.list(await authorize(req, req.params.id)));
  app.get<File>(route + '/:assetId', async (req) => {
    const asset = files.asset(await authorize(req, req.params.id), req.params.assetId);
    if (!asset) throw missing();
    return { asset };
  });
  app.get<File>(route + '/:assetId/content', async (req, reply) => {
    const { asset, data } = await files.read(
      await authorize(req, req.params.id),
      req.params.assetId,
    );
    if (!/^image\/(png|jpeg|webp|gif)$/i.test(asset.mime))
      return reply.code(415).send({ error: '只支持图片预览' });
    return reply.type(asset.mime).header('Cache-Control', 'no-store').send(data);
  });
  app.delete<File>(route + '/:assetId', async (req) => {
    await files.discard(await authorize(req, req.params.id), req.params.assetId);
    return { ok: true };
  });
}
