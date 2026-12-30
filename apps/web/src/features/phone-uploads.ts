import type { Asset, SessionView } from '../../../../packages/shared/types';
import { api, currentAuthUser } from '../api';

type Incoming = { name: string; mime: string; parts: Blob[]; bytes: number; complete: boolean };
type Batch = { session: string; token: string; files: Incoming[]; bytes: number };

const maxBytes = 64 * 1024 * 1024;

// A phone may supply file bytes, never a desktop path or an existing asset ID.
// Limit the renderer to one temporary batch and consume its handle exactly once.
export class PhoneUploads {
  private batch?: Batch;
  private expiry?: ReturnType<typeof setTimeout>;

  clear() {
    clearTimeout(this.expiry);
    this.batch = undefined;
  }

  append(session: string, q: Record<string, unknown>) {
    const offset = Number(q.offset);
    const index = Number(q.index);
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= 8 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof q.data !== 'string' ||
      !q.data ||
      q.data.length > 87384 ||
      (q.last !== '1' && q.last !== '0')
    )
      throw Error('附件分块无效');
    const encoded = q.data.replaceAll('-', '+').replaceAll('_', '/');
    const data = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    if (!data.length || data.length > 65536 || (q.last === '0' && data.length !== 65536))
      throw Error('附件分块长度无效');
    if (!q.token && !index && !offset) {
      this.clear();
      this.batch = { session, token: crypto.randomUUID(), files: [], bytes: 0 };
    } else if (!this.batch || q.token !== this.batch.token || session !== this.batch.session)
      throw Error('附件已过期，请重新发送');
    const batch = this.batch;
    if (batch.bytes + data.length > maxBytes) throw Error('每条消息的附件合计不能超过 64 MiB');
    if (!offset && index === batch.files.length && (!index || batch.files[index - 1].complete)) {
      if (
        typeof q.name !== 'string' ||
        !q.name.trim() ||
        q.name.length > 180 ||
        /[\\/\x00-\x1f]/.test(q.name) ||
        /^\.{1,2}$/.test(q.name)
      )
        throw Error('附件名称无效');
      const mime =
        typeof q.mime === 'string' && /^[\w.+-]{1,60}\/[\w.+-]{1,100}$/.test(q.mime)
          ? q.mime
          : 'application/octet-stream';
      batch.files.push({ name: q.name, mime, parts: [], bytes: 0, complete: false });
    }
    const file = batch.files[index];
    if (!file || file.complete || offset !== file.bytes)
      throw Error('附件传输顺序异常，请重新发送');
    file.parts.push(new Blob([data]));
    file.bytes += data.length;
    file.complete = q.last === '1';
    batch.bytes += data.length;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.clear(), 120000);
    return { token: batch.token, offset: file.bytes };
  }

  async stage(session: SessionView, token: unknown, owner: string) {
    const batch = this.batch;
    if (
      !batch ||
      token !== batch.token ||
      session.id !== batch.session ||
      !batch.files.length ||
      batch.files.some((f) => !f.complete)
    )
      throw Error('附件不完整，请重新发送');
    this.clear();
    const path = '/local/projects/' + encodeURIComponent(session.projectId) + '/attachments';
    const ids: string[] = [];
    try {
      for (const file of batch.files) {
        if (currentAuthUser() !== owner) throw Error('请重新配对');
        const body = new FormData();
        body.append('file', new Blob(file.parts, { type: file.mime }), file.name);
        const id = crypto.randomUUID();
        const asset = await api<Asset>(path, {
          method: 'POST',
          body,
          headers: { 'x-lightmao-upload-intent': id },
        });
        if (asset.id !== id || asset.size !== file.bytes) throw Error('电脑接收附件失败');
        ids.push(id);
      }
      return ids;
    } catch (error) {
      if (currentAuthUser() === owner)
        await Promise.all(
          ids.map((id) => api(path + '/' + id, { method: 'DELETE' }).catch(() => {})),
        );
      throw error;
    }
  }
}
