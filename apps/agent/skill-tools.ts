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
  selected: SkillSummary[],
  local: LocalSkills,
  owner: string,
  cloud: (id: string) => Promise<Skill>,
): AgentTool {
  return {
    name: 'read_skill_resource',
    prepareArguments: skillPageLimit.prepareArguments,
    label: '读取可用技能资源',
    description:
      'Read current discovered/user-picked skill IDs/versions for this task, SKILL.md first. Readonly <=4000 chars/page; no scripts/grants.',
    parameters: Type.Object({
      skillId: Type.String({ maxLength: 128 }),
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
        const selectedSkill =
          selected.find((skill) => skill.id === input.skillId) || fail(403, '这个技能未在本轮选择');
        const path = resourcePath(input.path || 'SKILL.md');
        let result: ReturnType<typeof textPage> & { path: string; sha256?: string };
        if (selectedSkill.origin === 'local')
          result = await local.page(owner, selectedSkill.id, path, input, selectedSkill.sha256);
        else {
          if (path !== 'SKILL.md') fail(404, '云端 Markdown 技能只有 SKILL.md 正文');
          const current = await cloud(selectedSkill.id);
          if (!current.enabled || skillSummary(current).sha256 !== selectedSkill.sha256)
            fail(409, '技能已更新或停用，请重新选择后开始下一轮', 'SKILL_CHANGED');
          result = {
            path,
            sha256: selectedSkill.sha256,
            ...textPage(Buffer.from(current.content), input),
          };
        }
        signal?.throwIfAborted();
        return {
          content: [
            {
              type: 'text',
              text: serializeReadPage(result, (data) => ({
                source: 'selected-skill-resource',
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
