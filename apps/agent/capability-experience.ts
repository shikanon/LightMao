import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import type { ToolDetail, Plugin, SkillSummary } from '../../packages/shared/types.ts';
import type { ExpertTeamId } from '../../packages/shared/expert-teams.ts';
import type { Store } from '../../packages/shared/store.ts';
import { memoryContentSha, type MemoryEvidenceSource } from './memory-evidence.ts';
import { memoryToolReceipt } from './project-memory-receipts.ts';

// The model chooses the scenario, interpretation and whether it is reusable.
// The host binds real usage and separate evidence, never an inferred user intent.
export const methodSchema = z.object({
  useRef: z.string().min(1).max(128),
  outcome: z.enum(['prefer', 'avoid']),
}).strict();
type Method = z.infer<typeof methodSchema>;
type Target = { tool: string; plugin?: { id: string; version: string } } |
  { skillId: string; version: string; name: string };
export type MethodExperience = {
  team: ExpertTeamId | null;
  target: Target;
  outcome: Method['outcome'];
  useRef: string;
  useSha: string;
  runId: string;
  elapsedMs?: number;
};
export type MethodHint = Pick<MethodExperience, 'target' | 'outcome'> & { noteId: string; revision?: number };
export type MethodCatalog = { plugins: readonly Plugin[]; skills: readonly SkillSummary[] };

export function provider(plugins: readonly Plugin[], tool: string) {
  const owners = plugins.filter(p => p.installed && p.enabled && p.available !== false && p.tools.includes(tool));
  return owners.length === 1 ? owners[0] : undefined;
}

export function applicableMethod(target: Target, catalog: MethodCatalog) {
  if ('skillId' in target)
    return catalog.skills.some(s => s.enabled && s.id === target.skillId && s.sha256 === target.version);
  const p = provider(catalog.plugins, target.tool);
  return target.plugin ? p?.id === target.plugin.id && p.version === target.plugin.version :
    !catalog.plugins.some(p => p.tools.includes(target.tool));
}

// These are protocol outcomes from host checks, not free-form tool text.
function assessment(name: string, details: unknown): Method['outcome'] | undefined {
  const result = details as { reviewId?: string; verdict?: string;
    playtest?: { id?: string; sourceSha256?: string; status?: string };
    verification?: { status?: string; sourceSha256?: string } } | undefined;
  const check = name === 'verify_project' ? result?.verification :
    (name === 'run_browser_playtest' || name === 'run_godot_playtest') && result?.playtest?.id ? result.playtest : undefined;
  if (check?.sourceSha256) {
    if (check.status === 'passed') return 'prefer';
    if (check.status === 'failed') return 'avoid';
  }
  if (name === 'review_visual_output' && result?.reviewId) {
    if (result.verdict === 'pass') return 'prefer';
    if (result.verdict === 'revise') return 'avoid';
  }
}

const metadata = new Set(['project_memory', 'propose_project_memory', 'load_capabilities',
  'search_capabilities', 'read_tool_result', 'search_tool_result', 'search_archive', 'read_session_history']);
// Only machine-reported codes are checked here. No user text, provider
// prose or commands are used to classify intent or infer a bad method.
const environmental = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND',
  'ECONNREFUSED', 'EAI_AGAIN', 'ABORT_ERR', 'INVALID_ARGUMENT', 'INVALID_PARAMS',
  'PERMISSION_DENIED', 'UNAUTHENTICATED', 'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED', 'TIMEOUT',
  'FILE_AUTH_CHANGED', 'PROJECT_AUTH_CHANGED', 'PROJECT_AUTH_REQUIRED', 'PROJECT_READ_ONLY',
  'ERR_ACCESS_DENIED', 'SANDBOX_UNAVAILABLE', 'EBUSY', 'EROFS', 'ENOTDIR', 'EISDIR',
]);
export function executionFailure(detail: ToolDetail) {
  const code = String(detail.diagnostic?.code ?? '').toUpperCase();
  if (!code || environmental.has(code) || /^[45]\d\d$/.test(code)) return false;
  return detail.state === 'failed' && !detail.systemPermission &&
    detail.diagnostic?.delivery === 'failed' && detail.diagnostic.recovery !== 'correct_input' &&
    detail.diagnostic.recovery !== 'verify_first';
}

/** Only kept for this run. This hint rides on the next normal request, and
 * neither saves a guess about causality nor starts an extra model turn. */
export class MethodObservations {
  private started = new Map<string, number>();
  private timings = new Map<string, number>();
  private failures = new Map<string, string>();
  private pending = '';
  private offered = new Set<string>();

  start(call: string) { this.started.set(call, performance.now()); }

  observe(detail: ToolDetail, details: unknown, args: unknown) {
    const start = this.started.get(detail.toolCallId);
    this.started.delete(detail.toolCallId);
    if (start !== undefined && detail.state === 'completed') {
      this.timings.set(detail.id, Math.max(0, Math.round(performance.now() - start)));
    }
    if (detail.name === 'propose_project_memory') { this.pending = ''; return; }
    if (metadata.has(detail.name)) return;
    const outcome = assessment(detail.name, details);
    if (!outcome && !executionFailure(detail)) return;
    const key = detail.name + ':' + (outcome ?? detail.diagnostic?.code + ':' + memoryContentSha(JSON.stringify(args ?? {})));
    if (this.offered.has(key)) return;
    const short = (id: string) => 'r_' + id.slice(0, 12);
    if (outcome) {
      this.pending = '检查依据 ' + short(detail.id) + '。';
    } else {
      const previous = this.failures.get(key);
      this.failures.set(key, detail.id);
      if (!previous || detail.id === previous) return;
      this.pending = '同一操作重复失败 ' + short(previous) + '、' + short(detail.id) + '。';
    }
    this.offered.add(key);
  }

  duration(id: string) { return this.timings.get(id); }

  hint(names: string[]) {
    if (!this.pending || !names.includes('project_memory') ||
        !names.some(n => n === 'load_capabilities' || n === 'propose_project_memory')) return '';
    const signal = this.pending;
    this.pending = '';
    return signal + '若能归因到具体工具、插件或技能，用 memory 组 propose_project_memory 的 method 记录适用场景、效果和取舍。排除偶发故障、权限和输入错误。';
  }
}

export type ExperienceContext = {
  team: ExpertTeamId | null;
  catalog: () => MethodCatalog;
  resolve: (ref: string) => string;
  observations: MethodObservations;
};

export function bindMethod(
  store: Store, owner: string, projectId: string, sessionId: string, visible: ReadonlySet<string>,
  context: ExperienceContext, method: Method, evidence: Pick<MemoryEvidenceSource, 'kind' | 'ref'>,
): MethodExperience {
  const useRef = context.resolve(method.useRef);
  const read = (id: string) => memoryToolReceipt(store, owner, projectId, sessionId, visible, id);
  const use = read(useRef);
  if (!use || metadata.has(use.detail.name) || use.detail.systemPermission ||
      use.resultDetails?.projectContextFile || use.resultDetails?.externalFile || useRef === evidence.ref)
    throw Error('请提供本会话实际采用的方法回执，和另一条独立的效果证据。');
  const { detail } = use;
  const { outcome } = method;
  if (evidence.kind === 'tool') {
    const check = read(evidence.ref);
    if (!check || check.detail.runId !== detail.runId || check.detail.at < detail.at)
      throw Error('效果证据须是本次使用之后同一运行的检查或复试。');
    // Detail rows are inserted on start and updated on completion. Two
    // operations can share a timestamp. A skill lookup followed immediately
    // by a check of pre-existing output says nothing about using the skill.
    const position = store.db.prepare("SELECT rowid FROM records WHERE kind='tool-detail' AND id=? AND owner=?");
    const start = position.get(useRef, owner)!.rowid;
    const end = position.get(evidence.ref, owner)!.rowid;
    if (Number(end) <= Number(start)) throw Error('检查或复试须在实际使用之后开始。');
    if (detail.name === 'read_skill_resource') {
      const actions = store.db.prepare(`SELECT json_extract(data,'$.name') AS name FROM records
        WHERE rowid>? AND rowid<? AND kind='tool-detail' AND owner=?
          AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
          AND json_extract(data,'$.runId')=? AND json_extract(data,'$.state')='completed'
          AND NOT json_extract(data,'$.isError')`).all(start, end, owner, projectId, sessionId, detail.runId);
      const excluded = new Set([...metadata, 'read_skill_resource', 'update_plan', 'record_progress',
        'verify_project', 'review_visual_output', 'run_browser_playtest', 'run_godot_playtest']);
      if (!actions.some(a => !excluded.has(String(a.name))))
        throw Error('只阅读技能不能说明效果。请引用应用该技能完成操作之后的检查。');
    }
    const verdict = assessment(check.detail.name, check.resultDetails);
    const repeated = outcome === 'avoid' && executionFailure(detail) && executionFailure(check.detail) &&
      detail.name === check.detail.name && detail.diagnostic?.code === check.detail.diagnostic?.code &&
      isDeepStrictEqual(use.args, check.args);
    if (!repeated && (use.failed || verdict !== outcome || (outcome === 'prefer' && check.failed)))
      throw Error('请以独立质量检查、相同执行故障的复试或用户反馈为依据，无法验证时跳过。');
  } else {
    const message = store.db.prepare(`SELECT 1 FROM records s,json_each(s.data,'$.messages') m
      WHERE s.owner=? AND s.kind='session' AND s.id=? AND json_extract(s.data,'$.projectId')=?
      AND json_extract(m.value,'$.id')=? AND json_extract(m.value,'$.role')='user'
      AND json_extract(m.value,'$.at')>=? AND json_extract(m.value,'$.origin') IS NULL
      AND coalesce(json_extract(m.value,'$.sample'),0)=0`)
      .get(owner, sessionId, projectId, evidence.ref, detail.at);
    if (!message || use.failed) throw Error('需要在实际使用之后收到的用户反馈。');
  }
  const catalog = context.catalog();
  const plugin = provider(catalog.plugins, detail.name);
  let target: Target;
  if (detail.name === 'read_skill_resource') {
    const { skillId, version } = use.value ?? {};
    if (use.failed || typeof skillId !== 'string' || typeof version !== 'string' ||
        use.value?.source !== 'selected-skill-resource' || use.args.tool)
      throw Error('记录技能经验需要已读取的技能正文和独立的效果证据。');
    const skill = catalog.skills.find(s => s.id === skillId && s.sha256 === version);
    if (!skill || use.args.skillId !== skillId && !String(use.args.skillId).startsWith('market:'))
      throw Error('请核对技能和本轮使用的版本。');
    target = { skillId, version, name: skill.name };
  } else {
    target = { tool: detail.name, ...(plugin && { plugin: { id: plugin.id, version: plugin.version } }) };
  }
  if (!applicableMethod(target, catalog)) throw Error('该方法已更新、不可用或无法确定插件归属。');
  return { team: context.team, target, outcome, useRef, runId: detail.runId, useSha: detail.sha256,
    ...('tool' in target && { elapsedMs: context.observations.duration(useRef) }) };
}

export function methodText(method: MethodExperience, claim: string) {
  const t = method.target;
  const name = 'skillId' in t ? '技能「' + t.name + '」' :
    (t.plugin ? '插件 ' + t.plugin.id + ' ' + t.plugin.version + ' 的 ' : '') + t.tool;
  const time = method.elapsedMs === undefined ? '' : '（本次调用 ' + method.elapsedMs + ' ms）';
  return (method.outcome === 'prefer' ? '可优先考虑' : '可后置尝试') + name + time + '。' + claim;
}

export function methodReceiptPresent(store: Store, owner: string, projectId: string, method: MethodExperience) {
  const detail = store.get<ToolDetail>('tool-detail', method.useRef, owner);
  return detail?.ownerId === owner && detail.projectId === projectId && detail.runId === method.runId &&
    detail.sha256 === method.useSha && detail.id === memoryContentSha([projectId, detail.runId, detail.toolCallId].join('\0')) &&
    !!store.db.prepare("SELECT 1 FROM records WHERE kind='tool-payload' AND owner=? AND id=?").get(owner, method.useRef);
}
