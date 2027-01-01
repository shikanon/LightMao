import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { z } from 'zod';
import {
  musicFormats,
  musicPath,
  searchMusic,
  soundKinds,
  trackKind,
  type MusicCatalog,
} from '../../packages/shared/music.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { projectAssetImportMaxBytes } from './sandbox.ts';

export function musicIntent(prompt: string) {
  return /音效|环境音|拟音|音乐|配乐|歌曲|歌手|唱片|找歌|选歌|搜歌|乐曲|曲库|伴奏|纯音|插曲|主题曲|片尾曲|片头曲|音轨|这首歌|一首歌|首曲子|《[^》]+》.{0,6}演唱|\b(mv|bgm|sfx|music|soundtrack|song)\b/i.test(
    prompt,
  );
}
const result = (data: object, failed = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  details: failed ? { failed: true, outcome: 'failed' } : {},
});
export function musicTools(input: {
  catalog: (signal?: AbortSignal) => Promise<MusicCatalog>;
  apiUrl: string;
  token: string;
  root: string;
  executor: Pick<IsolatedExecutor, 'file'>;
  authorizeWrite?: () => Promise<void>;
  skillId?: string;
}): AgentTool[] {
  const fallback = input.skillId
    ? {
        skillId: input.skillId,
        next: '没有合适版本或用户还想比较时，读取该 Music Search 的 SKILL.md，用精简歌名或场景关键词 search 检索平台元数据。遵守本地、离线和指定来源限制。',
      }
    : { next: '没有合适版本时可在技能市场安装并启用 Music Search，跨平台查曲目资料。' };
  const tools: AgentTool[] = [
    {
      name: 'search_music',
      label: '搜索 LightMao 音乐库',
      description:
        '视频、MV 选曲或查音效先查官方声音库。soundKind 可选 bgm（背景配乐）、music（音乐）、sfx（音效）。按歌名、艺人或中文场景和氛围查找。只读。available=false 仅供参考，不能下载。无合适结果按 fallback 使用 Music Search。',
      parameters: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 240 }),
        soundKind: Type.Optional(Type.Union(soundKinds.map((k) => Type.Literal(k)))),
        availableOnly: Type.Optional(Type.Boolean()),
      }),
      async execute(_, args, signal) {
        try {
          const { query, availableOnly, soundKind } = z
            .object({
              query: z.string().trim().min(1).max(240),
              soundKind: z.enum(soundKinds).optional(),
              availableOnly: z.boolean().optional(),
            })
            .strict()
            .parse(args);
          const catalog = await input.catalog(signal);
          const matches = searchMusic(
            catalog.items.filter((t) => !soundKind || trackKind(t) === soundKind),
            query,
          ).filter((t) => !availableOnly || t.available);
          const items = matches.slice(0, 6);
          return result({
            source: 'LightMao',
            total: matches.length,
            items,
            canImport: !!input.authorizeWrite,
            fallback,
            next: items.some((t) => t.available)
              ? '核对场景、演唱者、版本和用途。用户需要使用音频时才能导入。'
              : '仅有参考信息或没有命中。可按 fallback 继续，或在用户授权的本地文件中查找。',
          });
        } catch (e) {
          return result({ error: e instanceof Error ? e.message : '曲库读取失败', fallback }, true);
        }
      },
    },
  ];
  if (input.authorizeWrite)
    tools.push({
      name: 'import_music',
      label: '导入官方配乐',
      executionMode: 'sequential',
      description:
        '将 search_music 命中且 available=true 的音频导入项目相对路径。保留原格式，不覆盖其他内容。工具会回读目标文件并比对 SHA-256，验证通过即可交付。仅作参考或搜索时无需导入。',
      parameters: Type.Object({
        id: Type.String({ maxLength: 64 }),
        sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        path: Type.String({ maxLength: 400 }),
      }),
      async execute(_, args, signal) {
        try {
          const { id, sha256, path } = z
            .object({
              id: z.string().regex(/^[a-z0-9-]{1,64}$/),
              sha256: z.string().regex(/^[a-f0-9]{64}$/),
              path: z.string().min(1).max(400),
            })
            .strict()
            .parse(args);
          const item = (await input.catalog(signal)).items.find(
            (t) => t.id === id && t.sha256 === sha256 && t.available,
          );
          if (!item) throw Error('未找到可用的同一版本，请重新检索。');
          if (
            !Object.hasOwn(musicFormats, item.format) ||
            extname(path).toLowerCase() !== '.' + item.format
          )
            throw Error('请使用原格式 .' + item.format);
          if (!(item.size > 0 && item.size <= projectAssetImportMaxBytes))
            throw Error('音频超出导入大小限制');
          const response = await fetch(input.apiUrl + musicPath + '/' + id + '/audio', {
            headers: { authorization: 'Bearer ' + input.token },
            redirect: 'error',
            signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(45000)]),
          });
          if (!response.ok || !response.body)
            throw Error('官方音乐读取失败 HTTP ' + response.status + '，请刷新曲库。');
          const chunks: Uint8Array[] = [];
          let length = 0;
          const reader = response.body.getReader();
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              length += part.value.length;
              if (length > item.size) throw Error('音频长度超出记录');
              chunks.push(part.value);
            }
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
          const bytes = Buffer.concat(chunks);
          if (length !== item.size || createHash('sha256').update(bytes).digest('hex') !== sha256)
            throw Error('音频校验失败，未导入');
          signal?.throwIfAborted();
          const saved = await input.executor.file<Record<string, unknown>>(
            input.root,
            true,
            'import_asset',
            { path, base64: bytes.toString('base64'), sha256, mime: musicFormats[item.format] },
            signal,
            input.authorizeWrite,
          );
          if (saved.sha256 !== sha256 || saved.path !== path || saved.bytes !== item.size)
            throw Error('项目导入回执不匹配，请核对目标文件后再操作');
          // Verify the committed project path through the same isolated worker.
          // A post-commit read failure must not be reported as a failed write.
          const disk = await input.executor
            .file<{ path: string; bytes: number; sha256: string }>(
              input.root,
              false,
              'hash_file',
              { path },
              signal,
            )
            .catch((e: unknown) => {
              throw Error(
                '文件已写入，但回读失败，请仅核对目标文件，不重复写入。' +
                  (e instanceof Error ? e.message : ''),
              );
            });
          if (disk.path !== path || disk.bytes !== item.size || disk.sha256 !== sha256)
            throw Error('写入后目标文件已变化，请保留现有文件并核对，不要覆盖。');
          return result({
            ...saved,
            verified: true,
            verification:
              '已从项目目标路径回读文件，大小和 SHA-256 与官方原件一致。导入与验收均已完成，可直接交付该路径和剪辑建议，无需再执行命令。',
            disk,
            id,
            title: item.title,
            soundKind: trackKind(item),
            tags: item.tags,
            version: item.version,
            seconds: item.seconds,
            format: item.format,
            description: item.description,
            artist: item.artist,
            usage: item.usage,
            sourceKind: 'official-music',
          });
        } catch (e) {
          return result({ error: e instanceof Error ? e.message : '配乐导入失败' }, true);
        }
      },
    });
  return tools;
}
