import { imagePreviewLabel } from './image-context-budget.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Asset } from '../../packages/shared/types.ts';
import type { ConversationAttachmentService } from './conversation-attachments.ts';

type Pixels = Awaited<ReturnType<ConversationAttachmentService['readPixels']>>;

// Run-local projection. Never put encoded images into the session or a system prompt.
export function nativeImageContext(
  runId: string,
  refs: readonly { asset: Asset }[],
  read: (asset: Asset) => Promise<Pixels>,
  signal: AbortSignal,
) {
  const images = refs.map((r) => r.asset).filter((a) => a.mime.startsWith('image/'));
  const cache = new Map<string, Pixels | null>();
  return async (messages: AgentMessage[], enabled: boolean): Promise<AgentMessage[]> => {
    if (!enabled)
      return messages.map((m) =>
        (m.role === 'toolResult' || m.role === 'user') &&
        Array.isArray(m.content) &&
        m.content.some((p) => p.type === 'image')
          ? { ...m, content: m.content.filter((p) => p.type !== 'image') }
          : m,
      );
    if (!images.length) return messages;
    const index = messages.findLastIndex(
      (m) => m.role === 'user' && (m as { lightmaoRunId?: string }).lightmaoRunId === runId,
    );
    const user = messages[index];
    if (user?.role !== 'user' || typeof user.content !== 'string') return messages;
    const content: Pixels['content'] = [{ type: 'text', text: user.content }];
    const seen = new Set<string>();
    for (const m of messages)
      if (m.role === 'toolResult')
        for (const p of m.content) if (p.type === 'image') seen.add(p.data);
    // Decode serially to bound peak memory. A broken image must not block a text turn.
    for (const asset of images) {
      signal.throwIfAborted();
      if (!cache.has(asset.id)) cache.set(asset.id, await read(asset).catch(() => null));
      signal.throwIfAborted();
      const pixel = cache.get(asset.id)?.content.find((p) => p.type === 'image');
      if (!pixel) {
        content.push({
          type: 'text',
          text: '附件 ' + asset.id + ' 未能读取图片，请勿推测其内容。',
        });
      } else if (!seen.has(pixel.data)) {
        seen.add(pixel.data);
        content.push(
          {
            type: 'text',
            text: imagePreviewLabel(asset.id),
          },
          pixel,
        );
      }
    }
    return content.length === 1 ? messages : messages.with(index, { ...user, content });
  };
}
