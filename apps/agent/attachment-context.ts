import { attachmentDecodeBytes } from './local-attachments.ts';
import { officeAttachment, textAttachment } from './attachment-document.ts';
import type { Asset } from '../../packages/shared/types.ts';

export function isWavAttachment(asset: Pick<Asset, 'mime' | 'name'>) {
  return /^audio\/(?:wav|x-wav|wave|vnd\.wave)$/i.test(asset.mime) || /\.wav$/i.test(asset.name);
}

/** Data for already selected attachments, not proof that their contents were
 * inspected. Keep the exact tool identity alongside the human file name. */
export function conversationAttachmentContext(
  previews: { asset: Asset; text: string | null }[],
  available: boolean,
  retainedAssetIds: readonly string[] = [],
  unavailable: { assetId: string; reason: string }[] = [],
) {
  const attachments = previews.map(({ asset, text }) => {
    const image =
      /^image\/(png|jpeg|webp|gif)$/.test(asset.mime) ||
      /\.(png|jpe?g|webp|gif)$/i.test(asset.name);
    const video = /^video\//.test(asset.mime) || /\.(mp4|mov|qt|webm|m4v)$/i.test(asset.name);
    const audio = isWavAttachment(asset);
    const document = textAttachment.test(asset.name) || officeAttachment.test(asset.name);
    return {
      assetId: asset.id,
      name: asset.name,
      mime: asset.mime,
      bytes: asset.size,
      sha256: asset.sha256,
      kind: audio ? 'audio' : video ? 'video' : image ? 'image' : document ? 'text' : 'file',
      inspectTool: available ? 'analyze_attachment' : null,
      contentObserved: false,
      ...(text !== null ? { textPreview: text.slice(0, 12000), previewOnly: true } : {}),
      ...(!available
        ? { note: '当前未启用附件分析工具。' }
        : asset.size > attachmentDecodeBytes
          ? {
              note: '大附件原件已保留。用 analyze_attachment 传 assetId 和 view="file" 取得本机只读副本，按需分段读取或上传。',
            }
          : audio
            ? { note: '用完整assetId核对真实WAV音轨，音频结果只覆盖此素材。' }
            : video
              ? {
                  note: '用完整assetId读取这份视频；分析提供带真实时间戳的采样帧，不代表连续动画或音频验收。',
                }
              : image
                ? { note: '用完整assetId读取真实图像；文件名不是内容证据。' }
                : !document
                  ? {
                      note: '可按需获取本机副本，自主选择读取方式。不要根据文件名推测。',
                    }
                  : { note: '可用 analyze_attachment 分页提取正文，按 nextOffset 续读。' }),
    };
  });
  const current = new Set([...attachments, ...unavailable].map((item) => item.assetId));
  const retained = [...new Set(retainedAssetIds.toReversed())]
    .filter((id) => !current.has(id))
    .slice(0, 8)
    .reverse();
  return JSON.stringify({
    attachments,
    ...(unavailable.length
      ? {
          unavailable,
          previewWarning: '预览失败不代表其他附件不可读。按原 assetId 核实，未读内容不得推测。',
        }
      : {}),
    ...(retained.length
      ? {
          earlierSelectedAttachments: retained.map((assetId) => ({
            assetId,
            contentObserved: false,
          })),
          earlierNote:
            '这些ID来自本会话既往明确引用，不是本条新增附件；按需核对原文件，不能从ID推断内容。',
        }
      : {}),
  }).replaceAll('<', '\\u003c');
}
