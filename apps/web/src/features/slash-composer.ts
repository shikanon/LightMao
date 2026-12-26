import type { ExpertTeamId } from '../../../../packages/shared/expert-teams';
import { skillState } from './capability-state';
import type { Project, SkillSummary } from '../../../../packages/shared/types';

export type SlashMode = 'act' | 'plan' | 'goal';
export type CommandMode = Exclude<SlashMode, 'act'>;
export const SLASH_COMMANDS = [
  {
    mode: 'goal',
    command: '/goal',
    label: 'Goal',
    name: '目标',
    description: '设置持续追踪的目标',
  },
  {
    mode: 'plan',
    command: '/plan',
    label: 'Plan',
    name: '计划模式',
    description: '先确认计划再执行',
  },
] as const;
// Slash commands start a draft. An @ token can also follow whitespace in an existing draft.
export function composerToken(text: string) {
  const match = /(^\/|(?:^|(?<=\s))@)([^\s/@]*)$/u.exec(text);
  if (!match) return;
  return { prefix: match[1], query: match[2].toLowerCase(), start: match.index };
}
export function slashQuery(text: string): string | undefined {
  return composerToken(text)?.query;
}
export function slashSelection(text: string): { mode: CommandMode; body: string } | undefined {
  const match = /^[/@](plan|goal)(\r\n|\s)([\s\S]*)$/iu.exec(text);
  if (!match) return;
  return { mode: match[1].toLowerCase() as CommandMode, body: match[3] };
}
type Item = {
  id: string;
  slug?: string;
  name: string;
  description?: string;
  disabledReason?: string;
};

// Show the full library while preserving the agent's project and team checks.
export function composerSkills(
  skills: readonly SkillSummary[],
  project: Pick<Project, 'id' | 'capabilityPauses'> | undefined,
  team: ExpertTeamId | null,
): Item[] {
  const available: Item[] = [];
  const unavailable: Item[] = [];
  const context = { projectId: project?.id ?? '', team, pauses: project?.capabilityPauses };
  for (const skill of skills) {
    const { id, slug, name, description } = skill;
    const state = skillState(skill, context);
    if (state.active) available.push({ id, slug, name, description });
    else unavailable.push({ id, slug, name, description, disabledReason: state.label });
  }
  return [...available, ...unavailable];
}
export interface ComposerSources {
  skills: Item[];
  assets: Item[];
  skillIds: string[];
  assetIds: string[];
  onSkills: (ids: string[]) => void;
  onAssets: (ids: string[]) => void;
  openFiles: () => void;
}
export type ComposerCommand = {
  mode: CommandMode | 'upload' | 'skill' | 'asset';
  id: string;
  slug?: string;
  group: string;
  name: string;
  description?: string;
  command?: string;
  checked?: boolean;
  disabledReason?: string;
};

export function matchingCommands(
  query: string,
  sources?: Pick<ComposerSources, 'skills' | 'assets' | 'skillIds' | 'assetIds'>,
): ComposerCommand[] {
  const term = query.toLowerCase();
  const commands: ComposerCommand[] = [
    {
      mode: 'upload',
      id: 'upload',
      group: '添加',
      name: '添加本机文件',
      description: '图片、文档、录屏或音频，按需上传',
      command: '/upload',
    },
    ...SLASH_COMMANDS.map((item) => ({ ...item, id: item.mode, group: '添加' })),
  ];
  if (sources) {
    for (const [mode, group, items, selected] of [
      ['skill', '技能', sources.skills, sources.skillIds],
      ['asset', '资料空间', sources.assets, sources.assetIds],
    ] as const) {
      for (const { id, slug, name, description, disabledReason } of items)
        commands.push({
          mode,
          group,
          id,
          slug,
          name,
          description,
          disabledReason,
          checked: selected.includes(id),
        });
    }
  }
  if (!term) return commands;
  return commands.filter(
    (item) =>
      item.command?.slice(1).startsWith(term) ||
      item.group.includes(term) ||
      item.name.toLowerCase().includes(term) ||
      item.description?.toLowerCase().includes(term) ||
      (!item.command && (item.mode.startsWith(term) || item.id.toLowerCase() === term)),
  );
}
