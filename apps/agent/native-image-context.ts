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
  previews?: Map<string, string>,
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
    if (user?.role !== 'user') return messages;
    const content =
      typeof user.content === 'string'
        ? [{ type: 'text' as const, text: user.content }]
        : [...user.content];
    const originalLength = content.length;
    const seen = new Set<string>();
    for (const part of content) if (part.type === 'image') seen.add(part.data);
    for (const m of messages)
      if (m.role === 'toolResult')
        for (const p of m.content) if (p.type === 'image') seen.add(p.data);
    // Decode serially to bound peak memory. A broken image must not block a text turn.
    for (const asset of images) {
      signal.throwIfAborted();
      if (!cache.has(asset.id)) cache.set(asset.id, await read(asset).catch(() => null));
      signal.throwIfAborted();
      const pixel = cache.get(asset.id)?.content.find((p) => p.type === 'image');
      if (pixel) previews?.set(asset.id, pixel.data);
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
    return content.length === originalLength
      ? messages
      : messages.with(index, { ...user, content });
  };
}

// Count exact preview matches in the serialized HTTP request, including cases
// where a tool already supplied the same pixels. Never persist the encoded data.
export function attachmentDelivery(
  body: string,
  previews: Map<string, string>,
  count: number,
  reason?: string,
) {
  const payload = JSON.parse(body);
  const images = new Set<string>();
  let total = 0;
  for (const message of payload.messages ?? payload.input ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const url =
        part.type === 'input_image'
          ? part.image_url
          : part.type === 'image_url'
            ? part.image_url?.url
            : undefined;
      if (typeof url !== 'string') continue;
      total++;
      if (url.startsWith('data:image/jpeg;base64,'))
        images.add(url.slice('data:image/jpeg;base64,'.length));
    }
  }
  const matched = [...previews.values()].filter((data) => images.has(data));
  const missing = count - matched.length;
  return {
    attachments: count,
    included: matched.length,
    uniquePreviews: new Set(matched).size,
    requestImages: total,
    ...(missing > 0
      ? {
          reason:
            reason || (previews.size < count ? '部分图片未能读取或解码' : '部分预览未进入最终请求'),
        }
      : {}),
  };
}
