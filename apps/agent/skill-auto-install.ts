import type { FastifyInstance, FastifyRequest } from 'fastify';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import {
  capabilityPaused,
  sameCapabilityScope,
  skillAvailable,
  skillInScope,
  skillScope,
  type CapabilityScope,
  type ExpertTeamId,
  type ProjectCapabilityPauses,
} from '../../packages/shared/expert-teams.ts';
import type { Store } from '../../packages/shared/store.ts';
import type {
  SkillMarketEntry,
  SkillMarketPackage,
  SkillSummary,
} from '../../packages/shared/types.ts';
import { skillError as fail, skillSummary } from '../../packages/skills/format.ts';
import { importSkillSchema, type LocalSkills, uploadSkillSchema } from './skills.ts';

const preference = 'skill-auto-install';
const setting = z.object({ enabled: z.boolean() }).strict();

export function skillAutoInstallEnabled(store: Store, owner: string): boolean {
  return store.get<{ enabled: boolean }>(preference, owner, owner)?.enabled ?? true;
}

export function registerSkillAutoInstall(
  app: FastifyInstance,
  store: Store,
  identity: (req: FastifyRequest) => string,
) {
  const path = '/local/settings/skill-auto-install';
  app.get(path, (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { enabled: skillAutoInstallEnabled(store, identity(req)) };
  });
  app.patch(path, (req) => {
    const owner = identity(req);
    const value = setting.parse(req.body);
    store.put(preference, owner, { id: owner, ...value });
    return value;
  });
}

export function officialSkillScope(
  entry: SkillMarketEntry,
  team: ExpertTeamId | null,
): CapabilityScope | undefined {
  if (entry.publisher !== 'LightMao') return;
  const skill = { id: entry.id, slug: entry.id };
  const scope = skillScope(skill);
  if (scope.kind === 'global') return scope;
  if (team && skillInScope(skill, '', team)) return { kind: 'expert-team', expertTeamId: team };
}

type InstallOptions = {
  store: Store;
  local: LocalSkills;
  owner: string;
  /** The host resolves the ID against /api/skill-market. Never accept model-provided metadata. */
  entry: SkillMarketEntry;
  projectId: string;
  team: ExpertTeamId | null;
  cloudSkills: readonly SkillSummary[];
  pauses: () => ProjectCapabilityPauses | undefined;
  download: (path: string) => Promise<SkillMarketPackage>;
  signal?: AbortSignal;
};

export async function ensureOfficialSkill(options: InstallOptions): Promise<SkillSummary> {
  const { store, local, owner, entry, projectId, team, cloudSkills, signal } = options;
  const scope = officialSkillScope(entry, team);
  if (!scope) fail(403, '该技能不属于当前工作台可安装的官方技能。', 'SKILL_SCOPE');
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/.test(entry.version) ||
    !/^[a-f0-9]{64}$/.test(entry.sha256)
  )
    fail(409, '官方技能目录无效，请重新搜索。', 'SKILL_INTEGRITY');

  const existingSkill = () => {
    signal?.throwIfAborted();
    const pauses = options.pauses();
    if (capabilityPaused(pauses, 'skills', entry.id))
      fail(403, '该技能已在此项目暂停。', 'SKILL_PAUSED');
    const matches = [...cloudSkills, ...local.list(owner)].filter(
      (skill) =>
        skill.id === entry.id ||
        skill.slug === entry.id ||
        skill.name === entry.name ||
        skill.bundleSha256 === entry.sha256,
    );
    if (!matches.length) return;
    const existing = matches.find(
      (skill) =>
        skill.bundleSha256 === entry.sha256 && skillAvailable(skill, projectId, team, pauses),
    );
    if (existing) return existing;
    fail(
      409,
      '已有同名技能或其他版本，请在技能库检查启用状态、项目暂停和适用范围。',
      'SKILL_CONFLICT',
    );
  };
  const checkEnabled = () => {
    if (!skillAutoInstallEnabled(store, owner))
      fail(403, '自动安装官方技能已关闭，可在技能市场手动安装。', 'SKILL_AUTO_INSTALL_DISABLED');
  };
  const existing = existingSkill();
  if (existing) return existing;
  checkEnabled();
  const bundle = await options.download(`/api/skill-market/${entry.id}/${entry.version}`);
  signal?.throwIfAborted();
  checkEnabled();
  const input = uploadSkillSchema.omit({ replaceId: true }).parse(bundle);
  if (input.rootName !== entry.id)
    fail(409, '下载的技能与官方目录不一致，请重新搜索。', 'SKILL_INTEGRITY');
  const preview = await local.upload(owner, input);
  try {
    // LocalSkills has validated the frontmatter, file paths, sizes and content digests.
    const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(preview.instructions);
    const version =
      front && parseDocument(front[1], { schema: 'failsafe' }).getIn(['metadata', 'version']);
    if (
      preview.name !== entry.id ||
      version !== entry.version ||
      preview.sha256 !== entry.sha256 ||
      preview.files.length !== entry.fileCount ||
      preview.totalBytes !== entry.totalBytes
    )
      fail(409, '官方技能包版本或摘要不一致，请重新搜索。', 'SKILL_INTEGRITY');
    const result = await local.import(
      owner,
      importSkillSchema.parse({
        grantId: preview.grantId,
        name: entry.name,
        category: entry.category,
        enabled: true,
        scope,
      }),
      () => {
        checkEnabled();
        const current = existingSkill();
        // Same-scope races are deduplicated by LocalSkills.import.
        if (current && !sameCapabilityScope(skillScope(current), scope))
          fail(409, '技能安装范围已变更，请重新搜索。', 'SKILL_CONFLICT');
      },
    );
    return { ...skillSummary(result.skill, 'local'), bundleSha256: result.skill.bundleHash };
  } catch (error) {
    await local.discard(owner, preview.grantId).catch(() => {});
    throw error;
  }
}
