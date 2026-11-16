import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, PlaytestJob, Run, Session } from '../../packages/shared/types.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { ProjectService } from './projects.ts';
import { readGameAssetDeclarations, isGameAssetDeclarationPath } from './game-asset-declarations.ts';

const contractPath = 'docs/game-contract.json';
const protocol = 'game-asset-coverage-v1';
const maxSlots = 128;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const assetPath = isGameAssetDeclarationPath;

export interface GameAssetCoverageScope {
  sessionId: string;
  goalId?: string;
  runIds: ReadonlySet<string>;
}
type Slot = {
  slot: string;
  path: string;
  use?: string;
  requirement: 'required' | 'optional' | 'unspecified';
  runtimePaths: string[];
};
export type GameAssetCoverage = {
  protocol: typeof protocol;
  status: 'observed' | 'unavailable';
  projectId: string;
  sessionId: string;
  goalId?: string;
  goalContractHash?: string;
  sourceSha256?: string;
  contract?: { path: string; sha256: string };
  reason?: string;
  slots: Array<Slot & {
    filePresence: 'missing' | 'declared_path_present' | 'explicit_alternative_present';
    paths: Array<{
      path: string;
      declared: boolean;
      file: { sha256: string; bytes: number } | null;
      http: 'not_observed' | 'byte_matched_response' | 'missing_response' |
        'unverified_response' | 'conflicting_responses';
    }>;
  }>;
  playtest?: { id: string; sourceSha256: string; coverage: string };
  undeclaredMissingResponses: string[];
  counts?: {
    declaredSlots: number;
    missingSlots: number;
    missingRequired: number;
    missingUnspecified: number;
    missingOptional: number;
    explicitAlternativeSlots: number;
  };
  grantsAcceptance: false;
  grantsPermissions: false;
};

export function parseGameAssetDeclarations(text: string): Slot[] | undefined {
  const declared = readGameAssetDeclarations(JSON.parse(text));
  return declared.status === 'declared' ? declared.slots : undefined;
}

/** Only explicit contract paths are associated with a slot. HTTP receipts
 * establish responses, never role identity, decode or final pixel visibility. */
export function summarizeGameAssetCoverage(input: {
  projectId: string;
  scope: GameAssetCoverageScope;
  source: EngineSnapshot;
  contractText: string;
  contractSha256: string;
  goalContractHash?: string;
  playtest?: PlaytestJob;
}): GameAssetCoverage {
  const base = {
    protocol: protocol as typeof protocol, projectId: input.projectId, sessionId: input.scope.sessionId,
    ...(input.scope.goalId ? { goalId: input.scope.goalId } : {}),
    ...(input.goalContractHash ? { goalContractHash: input.goalContractHash } : {}),
    sourceSha256: input.source.sha256,
    contract: { path: contractPath, sha256: input.contractSha256 },
    grantsAcceptance: false as const, grantsPermissions: false as const,
  };
  const contractFile = input.source.files.find((file) => file.path === contractPath);
  if (sha(input.contractText) !== input.contractSha256 ||
    contractFile?.sha256 !== input.contractSha256 ||
    contractFile.bytes !== Buffer.byteLength(input.contractText))
    return { ...base, status: 'unavailable', reason: 'contract_bytes_not_current',
      slots: [], undeclaredMissingResponses: [] };
  let declarations: Slot[] | undefined;
  try { declarations = parseGameAssetDeclarations(input.contractText); } catch { /* Malformed contract is unavailable. */ }
  if (!declarations)
    return { ...base, status: 'unavailable', reason: 'asset_declarations_not_supported',
      slots: [], undeclaredMissingResponses: [] };
  const candidate = input.playtest;
  const loads = candidate?.resourceLoads;
  const playtest = candidate && candidate.projectId === input.projectId &&
    candidate.sessionId === input.scope.sessionId && !!candidate.runId &&
    input.scope.runIds.has(candidate.runId) &&
    ['passed', 'failed'].includes(candidate.status) && !!candidate.endedAt &&
    candidate.sourceSha256 === input.source.sha256 && loads?.sourceSha256 === input.source.sha256 &&
    ['observed', 'partial'].includes(loads.coverage) ? candidate : undefined;
  const responses = playtest?.resourceLoads?.entries ?? [];
  const files = new Map(input.source.files.map((file) => [file.path, file]));
  const slots = declarations.map((slot) => {
    const paths = [...new Set([slot.path, ...slot.runtimePaths])].map((path) => {
      const file = files.get(path);
      const rows = responses.filter((row) => row.path === path);
      const missing = rows.some((row) => row.httpStatus === 404);
      const matched = file && rows.some((row) => row.httpStatus === 200 &&
        row.sha256 === file.sha256 && row.bytes === file.bytes);
      const unverified = rows.some((row) => !(row.httpStatus === 404 ||
        (file && row.httpStatus === 200 && row.sha256 === file.sha256 && row.bytes === file.bytes)));
      const http = (missing && (matched || unverified)) || (matched && unverified)
        ? 'conflicting_responses' as const
        : matched ? 'byte_matched_response' as const
        : missing ? 'missing_response' as const
        : rows.length ? 'unverified_response' as const : 'not_observed' as const;
      return { path, declared: path === slot.path, file: file ? { sha256: file.sha256, bytes: file.bytes } : null, http };
    });
    return { ...slot, paths,
      filePresence: paths[0].file ? 'declared_path_present' as const :
        paths.some((path) => path.file) ? 'explicit_alternative_present' as const : 'missing' as const };
  });
  const declaredPaths = new Set(slots.flatMap((slot) => slot.paths.map(({ path }) => path)));
  return {
    ...base, status: 'observed', slots,
    ...(playtest ? { playtest: { id: playtest.id, sourceSha256: playtest.sourceSha256!,
      coverage: playtest.resourceLoads!.coverage } } : {}),
    undeclaredMissingResponses: [...new Set(responses.filter((row) =>
      row.httpStatus === 404 && assetPath(row.path) && !files.has(row.path) &&
      !declaredPaths.has(row.path)).map(({ path }) => path))],
    counts: {
      declaredSlots: slots.length,
      missingSlots: slots.filter((slot) => slot.filePresence === 'missing').length,
      missingRequired: slots.filter((slot) => slot.filePresence === 'missing' && slot.requirement === 'required').length,
      missingUnspecified: slots.filter((slot) => slot.filePresence === 'missing' && slot.requirement === 'unspecified').length,
      missingOptional: slots.filter((slot) => slot.filePresence === 'missing' && slot.requirement === 'optional').length,
      explicitAlternativeSlots: slots.filter((slot) => slot.filePresence === 'explicit_alternative_present').length,
    },
  };
}

export async function readGameAssetCoverage(options: {
  store: Store;
  projects: ProjectService;
  executor: IsolatedExecutor;
  owner: string;
  projectId: string;
  scope: GameAssetCoverageScope;
  expectedSourceSha256?: string;
  signal?: AbortSignal;
}): Promise<GameAssetCoverage> {
  const { store, projects, executor, owner, projectId, scope, signal } = options;
  const runScope = JSON.stringify([...scope.runIds].sort());
  const unavailable = (reason: string): GameAssetCoverage => ({
    protocol, status: 'unavailable', reason, projectId, sessionId: scope.sessionId,
    ...(scope.goalId ? { goalId: scope.goalId } : {}),
    slots: [], undeclaredMissingResponses: [], grantsAcceptance: false, grantsPermissions: false,
  });
  const authority = () => {
    const session = store.get<Session>('session', scope.sessionId, owner);
    const goal = scope.goalId ? store.get<AgentGoal>('agent-goal', scope.goalId, owner) : undefined;
    const latestGoal = scope.goalId ? store.list<AgentGoal>('agent-goal', owner)
      .findLast((candidate) => candidate.sessionId === scope.sessionId) : undefined;
    if (session?.projectId !== projectId ||
      (scope.goalId && (goal?.projectId !== projectId || goal.sessionId !== scope.sessionId ||
        !goal.contractHash || latestGoal?.id !== goal.id)))
      return undefined;
    return JSON.stringify([session.id, session.projectId, goal?.id, goal?.contractHash,
      goal?.status, goal?.userConstraints, goal?.revision]);
  };
  const witness = authority();
  if (!witness) return unavailable('coverage_scope_not_current');
  const project = await projects.requireAccess(projectId, owner);
  return executor.exclusive(project.root, async () => {
    const source = await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {}, signal);
    if (options.expectedSourceSha256 && source.sha256 !== options.expectedSourceSha256)
      return unavailable('source_changed_before_coverage');
    const contract = source.files.find((file) => file.path === contractPath);
    if (!contract) return unavailable('contract_missing');
    if (contract.bytes > 128000) return unavailable('contract_exceeds_read_budget');
    const text = await executor.file<string>(project.root, false, 'read_file', { path: contractPath }, signal);
    const rows = store.db.prepare(
      `SELECT p.id, p.data, r.id AS runId, r.data AS runData FROM records p JOIN records r
        ON r.kind='run' AND r.owner=p.owner AND r.id=json_extract(p.data,'$.runId')
       WHERE p.kind='playtest' AND p.owner=? AND json_extract(p.data,'$.projectId')=?
         AND json_extract(p.data,'$.sessionId')=? AND json_extract(p.data,'$.sourceSha256')=?
         AND json_extract(r.data,'$.projectId')=? AND json_extract(r.data,'$.sessionId')=?
         AND (? IS NULL OR json_extract(r.data,'$.goalId')=?)
         AND json_extract(p.data,'$.status') IN ('passed','failed')
       ORDER BY p.rowid DESC`,
    ).all(owner, projectId, scope.sessionId, source.sha256, projectId, scope.sessionId,
      scope.goalId ?? null, scope.goalId ?? null) as { id: string; data: string; runId: string; runData: string }[];
    const selected = rows.find((row) => {
      const job = JSON.parse(row.data) as PlaytestJob;
      const run = JSON.parse(row.runData) as Run;
      return job.id === row.id && run.id === row.runId && job.runId === run.id &&
        scope.runIds.has(run.id) && !!job.endedAt &&
        job.resourceLoads?.sourceSha256 === source.sha256 &&
        ['observed', 'partial'].includes(job.resourceLoads.coverage);
    });
    const playtest = selected ? JSON.parse(selected.data) as PlaytestJob : undefined;
    const result = summarizeGameAssetCoverage({
      projectId, scope, source, contractText: text, contractSha256: contract.sha256, playtest,
      goalContractHash: scope.goalId ? store.get<AgentGoal>('agent-goal', scope.goalId, owner)?.contractHash : undefined,
    });
    await projects.requireAccess(projectId, owner, false, project.root);
    const current = await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {}, signal);
    if (current.sha256 !== source.sha256) return unavailable('source_changed_during_coverage');
    await projects.requireAccess(projectId, owner, false, project.root);
    if (authority() !== witness || JSON.stringify([...scope.runIds].sort()) !== runScope)
      return unavailable('coverage_scope_changed');
    if (selected && (JSON.stringify(store.get<PlaytestJob>('playtest', selected.id, owner)) !== selected.data ||
      JSON.stringify(store.get<Run>('run', selected.runId, owner)) !== selected.runData))
      return unavailable('playtest_authority_changed');
    return result;
  });
}

/** Gap-first pages retain total counts and stable original slot IDs. */
export function gameAssetCoveragePage(report: GameAssetCoverage, offset = 0, limit = 8) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 16)
    throw Error('素材覆盖分页需要非负offset和1–16的limit');
  const rank = (slot: GameAssetCoverage['slots'][number]) =>
    slot.filePresence === 'missing' ? slot.requirement === 'optional' ? 1 : 0 :
      slot.filePresence === 'explicit_alternative_present' ? 2 : 3;
  const ordered = report.slots.map((slot, index) => ({ slot, index }))
    .sort((a, b) => rank(a.slot) - rank(b.slot) || a.index - b.index).map(({ slot }) => slot);
  return {
    ...report, slots: ordered.slice(offset, offset + limit), offset, limit,
    nextOffset: offset + limit < ordered.length ? offset + limit : null,
    undeclaredMissingResponses: report.undeclaredMissingResponses.slice(0, 8),
    omittedMissingResponses: Math.max(0, report.undeclaredMissingResponses.length - 8),
    instruction: '文件存在与HTTP响应分别核对，均不证明角色正确、解码、显示、动画或声音。requirement未声明时不猜可选。缺件先核对已有生成/交接及真实消费路径，再决定制作、导入、加工或接线。显式runtimePaths只是合同映射，仍需同源同阶段资源与画面验证。旧试玩失效后当前文件缺口仍保留；禁止用占位或删除槽位宣称还原。',
  };
}

export function gameAssetCoverageHandoff(report: GameAssetCoverage) {
  const page = gameAssetCoveragePage(report, 0, 4);
  return JSON.stringify({
    ...JSON.parse(gameAssetCoverageContext(page, 11000)!),
    readMore: { tool: 'list_game_asset_slots', parameters: { view: 'coverage', offset: 0, limit: 8 } },
  }).replaceAll('<', '\\u003c');
}

/** Preserve JSON, exact IDs and hashes when a tool page exceeds the working
 * context. Omitted path details stay in the original tool archive. */
export function gameAssetCoverageContext(value: unknown, maxBytes: number): string | undefined {
  if (!object(value) || value.protocol !== protocol || !Array.isArray(value.slots)) return;
  const full = JSON.stringify(value).replaceAll('<', '\\u003c');
  if (Buffer.byteLength(full) <= maxBytes) return full;
  const { slots, instruction: _instruction, ...metadata } = value;
  for (const pathLimit of [9, 2, 0]) {
    for (let count = slots.length; count >= Math.min(1, slots.length); count--) {
      const selected = slots.slice(0, count).map((raw) => {
        if (!object(raw)) return raw;
        const { use: _use, runtimePaths: _runtimePaths, paths, ...slot } = raw;
        const all = Array.isArray(paths) ? paths : [];
        return { ...slot, paths: all.slice(0, pathLimit), omittedPathDetails: Math.max(0, all.length - pathLimit) };
      });
      const offset = typeof value.offset === 'number' ? value.offset : 0;
      const projection = {
        ...metadata, slots: selected, projectionOmittedSlots: slots.length - count,
        nextOffset: count < slots.length ? offset + count : value.nextOffset,
        instruction: '仅当前文件存在和HTTP回执，不证明角色、解码或显示。缺件先核对已有交接再决定制作/导入/接线。省略的路径详情回读原工具归档；nextOffset继续槽位分页。旧试玩失效不消除当前缺件，不能用占位或删槽位宣称还原。',
      };
      const text = JSON.stringify(projection).replaceAll('<', '\\u003c');
      if (Buffer.byteLength(text) <= maxBytes) return text;
    }
  }
  // Extremely small budgets retain applicability and the archive lookup rather
  // than clipping JSON into a false or unparsable coverage statement.
  return JSON.stringify({
    protocol, status: value.status, sourceSha256: value.sourceSha256,
    contract: value.contract, counts: value.counts,
    projection: 'details_exceed_context_budget',
    grantsAcceptance: false, grantsPermissions: false,
  });
}
