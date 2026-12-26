import {
  expertTeamMatchesEngine,
  skillAvailable,
  skillScope,
  workbenchTeams,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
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
};

// The composer only offers actions available in this conversation.
export function composerSkills(
  skills: readonly SkillSummary[],
  project: Pick<Project, 'id' | 'capabilityPauses'> | undefined,
  team: ExpertTeamId | null,
): Item[] {
  return skills.filter((skill) =>
    skillAvailable(skill, project?.id ?? '', team, project?.capabilityPauses),
  );
}

export function composerWorkbenches(
  skills: readonly SkillSummary[],
  project: Pick<Project, 'id' | 'engine' | 'capabilityPauses'>,
) {
  const specialized = skills.filter((skill) => skillScope(skill).kind === 'expert-team');
  return workbenchTeams
    .filter((team) => expertTeamMatchesEngine(team.id, project.engine))
    .map((team) => ({
      ...team,
      skills: composerSkills(specialized, project, team.id),
    }));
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
      for (const { id, slug, name, description } of items)
        commands.push({
          mode,
          group,
          id,
          slug,
          name,
          description,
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

export type AddCategory = 'all' | 'skill' | 'asset';
const recentLimit = 3;
type RecentStore = Pick<Storage, 'getItem' | 'setItem'>;

export function recentCommandsKey(deviceId: string | undefined, userId: string, projectId?: string) {
  return projectId ? 'lightmao.add-menu.v1:' + JSON.stringify([deviceId, userId, projectId]) : '';
}

export function readRecentCommands(key: string, store?: RecentStore): string[] {
  if (!key) return [];
  try {
    const items = JSON.parse((store ?? localStorage).getItem(key) || '[]');
    return Array.isArray(items)
      ? items.filter((item) => typeof item === 'string').slice(0, recentLimit)
      : [];
  } catch {
    return [];
  }
}

function commandKey(item: ComposerCommand) {
  return item.mode + ':' + item.id;
}

export function rememberCommand(key: string, item: ComposerCommand, store?: RecentStore) {
  if (!key || (item.mode !== 'skill' && item.mode !== 'asset')) return;
  const recent = new Set([commandKey(item), ...readRecentCommands(key, store)]);
  try {
    (store ?? localStorage).setItem(key, JSON.stringify([...recent].slice(0, recentLimit)));
  } catch {
    // Storage can be disabled or full. Selection must still work.
  }
}

// Never hydrate command data from history. Resolve IDs against this conversation's
// current permissions, and promote rather than duplicate items in the full list.
export function addMenuCommands(
  sources: Pick<ComposerSources, 'skills' | 'assets' | 'skillIds' | 'assetIds'>,
  query = '',
  category: AddCategory = 'all',
  recent: string[] = [],
) {
  const commands = matchingCommands(query.trim(), sources);
  const filtered = category !== 'all' || !!query.trim();
  if (!filtered && !recent.length) return commands;
  const actions: ComposerCommand[] = [];
  const library = new Map<string, ComposerCommand>();
  for (const command of commands) {
    if (command.mode === 'skill' || command.mode === 'asset') {
      if (category === 'all' || category === command.mode) library.set(commandKey(command), command);
    } else if (!filtered) actions.push(command);
  }
  if (!filtered) {
    for (const key of recent.slice(0, recentLimit)) {
      const command = library.get(key);
      if (!command) continue;
      actions.push({ ...command, group: '最近使用' });
      library.delete(key);
    }
  }
  return [...actions, ...library.values()];
}
