import { createHash } from 'node:crypto';
import type { capabilityGuides } from './capability-guides.ts';
import { readPageLimit, serializeReadPage } from './read-page-limit.ts';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Skill, SkillSummary } from '../../packages/shared/types.ts';
import type { LocalSkills } from './skills.ts';
import {
  skillSummary,
  textPage,
  resourcePath,
  SKILL_LIMITS,
  skillError as fail,
} from '../../packages/skills/format.ts';

const skillPageLimit = readPageLimit(SKILL_LIMITS.pageChars);

export function createSkillReader(
  selected: readonly SkillSummary[] | (() => readonly SkillSummary[]),
  local: LocalSkills,
  owner: string,
  cloud: (id: string) => Promise<Skill>,
  fullAccessShell: boolean | (() => boolean) = false,
  access?: {
    guides: ReturnType<typeof capabilityGuides>;
    tools: () => readonly AgentTool[];
    install?: (id: string, signal?: AbortSignal) => Promise<SkillSummary>;
    learned: (id: string) => void;
  },
): AgentTool {
  return {
    name: 'read_skill_resource',
    prepareArguments: skillPageLimit.prepareArguments,
    label: '读取可用技能资源',
    description:
      '按 skillId 读 SKILL.md，path 选章节或 tool 查单个工具参数。按 nextOffset 续读。market: 前缀按设置安装官方技能，不执行脚本。',
    parameters: Type.Object({
      skillId: Type.String({ maxLength: 128 }),
      ...(access && { tool: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) }),
      path: Type.Optional(Type.String({ maxLength: 240 })),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 4 * 1024 * 1024 })),
      limit: skillPageLimit.parameter,
    }),
    execute: async (_, args, signal) => {
      try {
        signal?.throwIfAborted();
        const input = z
          .object({
            skillId: z.string().min(1).max(128),
            ...(access && { tool: z.string().min(1).max(200).optional() }),
            path: z.string().max(240).optional(),
            offset: z
              .number()
              .int()
              .min(0)
              .max(4 * 1024 * 1024)
              .optional(),
            limit: z.number().int().min(1).max(SKILL_LIMITS.pageChars).optional(),
          })
          .strict()
          .parse(args);
        if (input.tool && input.path) fail(400, 'path 与 tool 请分开读取。');
        const path = input.tool ? 'tools/' + input.tool : resourcePath(input.path || 'SKILL.md');
        const skills = typeof selected === 'function' ? selected() : selected;
        const market = input.skillId.startsWith('market:');
        if (market && (path !== 'SKILL.md' || !access?.install))
          fail(403, '请在可安装技能的主任务中先读官方 SKILL.md。');
        const selectedSkill =
          (market
            ? await access!.install!(input.skillId.slice(7), signal)
            : skills.find((skill) => skill.id === input.skillId)) ||
          fail(403, '这个技能未在本轮选择');
        const { id } = selectedSkill;
        let result: ReturnType<typeof textPage> & { path: string; sha256?: string };
        let content = access?.guides.read(id, path);
        if (input.tool) {
          const tool = access?.tools().find((t) => t.name === input.tool);
          if (!tool || access?.guides.guideForTool(tool.name)?.id !== id)
            return fail(403, '该工具不属于此技能或当前不可用，请用 search_capabilities 重新查找。');
          content = JSON.stringify({
            tool: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          });
        }
        if (content !== undefined) {
          result = {
            path,
            sha256: createHash('sha256').update(content).digest('hex'),
            ...textPage(Buffer.from(content), input),
          };
        } else if (id.startsWith('builtin:')) {
          return fail(404, '技能章节当前不可用，请核对路径与本轮可用工具。');
        } else if (selectedSkill.origin === 'local') {
          result = await local.page(owner, id, path, input, selectedSkill.sha256);
        } else {
          if (path !== 'SKILL.md') fail(404, '云端 Markdown 技能只有 SKILL.md 正文');
          const current = await cloud(id);
          if (!current.enabled || skillSummary(current).sha256 !== selectedSkill.sha256)
            fail(409, '技能已更新或停用，请重新选择后开始下一轮', 'SKILL_CHANGED');
          result = {
            path,
            sha256: selectedSkill.sha256,
            ...textPage(Buffer.from(current.content), input),
          };
        }
        const chapters =
          path === 'SKILL.md' && !input.offset ? access?.guides.chapters(id) : undefined;
        const shell = typeof fullAccessShell === 'function' ? fullAccessShell() : fullAccessShell;
        const wantsScripts =
          selectedSkill.origin === 'local' &&
          path === 'SKILL.md' &&
          !input.offset &&
          result.text.includes('scriptPaths["scripts/');
        const scriptPaths =
          wantsScripts && shell && selectedSkill.sha256
            ? await local.scriptPaths(owner, selectedSkill.id, selectedSkill.sha256)
            : undefined;
        const scriptIssue =
          wantsScripts && !scriptPaths
            ? shell
              ? { code: 'SCRIPT_NOT_FOUND', next: '核对本机技能版本和脚本清单，不要猜测脚本路径。' }
              : {
                  code: 'SHELL_UNAVAILABLE',
                  next: '本轮没有可用的全部权限终端。检查会话模式、只读状态及终端配置。先用已授权工具完成其他步骤。',
                }
            : undefined;
        signal?.throwIfAborted();
        access?.learned(id);
        return {
          content: [
            {
              type: 'text',
              text: serializeReadPage(result, (data) => ({
                source: 'selected-skill-resource',
                ...(chapters?.length && { chapters }),
                scriptPaths,
                scriptIssue,
                skillId: selectedSkill.id,
                version: selectedSkill.sha256,
                data,
              })),
            },
          ],
          details: {},
        };
      } catch (error) {
        return {
          content: [
            { type: 'text', text: error instanceof Error ? error.message : '技能读取失败' },
          ],
          details: { failed: true, outcome: signal?.aborted ? 'unknown' : 'failed' },
        };
      }
    },
  };
}
