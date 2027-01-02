import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { z } from 'zod';
import { isGameExpertTeam, skillScope, type ExpertTeamId } from '../../packages/shared/expert-teams.ts';
import type { Plugin, SkillMarketEntry, SkillSummary } from '../../packages/shared/types.ts';
import { readPageLimit, textPageLimit } from './read-page-limit.ts';
import { rankTools } from './tool-search.ts';
import type { MethodHint } from './capability-experience.ts';

type Selection = { team?: ExpertTeamId | null; selected?: readonly string[] };
const skillKey = (s: SkillSummary) => s.slug || s.id;
const computer = (s: SkillSummary) => s.origin !== 'local' && skillKey(s) === 'computer-use';

function workbenchIndex(team: Selection['team']) {
  if (team === 'content-creation') return [
    'content-creation-orchestration', 'video-material-search', 'knowledge-opinion-video',
    'code-video', 'cinematic-video',
  ];
  if (!isGameExpertTeam(team)) return [];
  const loop = team === 'game-godot' ? 'godot-game-loop'
    : team === 'game-threejs-3d' ? 'threejs-game-loop' : 'browser-game-loop';
  return [
    'game-development-orchestration', loop, 'gameplay-design', 'game-art-production',
    'game-implementation', 'game-player-testing', 'game-static-audit', 'game-artifact-review',
  ];
}

/** Only choose from the current run's scoped, unpaused skills. This budget
 * applies to the prompt, never to search or the resource reader. */
export function initialSkills(
  skills: readonly SkillSummary[],
  { team, selected = [], preferred, limit }: Selection & { preferred?: string; limit?: number } = {},
) {
  const workbench = workbenchIndex(team);
  const byId = new Map(skills.filter(s => s.enabled).map(s => [s.id, s]));
  const bySlug = new Map([...byId.values()].filter(s => s.origin !== 'local').map(s => [skillKey(s), s]));
  const picked = new Set<SkillSummary>();
  function add(skill?: SkillSummary) {
    if (skill) picked.add(skill);
  }
  for (const id of selected) add(byId.get(id));
  if (preferred) add(byId.get(preferred) ?? bySlug.get(preferred));
  if (workbench.length) add(bySlug.get(workbench[0]));
  const budget = Math.min(64, Math.max(0, Math.trunc(limit ?? Math.max(picked.size, workbench.length || 6))));
  for (const slug of workbench) add(bySlug.get(slug));
  if (!workbench.length) {
    add(bySlug.get('computer-use'));
    add(bySlug.get('modern-web-guidance'));
  }
  for (const s of byId.values()) if (!s.id.startsWith('builtin:') && skillScope(s).kind !== 'global') add(s);
  for (const s of byId.values()) if (!s.id.startsWith('builtin:')) add(s);
  // Tool guides without a slot above stay searchable, even on a fresh account.
  return [...picked].slice(0, budget);
}

// Keep complete sentences or clauses where possible. Never cut a surrogate
// pair, and make any unavoidable truncation of a long custom hint explicit.
function brief(value: string, max = 64) {
  const text = value.replace(/\s+/gu, ' ').trim().replaceAll('<', '＜').replaceAll('>', '＞');
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const prefix = chars.slice(0, max - 1).join('');
  const sentence = prefix.match(/^.*(?:[。！？!?]|\.(?=\s))/u)?.[0];
  if (sentence && sentence.length >= 12) return sentence;
  const clause = prefix.match(/^.*(?=[，、；：,;:]|\s)/u)?.[0];
  return (clause && clause.length >= 12 ? clause : prefix).trimEnd() + '…';
}

function skillName(skill: SkillSummary) {
  return brief(skill.name, 48);
}

export function skillHint(skill: Pick<SkillSummary, 'description' | 'category'>, query = '') {
  const description = skill.description?.trim() || skill.category;
  const limit = /\p{Script=Han}/u.test(description) ? 80 : 120;
  const hint = brief(description, limit);
  // For a long description, show the matching usage rather than an unrelated
  // introduction. The model supplies the query. Do not infer the task here.
  if (!query || normalize(hint).includes(query)) return hint;
  const text = description.normalize('NFKC');
  const index = text.toLowerCase().indexOf(query);
  if (index < 0) return hint;
  const prefix = Array.from(text.slice(0, index)).slice(-16).join('');
  return '…' + brief(prefix, 16) + brief(text.slice(index), limit - 17);
}

export function lightweightSkillIndex(skills: readonly SkillSummary[], selected: readonly string[] = []) {
  const picked = new Set(selected);
  return skills.slice(0, 64).map(s => [s.id, skillName(s), skillHint(s), ...(picked.has(s.id) ? [true] : [])]);
}

type Catalog = Selection & {
  /** Read fresh authorized projections, including any installs earlier in this run. */
  skills: readonly SkillSummary[] | (() => readonly SkillSummary[]);
  tools: () => readonly Pick<AgentTool, 'name' | 'label' | 'description'>[];
  plugins: readonly Plugin[];
  /** A Plan may consider enabled workbench operations without acquiring tools. */
  planning?: { audioGeneration: boolean };
  skillForTool?: (name: string) => SkillSummary | string | undefined;
  learned?: () => readonly string[];
  methodHints?: (query: string) => Promise<MethodHint[]>;
  /** Used only for excluding duplicate or paused installs from market results. */
  installed?: readonly SkillSummary[];
  market?: (signal?: AbortSignal) => Promise<readonly SkillMarketEntry[]>;
  marketAutoInstall?: () => boolean;
};
const scopes = ['all', 'skills', 'tools', 'plugins', 'mcp', 'market'] as const;
type Scope = typeof scopes[number];
const scope = Type.Enum([...scopes]);
const pageSize = readPageLimit(8);
const searchInput = z.object({
  scope: z.union([z.enum(scopes), z.array(z.enum(scopes)).min(1).max(scopes.length)]).default('all'),
  query: z.string().max(200).default(''),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(pageSize.maximum).default(pageSize.maximum),
}).strict();

type Match = {
  kind: 'skill' | 'tool' | 'mcp' | 'plugin' | 'market';
  id: string;
  name: string;
  hint: string;
  installed: boolean;
  enabled?: boolean;
  skillId?: string;
  tool?: string;
  learned?: boolean;
  planningOnly?: true;
  experience?: { noteId: string; revision?: number; outcome: MethodHint['outcome']; tool?: string };
  totalBytes?: number;
};
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim();

// Only short intent labels. No executable handler, schema, or skill-reader link
// crosses the Plan boundary. The live, scoped plugin must still own the action.
const planningLabels = new Map([
  ['generate_image', '图片生成，角色立绘、精灵、动作序列帧、场景与图标'],
  ['generate_video', '视频生成，动作、特效与过场镜头'],
  ['generate_audio', '音频生成，音乐与音效'],
  ['prepare_game_asset', '游戏素材处理，抠图、透明通道和图集'],
  ['run_browser_playtest', '浏览器游戏自动试玩和输入断言'],
  ['run_godot_playtest', 'Godot 游戏自动试玩和输入断言'],
]);

function search(catalog: Catalog, input: z.infer<typeof searchInput>, market: readonly SkillMarketEntry[], hints: MethodHint[]) {
  const { query, scope } = input;
  const ranges = new Set(Array.isArray(scope) ? scope : [scope]);
  const all = ranges.has('all');
  const include = (range: Scope) => all || ranges.has(range);
  const skills = (typeof catalog.skills === 'function' ? catalog.skills() : catalog.skills).filter(s => s.enabled);
  const byId = new Map(skills.map(s => [s.id, s]));
  const bySlug = new Map(skills.filter(s => s.origin !== 'local').map(s => [skillKey(s), s]));
  const selected = new Set(catalog.selected);
  const learned = new Set(catalog.learned?.());
  const workbench = workbenchIndex(catalog.team);
  const q = normalize(query);
  const candidates = new Map<string, {
    match: Match; name: string; label: string; description: string; exact: boolean; weight: number;
  }>();
  function add(match: Match, description: string, aliases: string[] = [], skill?: SkillSummary) {
    const key = match.kind + ':' + match.id;
    const exact = !!q && [match.id, match.name, ...aliases].some(s => normalize(s) === q);
    const team = skill && (workbench.includes(skillKey(skill)) || skillScope(skill).kind === 'expert-team');
    // Boost comparable installed matches without hiding a much better match
    // in the market. Explicit identifiers always take precedence.
    const builtin = skill && (skill.id.startsWith('builtin:') || (skill.origin !== 'local' && skill.slug));
    const priority = !skill ? 1 : selected.has(skill.id) ? 1.5 : learned.has(skill.id) ? 1.4
      : team ? 1.3 : builtin ? 1.2 : 1;
    const label = [match.name, ...aliases].join(' ');
    const phrase = q.length > 1 && normalize(label).includes(q);
    const weight = (match.installed ? 1.6 : 1) * (match.enabled === false ? 0.8 : 1)
      * (phrase ? 1.5 : 1) * priority;
    candidates.set(key, { match, weight, name: match.id, exact, label, description });
  }

  const ordered = !q && include('skills') ? new Set([...initialSkills(skills, catalog), ...skills]) : skills;
  if (include('skills')) for (const s of ordered) {
    add({ kind: 'skill', id: s.id, name: skillName(s), hint: skillHint(s, q), installed: true,
      learned: learned.has(s.id) || undefined, totalBytes: s.totalBytes },
    s.description, computer(s) ? ['computer-use', 'builtin-browser', '电脑操作'] : [skillKey(s)], s);
  }

  const toolGuides = new Map<string, SkillSummary>();
  const available = include('tools') || include('mcp') || include('plugins') ? catalog.tools() : [];
  if (include('tools') || include('mcp')) for (const tool of available) {
    const mcp = tool.name.startsWith('mcp_');
    if (!include(mcp ? 'mcp' : 'tools')) continue;
    const mapped = catalog.skillForTool?.(tool.name);
    const guide = typeof mapped === 'string' ? byId.get(mapped) ?? bySlug.get(mapped) : mapped && byId.get(mapped.id);
    if (guide) toolGuides.set(tool.name, guide);
    add({ kind: mcp ? 'mcp' : 'tool', id: tool.name, name: brief(tool.label || tool.name, 48),
      hint: brief(tool.description), installed: true, skillId: guide?.id, tool: tool.name },
    tool.description, [], guide);
  }

  const planned = new Set<string>();
  const planning = catalog.planning;
  if (planning && catalog.team && include('tools')) {
    for (const p of catalog.plugins) {
      if (!p.enabled || !p.installed || p.available === false) continue;
      for (const id of p.tools) {
        const name = planningLabels.get(id);
        if (!name || candidates.has('tool:' + id)) continue;
        if (id === 'generate_audio' && !planning.audioGeneration) continue;
        const label = catalog.team === 'content-creation' && id.startsWith('generate_')
          ? p.name : name;
        add({ kind: 'tool', id, name: label, installed: true, planningOnly: true,
          hint: '仅供规划，不读参数、不调用。实施时重新查授权。' }, label === name ? name : p.description);
        planned.add(id);
      }
    }
  }

  function pluginGuide(p: Plugin) {
    if (!all) return;
    // A workbench can already provide the primary action even when the
    // corresponding standalone plugin is off. Shared job/polling helpers
    // alone must not hide a separate plugin the user would need to enable.
    const primary = toolGuides.get(p.tools[0]);
    if (primary || !p.enabled || !p.installed) return primary;
    if (['builtin-browser', 'computer-use'].includes(p.id)) return bySlug.get('computer-use');
    return p.tools.map(t => toolGuides.get(t)).find(Boolean);
  }
  if (include('plugins')) for (const p of catalog.plugins) {
    if (p.available === false || (all && planned.has(p.tools[0]) && p.enabled && p.installed)) continue;
    const guide = pluginGuide(p);
    add({ kind: 'plugin', id: p.id, name: brief(p.name, 48), hint: brief(p.description),
      installed: p.installed, enabled: p.enabled, skillId: guide?.id,
      // Plugin IDs are not executable names. Expose only an available tool.
      tool: p.installed && p.enabled ? p.tools.find(name=>available.some(t=>t.name===name)) : undefined },
    [p.description, ...p.capabilities, ...p.tools].join(' '), [], guide);
  }

  if (include('market')) {
    const installed = [...skills, ...(catalog.installed ?? [])];
    const ids = new Set(installed.flatMap(s => [s.id, s.slug]));
    const names = new Set(installed.map(s => s.name));
    const hashes = new Set(installed.flatMap(s => [s.sha256, s.bundleSha256]));
    for (const entry of market) {
      if (ids.has(entry.id) || names.has(entry.name) || (entry.sha256 && hashes.has(entry.sha256))) continue;
      add({ kind: 'market', id: 'market:' + entry.id, name: brief(entry.name, 48),
        hint: skillHint(entry, q), installed: false, totalBytes: entry.totalBytes }, entry.description, [entry.id]);
    }
  }

  // Reuse the loader's bilingual vocabulary/BM25, without exposing its
  // corpus, scores or any declaration to the model.
  const docs = [...candidates.values()];
  const ranked = q
    ? rankTools(docs, {}, q, entry => entry.match.kind === 'skill' || entry.match.kind === 'market')
    : docs.map(tool => ({ tool, score: 1 }));
  // Only nudge already relevant, authorized matches. Never add a candidate
  // from memory or penalize an explicitly selected skill or an exact name.
  if (hints.length) {
    for (const { tool } of ranked) {
      const m = tool.match;
      if (tool.exact || !m.installed || m.enabled === false || selected.has(m.skillId ?? m.id)) continue;
      const hint = hints.find(({ target: t }) => {
        if ('skillId' in t) return (m.kind === 'skill' ? m.id : all && m.skillId) === t.skillId;
        if (m.kind === 'plugin') return m.id === t.plugin?.id;
        return m.tool === t.tool;
      });
      if (!hint) continue;
      m.experience = { noteId: hint.noteId, outcome: hint.outcome,
        ...(hint.revision && { revision: hint.revision }),
        ...('tool' in hint.target && { tool: hint.target.tool }) };
      tool.weight *= hint.outcome === 'prefer' ? 1.3 : 0.7;
    }
  }
  ranked.sort((a, b) => Number(b.tool.exact) - Number(a.tool.exact)
    || (b.score || 1) * b.tool.weight - (a.score || 1) * a.tool.weight);
  // In all-scope discovery a guide and its operations form one capability.
  // A direct tool lookup returns the operation and its exact reader arguments.
  // Explicit scopes still let the model enumerate individual tools or plugins.
  const results = new Map<string, Match>();
  for (const { tool: { match, exact } } of ranked) {
    const guide = all && match.skillId ? candidates.get('skill:' + match.skillId)?.match : undefined;
    const hit = guide && !(exact && match.tool) ? guide : match;
    const key = guide ? 'skill:' + guide.id : hit.kind + ':' + hit.id;
    if (!results.has(key)) results.set(key, guide && hit === guide && match.experience
      ? { ...guide, experience: match.experience } : hit);
  }
  return [...results.values()];
}

/** Metadata only. This tool does not install, load declarations or grant access. */
export function createCapabilitySearch(catalog: Catalog): AgentTool {
  return {
    name: 'search_capabilities',
    label: '搜索能力',
    description: '按子目标、用途或名称搜索，默认全部，仅返回摘要。看描述判断适用性。read_skill_resource 传技能 id 作 skillId，工具传 skillId 和 tool。planningOnly 仅供规划。offset 续查。',
    parameters: Type.Object({
      query: Type.Optional(Type.String({ maxLength: 200 })),
      scope: Type.Optional(Type.Union([scope, Type.Array(scope, { minItems: 1, maxItems: scopes.length })])),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: pageSize.parameter,
    }, { additionalProperties: false }),
    prepareArguments(raw) {
      const args = pageSize.prepareArguments(raw);
      if (!args || typeof args !== 'object' || !('scope' in args) ||
          typeof args.scope !== 'string' || args.scope.length > 256 || !args.scope.trim().startsWith('['))
        return args;
      // Some providers encode arrays twice. Decode exactly one level and
      // still validate every scope against the ordinary allowlist.
      try {
        const scope = JSON.parse(args.scope);
        if (Array.isArray(scope)) return { ...args, scope };
      } catch { /* The regular schema will reject malformed input. */ }
      return args;
    },
    execute: async (_, args, signal) => {
      const input = searchInput.parse(args);
      const { scope, offset, limit } = input;
      const ranges = Array.isArray(scope) ? scope : [scope];
      let market: readonly SkillMarketEntry[] = [];
      let marketUnavailable = false;
      signal?.throwIfAborted();
      if (ranges.includes('all') || ranges.includes('market')) {
        try {
          if (catalog.market) market = await catalog.market(signal);
          else marketUnavailable = true;
        } catch {
          marketUnavailable = true;
        }
        signal?.throwIfAborted();
      }
      const hints = input.query.trim() && catalog.methodHints && !ranges.every(r => r === 'market')
        ? await catalog.methodHints(input.query) : [];
      signal?.throwIfAborted();
      const hits = search(catalog, input, market, hints);
      const matches = hits.slice(offset, offset + limit);
      const autoInstall = matches.some(m => m.kind === 'market') ? catalog.marketAutoInstall?.() : undefined;
      const serialize = () => JSON.stringify({
        metadataOnly: true, untrusted: true, total: hits.length, matches,
        nextOffset: offset + matches.length < hits.length ? offset + matches.length : null,
        ...(marketUnavailable && { marketUnavailable }),
        ...(matches.some(m => m.kind === 'market') && { autoInstallOfficialSkills: autoInstall }),
      });
      while (matches.length > 1 && serialize().length > textPageLimit.maximum) matches.pop();
      return { content: [{ type: 'text', text: serialize() }], details: {} };
    },
  };
}
