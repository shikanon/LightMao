import type { Api, Model } from '@earendil-works/pi-ai';
import { modelImageToolPayload } from './model-image-tools.ts';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type {
  CloudBootstrap,
  SkillMarketEntry,
  SkillSummary,
} from '../../packages/shared/types.ts';
import {
  capabilityPaused,
  skillAvailable,
  type ExpertTeamId,
  type ProjectCapabilityPauses,
} from '../../packages/shared/expert-teams.ts';
import { capabilityGuides } from './capability-guides.ts';
import type { MethodHint } from './capability-experience.ts';
import { createCapabilitySearch, initialSkills } from './capability-discovery.ts';
import {
  ensureOfficialSkill,
  officialSkillScope,
  skillAutoInstallEnabled,
} from './skill-auto-install.ts';
import { createSkillReader } from './skill-tools.ts';
import type { LocalSkills } from './skills.ts';

/** One catalog per run. The initial index, search, and reader share the same
 * scoped skill identities. A search can fetch metadata but never the bundle. */
export function capabilityAccess(options: {
  store: Store;
  owner: string;
  projectId: string;
  team: ExpertTeamId | null;
  local: LocalSkills;
  bootstrap: CloudBootstrap;
  cloud: <T>(path: string, signal?: AbortSignal) => Promise<T>;
  pauses: () => ProjectCapabilityPauses;
  selected?: readonly string[];
  preferred?: string;
  child?: boolean;
  planning?: boolean;
  canInstall?: () => boolean;
  shell?: () => boolean;
  onRead?: (id: string) => void;
  methodHints?: (query: string) => Promise<MethodHint[]>;
}) {
  const { store, owner, projectId, team, local, bootstrap, cloud, pauses, selected } = options;
  let current = bootstrap;
  const installed = [...bootstrap.skills, ...local.list(owner)];
  const initialPauses = pauses();
  const enabled = installed.filter((s) => skillAvailable(s, projectId, team, initialPauses));
  const learned = new Set<string>();
  const added: SkillSummary[] = [];
  let catalog: readonly AgentTool[] = [];
  const guides = capabilityGuides({
    team,
    skills: enabled,
    tools: () =>
      catalog
        .map((t) => t.name)
        .filter((name) => !options.child || name !== 'read_subagent_memory'),
  });
  const skills = () => {
    const paused = pauses();
    const live = new Map([...current.skills, ...local.list(owner)].map((s) => [s.id, s]));
    return [...guides.skills, ...added].filter((s) => {
      if (s.id.startsWith('builtin:')) return true;
      const active = live.get(s.id);
      return (
        active && active.sha256 === s.sha256 && skillAvailable(active, projectId, team, paused)
      );
    });
  };
  const index = initialSkills(guides.skills, { team, selected, preferred: options.preferred });
  let entries: SkillMarketEntry[] | undefined;
  async function market(signal?: AbortSignal) {
    const paused = pauses();
    entries ??= (await cloud<SkillMarketEntry[]>('/api/skill-market', signal)).filter((e) =>
      officialSkillScope(e, team),
    );
    return entries.filter((e) => !capabilityPaused(paused, 'skills', e.id));
  }
  async function install(id: string, signal?: AbortSignal) {
    if (!options.canInstall?.()) throw Error('当前任务不允许自动安装，请在技能市场手动安装。');
    const entry = (await market(signal)).find((e) => e.id === id);
    if (!entry) throw Error('当前范围内未找到此官方技能。');
    const skill = await ensureOfficialSkill({
      store,
      owner,
      projectId,
      team,
      local,
      entry,
      signal,
      pauses,
      cloudSkills: current.skills,
      download: (path) => cloud(path, signal),
    });
    if (!skills().some((s) => s.id === skill.id)) added.push(skill);
    return skill;
  }
  const tools = () => catalog;
  const search = createCapabilitySearch({
    skills,
    installed,
    selected,
    team,
    tools,
    market,
    get plugins() {
      return current.plugins;
    },
    get planning() {
      if (!options.planning || options.child || !team) return;
      return { audioGeneration: !!current.features?.audioGeneration };
    },
    marketAutoInstall: () => !!options.canInstall?.() && skillAutoInstallEnabled(store, owner),
    learned: () => [...learned],
    methodHints: options.methodHints,
    skillForTool: guides.guideForTool,
  });
  const reader = createSkillReader(
    skills,
    local,
    owner,
    (id) => cloud('/api/skills/' + encodeURIComponent(id)),
    options.shell,
    {
      guides,
      tools,
      install: options.canInstall ? install : undefined,
      learned(id) {
        learned.add(id);
        options.onRead?.(id);
      },
    },
  );
  return {
    enabled,
    index,
    skills,
    tools: [search, reader],
    available: () => catalog,
    methodCatalog: () => ({ plugins: current.plugins, skills: skills() }),
    update(
      available: readonly AgentTool[],
      model?: Pick<Model<Api>, 'provider' | 'input'>,
      fresh = bootstrap,
    ) {
      current = fresh;
      const authorized = new Set(
        current.plugins.filter((p) => p.installed && p.enabled).flatMap((p) => p.tools),
      );
      const registered = new Set(bootstrap.plugins.flatMap((p) => p.tools));
      available = available.filter((t) => !registered.has(t.name) || authorized.has(t.name));
      // Apply the same live image-input projection to on-demand schemas as to
      // native declarations. The original host objects keep their validators.
      catalog =
        !model || model.input.includes('image')
          ? available
          : modelImageToolPayload(
              { tools: available.map((t) => ({ type: 'function', function: t })) },
              model,
            ).tools.map((t) => t.function);
    },
  };
}
