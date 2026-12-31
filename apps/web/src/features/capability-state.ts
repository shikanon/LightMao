import { contentCreationTeam, contentPlugin, contentPluginKind } from '../../../../packages/shared/content-creation';
import { permanentPluginName, permanentPlugins } from '../../../../packages/shared/builtin-plugins';
import {
  builtinPluginToolsByScope,
  capabilityInScope,
  capabilityPaused,
  expertTeamById,
  expertTeamMatchesEngine,
  gameProductionTeams,
  mcpScope,
  resolveExpertTeam,
  skillAvailable,
  skillInScope,
  skillScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import type {
  CloudBootstrap,
  LocalBootstrap,
  McpPlugin,
  Plugin,
  Project,
  Session,
  SkillSummary,
} from '../../../../packages/shared/types';
import type { WorkspaceContext } from '../context';

type ContextProject = Pick<Project, 'id' | 'engine' | 'expertTeamId' | 'capabilityPauses'>;
type ContextSession = Pick<Session, 'projectId' | 'expertTeamChoice' | 'archivedAt'>;

export function capabilityContext(project?: ContextProject, session?: ContextSession) {
  const choice =
    session?.projectId === project?.id && !session?.archivedAt
      ? session?.expertTeamChoice
      : undefined;
  const selected = resolveExpertTeam(choice, project?.expertTeamId);
  return {
    projectId: project?.id ?? '',
    team: project && expertTeamMatchesEngine(selected, project.engine) ? selected : null,
    pauses: project?.capabilityPauses,
  };
}

// A roster filter changes what is listed, never which workbench is running.
export function currentCapabilities(
  w: Pick<WorkspaceContext, 'local' | 'session' | 'activeSessionId'>,
  projectId?: string,
) {
  const session = w.session ?? w.local.sessions.find((s) => s.id === w.activeSessionId);
  const project = w.local.projects.find((p) => p.id === (projectId ?? session?.projectId));
  return capabilityContext(project, session);
}

type Context = ReturnType<typeof capabilityContext>;

// Older backends still send the Chinese names and the previous category.
export function pluginDisplay(plugin: Plugin): Plugin {
  const name = permanentPluginName(plugin.id);
  return name ? { ...plugin, name, category: '官方内置' } : plugin;
}

export function pluginSearchAlias(id: string) {
  if (id === permanentPlugins.browser.id) return '内置浏览器';
  if (id === permanentPlugins.computer.id) return '电脑操作';
  return '';
}

export function teamRange(matches: (id: ExpertTeamId) => boolean) {
  const content = matches(contentCreationTeam.id);
  const teams = gameProductionTeams.filter(({ id }) => matches(id));
  if (!teams.length) return content ? contentCreationTeam.name : '旧版游戏工作台';
  const games = teams.length === gameProductionTeams.length
    ? '游戏制作工作台'
    : teams.map(({ name }) => name.split(' · ').at(-1)).join(' / ') + ' 工作台';
  return content ? games + ' / ' + contentCreationTeam.name : games;
}

export function skillRange(skill: SkillSummary, projects: Pick<Project, 'id' | 'name'>[]) {
  const scope = skillScope(skill);
  if (scope.kind === 'global') return '';
  if (scope.kind === 'project')
    return projects.find((p) => p.id === scope.projectId)?.name ?? '项目不可用';
  return teamRange((id) => skillInScope(skill, '', id));
}

export function teamLabel(team: ExpertTeamId | null) {
  return expertTeamById(team)?.name ?? '普通模式';
}

const active = { label: '已启用', active: true, tone: 'green' } as const;
const inactive = (label: string) => ({ label, active: false, tone: 'neutral' }) as const;
const paused = inactive('项目已停用');
const disabled = inactive('已停用');
const needsTeam = (ctx: Context) => inactive(ctx.team ? '需切换工作台' : '需选工作台');

export function skillState(skill: SkillSummary, ctx: Context) {
  if (skillAvailable(skill, ctx.projectId, ctx.team, ctx.pauses)) return active;
  if (!skill.enabled) return disabled;
  if (capabilityPaused(ctx.pauses, 'skills', skill.id)) return paused;
  return skillScope(skill).kind === 'project' ? inactive('仅限其他项目') : needsTeam(ctx);
}

export function builtinState(
  plugin: Plugin,
  ctx: Context,
  features?: CloudBootstrap['features'],
  listing = ctx.team,
) {
  if (plugin.available === false) return { ...inactive('已下架'), tone: 'orange' as const };
  if (!plugin.installed) return inactive('未安装');
  if (!plugin.enabled) return disabled;
  if (capabilityPaused(ctx.pauses, 'plugins', plugin.id)) return paused;
  const kind = listing === contentCreationTeam.id && contentPluginKind(plugin.id);
  if (kind && !features?.contentGeneration?.[kind])
    return { ...inactive('后台未就绪'), tone: 'orange' as const, backendUnavailable: true };
  // The same switch can be on in a game while its content model is out of scope.
  if (kind && ctx.team !== listing) return needsTeam(ctx);
  const { global, expertTeam } = builtinPluginToolsByScope(plugin);
  if (
    !expertTeam.length ||
    (ctx.team && builtinPluginToolsByScope(plugin, ctx.team).expertTeam.length)
  )
    return active;
  if (!global.length) return needsTeam(ctx);
  return { ...active, label: '仅通用部分', tone: 'neutral' as const };
}

// Separate the global switch from known project and device prerequisites.
// A run can still narrow its own tool set (for example in planning mode).
export function pluginBlockReason(
  plugin: Plugin,
  project: Pick<Project, 'access' | 'status'> | undefined,
  runtime: Pick<LocalBootstrap['runtime'], 'online' | 'isolation' | 'computer'>,
  dependencies: { plugin: Plugin; state: { active: boolean } }[],
  fullAccess = false,
) {
  if (!runtime.online) return '本地服务离线';
  if (project?.status === 'archived' || project?.access === 'revoked') return '项目不可用';
  if (plugin.id === 'writer' || plugin.id === 'native-shell') {
    if (!project) return '未选择项目';
    if (project.access !== 'write') return '需要可写项目';
  }
  if (plugin.id === 'native-shell') {
    const { isolation } = runtime;
    if (isolation?.platform === 'darwin' && !isolation.available && !fullAccess) return '本机不可用';
    if (isolation && !plugin.tools.includes(isolation.platform === 'win32' ? 'powershell' : 'bash'))
      return '本机不可用';
    for (const [id, tool, name] of [['workspace', 'read_file', '项目文件'], ['writer', 'write_file', '文件创作']]) {
      const dep = dependencies.find((entry) => entry.plugin.id === id);
      if (!dep?.state.active || !dep.plugin.tools.includes(tool)) return '需启用' + name;
    }
  }
  const host = runtime.computer;
  if (plugin.id === 'computer-use' && host !== undefined && !host?.nativeWindows && !host?.browsers.length)
    return '本机不可用';
}

export function mcpState(plugin: McpPlugin, ctx?: Context) {
  if (!plugin.enabled) {
    if (!plugin.lastProbe) return inactive('待探测');
    if (!plugin.lastProbe.ok) return { ...inactive('探测失败'), tone: 'orange' as const };
    return plugin.approvedTools.length ? disabled : inactive('待授权');
  }
  if (!ctx) return { ...active, tone: 'neutral' as const, label: '已允许' };
  if (capabilityPaused(ctx.pauses, 'mcp', plugin.id)) return paused;
  const scope = mcpScope(plugin);
  if (capabilityInScope(scope, ctx.projectId, ctx.team)) return active;
  return scope.kind === 'project' ? inactive('仅限其他项目') : needsTeam(ctx);
}

// The workbench lists independently managed extensions. Plugin functions and
// files inside skill bundles have no separate switch and never become entries.
export function workbenchMembers(
  team: ExpertTeamId,
  skills: readonly SkillSummary[],
  plugins: readonly Plugin[],
  connections: readonly McpPlugin[],
) {
  return {
    skills: skills.filter((s) => skillScope(s).kind === 'expert-team' && skillInScope(s, '', team)),
    tools: [
      ...plugins
        .filter((p) => p.installed && builtinPluginToolsByScope(p, team).expertTeam.length > 0)
        .map((plugin) => ({ kind: 'plugins' as const, plugin: team === contentCreationTeam.id ? contentPlugin(plugin) : plugin })),
      ...connections
        .filter((p) => {
          const scope = mcpScope(p);
          return scope.kind === 'expert-team' && scope.expertTeamId === team;
        })
        .map((plugin) => ({ kind: 'mcp' as const, plugin })),
    ],
  };
}
