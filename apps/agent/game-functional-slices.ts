import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CollaborationRole } from '../../packages/shared/collaboration.ts';
import { GameContractFormatError, type GameContractFormatIssue } from './game-contract-format.ts';
import type { GameDependencyGraph } from './game-dependency-graph.ts';
import { playtestCondition } from './playtest-conditions.ts';
import { resourcePath } from './resource-leases.ts';
import { playtestCaptureTargetIdPattern } from './assessment-sampling.ts';

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const id = z.string().regex(/^[A-Za-z][\w:-]{0,119}$/u);
const note = z.string().min(1).max(1200).refine(v => !!v.trim());
const ids = z.array(id).min(1).max(32).refine(v => new Set(v).size === v.length);
const moduleIds = z.array(z.string().min(1).max(300)).min(1).max(32)
  .refine(v => new Set(v).size === v.length);
const condition = playtestCondition.superRefine((v, ctx) => {
  if (v.op !== 'truthy' && !Object.hasOwn(v, 'value'))
    ctx.addIssue({ code: 'custom', message: '比较条件需明确value；省略值不能证明初始条件或行为。' });
  if (['gte', 'lte'].includes(v.op) && typeof v.value !== 'number')
    ctx.addIssue({ code: 'custom', message: '数值比较需有限number值。' });
});
const input = z.object({
  id, intent: note, actionId: z.string().regex(/^[\w:-]{1,120}$/u),
  operation: z.enum(['CLICK', 'PRESS_KEY', 'TYPE_TEXT', 'SELECT']),
  when: z.array(condition).min(1).max(12),
}).strict();
const commonCheck = { id, inputIds: ids, expectation: note };
const check = z.discriminatedUnion('kind', [
  z.object({
    ...commonCheck, kind: z.literal('behavior'),
    assertion: condition.safeExtend({ timing: z.enum(['final', 'ever']).optional() }),
    expectedEvidence: z.literal('original-state-observation'),
  }).strict(),
  z.object({
    ...commonCheck, kind: z.literal('render'),
    captureTargetId: z.string().regex(new RegExp('^' + playtestCaptureTargetIdPattern + '$', 'u')),
    when: z.array(condition).min(1).max(12),
    expectedEvidence: z.literal('original-rendered-pixels'),
  }).strict(),
  z.object({
    ...commonCheck, kind: z.literal('audio'),
    when: z.array(condition).min(1).max(12),
    expectedSignal: z.enum(['audible', 'silent']),
    expectedEvidence: z.literal('original-pcm'),
  }).strict(),
]);
const declaration = z.object({
  id, title: note, engine: z.enum(['web', 'godot']),
  moduleIds,
  eventIds: z.array(z.string().min(1).max(120)).max(32)
    .refine(v => new Set(v).size === v.length),
  integrationPaths: z.array(z.string().min(1).max(300)).min(1).max(16)
    .refine(v => new Set(v).size === v.length),
  initialConditions: z.array(condition).min(1).max(12),
  playerInputs: z.array(input).min(1).max(32),
  checks: z.array(check).min(3).max(36),
  unknowns: z.array(note).max(32),
}).strict();
export type GameFunctionalSliceDeclaration = z.infer<typeof declaration>;
type ModuleVersion = {
  id: string; owner: string; paths: string[]; interface: unknown; sha256: string;
};
type EventVersion = { id: string; interface: Record<string, unknown>; sha256: string };
export interface GameFunctionalSlices {
  protocol: 'game-functional-slices-v1';
  slices: Array<{
    declaration: GameFunctionalSliceDeclaration; sha256: string;
    modules: ModuleVersion[]; events: EventVersion[];
  }>;
  coverage: 'declared-only' | 'undeclared';
  wholeGameVerified: false;
  grantsPermissions: false;
  grantsAcceptance: false;
}

/** Only declarations from the actual parsed contract. No generated task IDs,
 * source versions, runtime observations or acceptance can originate here.
 * Input intents must still match live controls and confirmed host commands. */
export function gameFunctionalSlices(contract: Record<string, unknown>, input: {
  engine: 'web' | 'godot'; entry: string; roles: readonly CollaborationRole[];
  mainPaths: readonly string[]; dependencyGraph: GameDependencyGraph;
}): GameFunctionalSlices {
  const result: GameFunctionalSlices = {
    protocol: 'game-functional-slices-v1', slices: [], coverage: 'undeclared',
    wholeGameVerified: false, grantsPermissions: false, grantsAcceptance: false,
  };
  if (!Object.hasOwn(contract, 'functionalSlices')) return result;
  const parsed = z.array(declaration).min(1).max(32).safeParse(contract.functionalSlices);
  if (!parsed.success) throw new GameContractFormatError(parsed.error.issues.map(issue => ({
    path: '/functionalSlices/' + issue.path.join('/'), detail: issue.message,
  })));
  const issues: GameContractFormatIssue[] = [];
  const add = (path: string, detail: string) => issues.push({ path, detail });
  const modules = contract.modules ?? contract.interfaces;
  if (!object(modules)) throw new GameContractFormatError([
    { path: '/modules', detail: '功能切片必须绑定实际冻结的具体模块。' },
  ]);
  const concrete = new Map<string, ModuleVersion>(), declaredPaths = new Map<string, string[]>();
  for (const [key, api] of Object.entries(modules)) {
    const paths = object(api) && Array.isArray(api.paths) ? api.paths :
      object(api) && typeof api.path === 'string' ? [api.path] :
      /[/.]/u.test(key) ? [key] : [];
    if (!paths.length || paths.some(p => typeof p !== 'string')) continue;
    const owners = paths.map(path => {
      const roles = input.roles.filter(role => role.writePaths.some(scope =>
        scope === path || scope.endsWith('/') && path.startsWith(scope)));
      return input.mainPaths.includes(path) && !roles.length ? 'main' :
        !input.mainPaths.includes(path) && roles.length === 1 ? roles[0].id : undefined;
    });
    for (const path of paths as string[]) {
      try { resourcePath(path); } catch { add('/modules/' + key, '功能切片模块路径必须位于当前工程。'); }
      declaredPaths.set(path, [...(declaredPaths.get(path) ?? []), key]);
    }
    if (owners.every(owner => owner && owner === owners[0]))
      concrete.set(key, { id: key, owner: owners[0]!, paths: paths as string[],
        interface: api, sha256: sha(api) });
  }
  const seen = new Set<string>();
  for (const index of parsed.data.keys()) {
    // Validation must not rewrite the declaration or its original JSON field
    // order before hashing the complete original interface version.
    const slice = structuredClone((contract.functionalSlices as GameFunctionalSliceDeclaration[])[index]);
    const pointer = '/functionalSlices/' + index;
    if (seen.has(slice.id)) add(pointer + '/id', '切片ID必须唯一。');
    seen.add(slice.id);
    if (slice.engine !== input.engine)
      add(pointer + '/engine', '切片引擎必须匹配当前实际工程。');
    if (input.engine === 'web' && !input.entry.endsWith('.html') ||
        input.engine === 'godot' && input.entry !== 'project.godot')
      add(pointer + '/engine', '切片入口须匹配现有浏览器或Godot试玩能力。');
    const selected: ModuleVersion[] = [];
    for (const key of slice.moduleIds) {
      const module = concrete.get(key);
      if (!module) { add(pointer + '/moduleIds', `模块${key}没有唯一具体文件owner。`); continue; }
      if (module.paths.some(path => declaredPaths.get(path)?.length !== 1))
        add(pointer + '/moduleIds', `模块${key}的文件被多个模块重复声明。`);
      selected.push(module);
    }
    const paths = new Set(selected.flatMap(m => m.paths));
    for (const path of slice.integrationPaths) {
      try { resourcePath(path); } catch { add(pointer + '/integrationPaths', '接线文件必须位于当前工程。'); }
      if (!input.mainPaths.includes(path) || !paths.has(path) || declaredPaths.get(path)?.length !== 1)
        add(pointer + '/integrationPaths', `接线文件${path}必须是切片内唯一声明的Main具体文件。`);
    }
    if (!slice.integrationPaths.includes(input.entry))
      add(pointer + '/integrationPaths', '必须包含当前唯一Main入口，不能用辅助页面代替切片接入。');
    for (const edge of input.dependencyGraph.edges)
      if (paths.has(edge.consumer) && !paths.has(edge.producer))
        add(pointer + '/moduleIds', `切片缺少实际依赖生产者${edge.producer}，消费者为${edge.consumer}。`);
    // The role scheduler intentionally omits same-role and Main-consumer
    // edges. A complete slice still needs those declared interface inputs.
    const dependencies = new Map<string, string[]>();
    for (const module of selected) {
      const api = module.interface;
      const refs = object(api) && Array.isArray(api.dependsOn) ? api.dependsOn as string[] : [];
      const parents: string[] = [];
      for (const ref of refs) {
        const producer = concrete.get(ref);
        const producerPaths = producer?.paths ?? (declaredPaths.has(ref) ? [ref] : []);
        if (!producerPaths.length || producerPaths.some(path => !paths.has(path)))
          add(pointer + '/moduleIds', `模块${module.id}的完整切片缺少依赖${ref}。`);
        parents.push(...(producer ? [producer.id] : declaredPaths.get(ref) ?? []));
      }
      dependencies.set(module.id, parents);
    }
    const active = new Set<string>(), done = new Set<string>();
    const visit = (key: string) => {
      if (active.has(key)) { add(pointer + '/moduleIds', `切片模块依赖循环涉及${key}。`); return; }
      if (done.has(key)) return;
      active.add(key);
      for (const parent of dependencies.get(key) ?? []) visit(parent);
      active.delete(key); done.add(key);
    };
    for (const key of dependencies.keys()) visit(key);
    const events: EventVersion[] = [];
    for (const key of slice.eventIds) {
      const event = object(contract.events) ? contract.events[key] : undefined;
      if (!object(event) || !object(event.producer) || typeof event.producer.path !== 'string' ||
          typeof event.producer.method !== 'string' || !event.producer.method.trim() ||
          !object(event.payload) || !Object.keys(event.payload).length ||
          !Array.isArray(event.consumers) || !event.consumers.length ||
          event.consumers.some(c => !object(c) || typeof c.path !== 'string' ||
            typeof c.method !== 'string' || !c.method.trim())) {
        add(pointer + '/eventIds', `事件${key}须保留producer/consumers的具体path、method及非空payload约定。`);
        continue;
      }
      const eventPaths = [event.producer.path, ...event.consumers.map(c => (c as { path: string }).path)];
      if (eventPaths.some(path => !paths.has(path)))
        add(pointer + '/eventIds', `事件${key}的生产/消费文件须全部由本切片具体模块声明。`);
      events.push({ id: key, interface: event, sha256: sha(event) });
    }
    const inputIds = new Set(slice.playerInputs.map(i => i.id));
    if (inputIds.size !== slice.playerInputs.length)
      add(pointer + '/playerInputs', '玩家输入ID必须唯一。');
    if (input.engine === 'godot' && slice.playerInputs.some(i =>
      i.operation !== 'PRESS_KEY' || !/^[\w-]{1,60}$/u.test(i.actionId)))
      add(pointer + '/playerInputs', '现有Godot试玩只确认观测中1–60字符的PRESS_KEY动作ID。');
    if (new Set(slice.checks.map(c => c.id)).size !== slice.checks.length)
      add(pointer + '/checks', '行为、画面和声音检查的ID必须全局唯一。');
    if (new Set(slice.checks.filter(c => c.kind === 'render').map(c => c.captureTargetId)).size !==
        slice.checks.filter(c => c.kind === 'render').length)
      add(pointer + '/checks', '画面检查需使用不重复的实际captureTargetId。');
    for (const kind of ['behavior', 'render', 'audio'])
      if (!slice.checks.some(c => c.kind === kind))
        add(pointer + '/checks', `尚缺${kind}的原始证据检查，声明状态不能代替画面或声音。`);
    for (const c of slice.checks)
      if (c.inputIds.some(id => !inputIds.has(id)))
        add(pointer + '/checks', `检查${c.id}引用了未声明的玩家输入。`);
    for (const id of inputIds)
      for (const kind of ['behavior', 'render', 'audio'])
        if (!slice.checks.some(c => c.kind === kind && c.inputIds.includes(id)))
          add(pointer + '/checks', `玩家输入${id}没有${kind}的原始证据检查。`);
    result.slices.push({ declaration: slice, sha256: sha(slice), modules: selected, events });
  }
  if (issues.length) throw new GameContractFormatError(issues);
  result.coverage = 'declared-only';
  return result;
}
