import type { CollaborationRole } from '../../packages/shared/collaboration.ts';
import { GameContractFormatError } from './game-contract-format.ts';

export interface GameDependencyGraph {
  protocol: 'game-dependency-graph-v1';
  roles: Array<{ roleId: string; dependsOnRoles: string[] }>;
  edges: Array<{ producer: string; consumer: string; declaration: string }>;
}
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Declarations schedule work; names and prose never establish dependencies.
 * Same-role modules share a worker. Cross-role cycles require a different
 * slice/contract and are diagnosed before creating tasks or acquiring leases. */
export function gameDependencyGraph(contract: Record<string, unknown>,
  roles: readonly CollaborationRole[], mainPaths: readonly string[]): GameDependencyGraph {
  const modules = (contract.modules ?? contract.interfaces) as Record<string, unknown>;
  const files = new Map<string, string[]>(), owners = new Map<string, string>();
  const issues: Array<{ path: string; detail: string }> = [];
  const add = (path: string, detail: string) => issues.push({ path, detail });
  for (const [key, api] of Object.entries(modules)) {
    const paths = object(api) && Array.isArray(api.paths) ? api.paths as string[]
      : object(api) && typeof api.path === 'string' ? [api.path]
      : /[/.]/u.test(key) ? [key] : [];
    files.set(key, paths);
    for (const path of paths) {
      const matching = roles.filter(role => role.writePaths.some(scope =>
        scope === path || scope.endsWith('/') && path.startsWith(scope)));
      if (matching.length === 1 && !mainPaths.includes(path)) owners.set(path, matching[0].id);
      else if (mainPaths.includes(path) && !matching.length) owners.set(path, 'main');
    }
  }
  const edges: GameDependencyGraph['edges'] = [];
  const edge = (producer: string, consumer: string, declaration: string) => {
    const from = owners.get(producer), to = owners.get(consumer);
    if (!from || !to) return add(declaration, `生产/消费文件必须有唯一具体owner：${producer} → ${consumer}`);
    if (from === to || to === 'main') return; // Main remains the integration owner.
    if (from === 'main') return add(declaration,
      `下游${consumer}等待Main产物${producer}；请先由Main完成并核验，或声明可独立交付的生产者，不能用文件存在代替已核验交付。`);
    if (!edges.some(e => e.producer === producer && e.consumer === consumer))
      edges.push({ producer, consumer, declaration });
  };
  for (const [key, api] of Object.entries(modules)) {
    if (!object(api) || api.dependsOn === undefined) continue;
    const pointer = '/modules/' + key.replaceAll('~', '~0').replaceAll('/', '~1') + '/dependsOn';
    if (!Array.isArray(api.dependsOn) || !api.dependsOn.length || api.dependsOn.length > 16 ||
      api.dependsOn.some(v => typeof v !== 'string') ||
      new Set(api.dependsOn).size !== api.dependsOn.length) {
      add(pointer, 'dependsOn必须为1–16项不重复的模块key或具体生产文件路径。'); continue;
    }
    const consumers = files.get(key)!;
    if (!consumers.length) add(pointer, '依赖消费者必须声明具体path/paths。');
    for (const dependency of api.dependsOn as string[]) {
      const producers = files.get(dependency) ?? (owners.has(dependency) ? [dependency] : []);
      if (!producers.length) add(pointer, `依赖生产者未声明具体模块：${dependency}`);
      for (const producer of producers) for (const consumer of consumers) edge(producer, consumer, pointer);
    }
  }
  // Old event name arrays are descriptive and retain their old semantics.
  if (object(contract.events)) for (const [name, event] of Object.entries(contract.events)) {
    if (!object(event) || event.producer === undefined && event.consumers === undefined) continue;
    if (typeof event.producer === 'string' && Array.isArray(event.consumers) &&
      event.consumers.every(c => typeof c === 'string')) continue; // Historical role-name declarations.
    const pointer = '/events/' + name.replaceAll('~', '~0').replaceAll('/', '~1');
    if (!object(event.producer) || typeof event.producer.path !== 'string' ||
      !Array.isArray(event.consumers) || !event.consumers.length ||
      event.consumers.some(c => !object(c) || typeof c.path !== 'string')) {
      add(pointer, '事件依赖需producer:{path}和非空consumers:[{path}]，方法及payload仍按原接口核验。');
      continue;
    }
    for (const consumer of event.consumers as Array<{ path: string }>)
      edge(event.producer.path, consumer.path, pointer);
  }
  const graph: GameDependencyGraph = {
    protocol: 'game-dependency-graph-v1', edges,
    roles: roles.map(role => ({ roleId: role.id, dependsOnRoles: [...new Set(edges
      .filter(e => owners.get(e.consumer) === role.id).map(e => owners.get(e.producer)!))].sort() })),
  };
  const active = new Set<string>(), done = new Set<string>();
  const visit = (id: string, chain: string[]) => {
    if (active.has(id)) { add('/modules', `跨角色依赖循环：${[...chain, id].join(' → ')}；请调整可验证功能切片。`); return; }
    if (done.has(id)) return;
    active.add(id);
    for (const parent of graph.roles.find(r => r.roleId === id)?.dependsOnRoles ?? []) visit(parent, [...chain, id]);
    active.delete(id); done.add(id);
  };
  for (const role of roles) visit(role.id, []);
  if (issues.length) throw new GameContractFormatError(issues);
  return graph;
}
