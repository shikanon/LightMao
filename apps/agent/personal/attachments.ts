import { randomUUID } from 'node:crypto';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { Asset } from '../../../packages/shared/types.ts';
import { attachmentDecodeBytes, type LocalAttachments } from '../local-attachments.ts';
import { attachmentText } from '../attachment-document.ts';
import { stillPreview } from '../still-image.ts';
import { type Account, reject } from './account.ts';

// Personal snapshots use a separate owner namespace. No project can list a
// draft, and assigning work to two projects never implicitly shares a file.
export class PersonalFiles {
  constructor(readonly local: LocalAttachments) {}
  scope(a: Account) {
    return { ownerId: a.key, projectId: a.key };
  }
  assets(a: Account, ids: string[]) {
    return ids.map(
      (id) => this.local.asset(this.scope(a), id) ?? reject(404, '个人附件已过期，请重新选择。'),
    );
  }
  async context(a: Account, assets: Asset[], signal: AbortSignal) {
    const images: ImageContent[] = [];
    const files: {
      name: string;
      size: number;
      excerpt?: string;
      image?: number;
      unavailable?: boolean;
    }[] = [];
    let remaining = 8000;
    for (const asset of assets) {
      const file = { name: asset.name, size: asset.size };
      if (asset.size > attachmentDecodeBytes) {
        files.push({ ...file, unavailable: true });
        continue;
      }
      const { data } = await this.local.read(this.scope(a), asset.id, signal);
      try {
        if (/^image\/(png|jpeg|webp|gif)$/.test(asset.mime)) {
          const preview = await stillPreview(data, 256000, signal);
          images.push({
            type: 'image',
            mimeType: 'image/jpeg',
            data: preview.bytes.toString('base64'),
          });
          files.push({ ...file, image: images.length });
        } else if (remaining > 0) {
          const excerpt = (await attachmentText(asset.name, data, signal)).slice(0, remaining);
          remaining -= excerpt.length;
          files.push({ ...file, excerpt });
        } else files.push({ ...file, unavailable: true });
      } catch {
        signal.throwIfAborted();
        files.push({ ...file, unavailable: true });
      }
    }
    return { images, files };
  }
  async bind(a: Account, projectId: string, ids: string[], check: () => void, discussion?: string) {
    const scope = { ownerId: a.owner, projectId };
    const staged: string[] = [];
    const discard = () => Promise.all(staged.map((id) => this.local.discard(scope, id)));
    try {
      for (const id of ids) {
        check();
        const copy = await this.local.copyToProject(this.scope(a), id, scope);
        staged.push(copy.id);
        check();
      }
      if (discussion) {
        check();
        const content = '个人助手讨论稿，仅作参考。执行范围以用户本次要求为准。\n\n' + discussion;
        const copy = await this.local.stage(
          scope,
          randomUUID(),
          '轻喵讨论稿.md',
          'text/markdown',
          Buffer.from(content),
        );
        staged.push(copy.id);
      }
      check();
      return { ids: staged, discard };
    } catch (e) {
      await discard();
      throw e;
    }
  }
  async forget(a: Account, ids: string[]) {
    await this.local.erasePersonal(a.key, ids);
  }
  async draft(a: Account, text: string, revision: number, ids: string[], replyTo?: string) {
    const previous = a.draft();
    if (replyTo) {
      const ref = a.get<import('./account.ts').RecordMessage>('message', replyTo);
      if (!ref || ref.hidden) reject(409, '引用的消息已经失效，请取消引用或重新选择。');
    }
    const attachments = this.assets(a, ids);
    const current = a.transaction(() => {
      const value = a.saveDraft({ text, revision, attachments, replyTo });
      this.local.retain(this.scope(a), ids);
      return value;
    });
    const removed = previous.attachments.map((item) => item.id).filter((id) => !ids.includes(id));
    if (removed.length) {
      const referenced = new Set(
        a
          .list<import('./account.ts').RecordMessage>('message')
          .flatMap((m) => m.attachments?.map((f) => f.id) ?? []),
      );
      await this.forget(
        a,
        removed.filter((id) => !referenced.has(id)),
      );
    }
    return current;
  }
}
