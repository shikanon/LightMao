import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import {
  readGameFunctionalSliceContract, type GameFunctionalSliceContract,
  type GameFunctionalSliceContractPointer,
} from './game-functional-slice-contract.ts';
import { requiredRuleCanonical, requiredRuleHash } from './game-required-rule-source.ts';
import type { RequiredRuleInventoryService } from './game-required-rule-inventory.ts';
import { packRequiredRuleDisplay, requiredRuleDisplaySnapshot } from './game-required-rule-display.ts';
import { sealRequiredRulePage } from './game-required-rule-read.ts';

export const REQUIRED_RULE_MAPPING_KIND = 'required-rule-mapping-v1';
const id = z.string().regex(/^[A-Za-z][\w:-]{0,119}$/u);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const requiredRuleMappingInput = z.array(z.object({
  ruleId: sha, reason: z.string().trim().min(1).max(1600),
  checks: z.array(z.object({ sliceId: id, checkId: id }).strict()).max(1152)
    .refine(values => new Set(values.map(value => `${value.sliceId}:${value.checkId}`)).size === values.length),
}).strict()).max(128).refine(values => new Set(values.map(value => value.ruleId)).size === values.length);
export type RequiredRuleMappingInput = z.input<typeof requiredRuleMappingInput>;
interface MappingHost {
  store: Store; inventory: Pick<RequiredRuleInventoryService, 'read'>;
  /** Host authenticates current full contract bytes and the immutable original
   * dispatch before supplying this binding. Mapping is never runtime evidence. */
  loadContract: (signal: AbortSignal) => Promise<{
    owner: string; pointer: GameFunctionalSliceContractPointer; contractText: string;
    binding: Parameters<typeof readGameFunctionalSliceContract>[4];
  }>;
}
function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
function verifyRecord(store: Store, owner: string, ref: string) {
  const record = store.get<RequiredRuleMappingRecord>(REQUIRED_RULE_MAPPING_KIND, ref, owner);
  must(record && record.id === ref && record.ownerId === owner, '原规则映射不存在或owner不符');
  const { id, sha256, ...body } = record;
  must(sha256 === requiredRuleHash(body) && id === requiredRuleHash([REQUIRED_RULE_MAPPING_KIND, owner, sha256]),
    '原规则映射不可变记录SHA不符');
  return record;
}
async function assemble(host: MappingHost, owner: string, inventoryRef: string,
  raw: RequiredRuleMappingInput, signal: AbortSignal) {
  signal.throwIfAborted();
  const supplied = requiredRuleMappingInput.parse(raw);
  const outcome = await host.inventory.read(owner, inventoryRef, signal);
  must(outcome.applicability === 'current' && outcome.inventory &&
    outcome.originals.resultSha256 && outcome.originals.parsedRef && outcome.originals.parsedSha256,
  '规则映射缺少当前独立提取的完整原始清单链');
  const binding = await host.loadContract(signal);
  must(binding.owner === owner, '规则映射合同不属于当前owner');
  const contract: GameFunctionalSliceContract = readGameFunctionalSliceContract(host.store, owner,
    binding.pointer, binding.contractText, binding.binding);
  // The normative Goal remains immutable across source-only implementation edits.
  const request = host.store.get<{ snapshot: { goal: { id: string; contractHash: string };
    projectId: string; sessionId: string } }>('required-rule-inventory-request-v1', inventoryRef, owner)!;
  must(contract.goalId === request.snapshot.goal.id && contract.goalContractHash === request.snapshot.goal.contractHash &&
    contract.projectId === request.snapshot.projectId && contract.sessionId === request.snapshot.sessionId,
  '规则清单和切片原派工不属于同一规范Goal/project/session');
  const inventory = outcome.inventory;
  must(supplied.every(row => inventory.rules.some(rule => rule.id === row.ruleId)),
    '实现映射不能发明、替换或删除独立来源规则');
  const rows = inventory.rules.map((rule, index) => {
    const mapping = supplied.find(row => row.ruleId === rule.id);
    const checks = (mapping?.checks || []).map(selection => {
      const candidates = contract.definitions.slices.filter(slice => slice.declaration.id === selection.sliceId);
      must(candidates.length === 1, '规则映射切片不属于唯一原派工');
      const slice = candidates[0];
      const check = slice.declaration.checks.find(check => check.id === selection.checkId);
      must(check, '规则映射检查不属于原切片声明');
      return { ...selection, kind: check.kind, declarationSha256: slice.sha256,
        checkSha256: requiredRuleHash(check), inputIds: check.inputIds,
        expectedEvidence: check.expectedEvidence };
    });
    const requiredKinds = ['behavior', 'render',
      ...(rule.audio.obligation === 'explicitly-not-required' ? [] : ['audio'])] as const;
    const missingKinds = requiredKinds.filter(kind => !checks.some(check => check.kind === kind));
    return { index, rule, reason: mapping?.reason || 'Main尚未把这条原始要求映射到实际切片检查。',
      checks, missingKinds, structuralStatus: missingKinds.length ? 'unmapped' as const : 'mapped' as const,
      semanticCoverage: 'unknown' as const };
  });
  const after = await host.inventory.read(owner, inventoryRef, signal);
  const afterContract = await host.loadContract(signal);
  const currentContract = readGameFunctionalSliceContract(host.store, owner,
    afterContract.pointer, afterContract.contractText, afterContract.binding);
  must(after.applicability === 'current' && requiredRuleHash(after) === requiredRuleHash(outcome) &&
    afterContract.owner === owner && requiredRuleHash(currentContract) === requiredRuleHash(contract),
  '规则映射期间原清单、规范、合同或原派工变化');
  signal.throwIfAborted();
  const result = {
    protocol: REQUIRED_RULE_MAPPING_KIND, ownerId: owner, projectId: contract.projectId,
    sessionId: contract.sessionId, goalId: contract.goalId, goalContractHash: contract.goalContractHash,
    inventory: { ref: inventoryRef, sourcePacketSha256: outcome.sourcePacketSha256,
      requestSha256: outcome.originals.requestSha256, responseSha256: outcome.originals.responseSha256!,
      parsedRef: outcome.originals.parsedRef, parsedSha256: outcome.originals.parsedSha256,
      resultSha256: outcome.originals.resultSha256 },
    originalContract: binding.pointer, contractSha256: contract.contractSha256,
    supplied, rows, originalUnitReview: inventory.unitReview, originalOpenQuestions: inventory.openQuestions,
    inventoryStatus: inventory.status, requiredRuleCompleteness: 'not-certified' as const,
    structuralCoverage: rows.length && rows.every(row => row.structuralStatus === 'mapped') ? 'mapped' as const : 'partial' as const,
    semanticCoverage: 'unknown' as const, wholeGameVerified: false as const,
    grantsAcceptance: false as const, grantsPermissions: false as const,
  };
  must(Buffer.byteLength(requiredRuleCanonical(result)) <= 2_000_000,
    '完整规则映射超过宿主读取边界；未丢弃原规则、检查或未知项');
  return result;
}
export type RequiredRuleMappingRecord = Awaited<ReturnType<typeof assemble>> & { id: string; sha256: string };

/** Structural implementation mapping, not independent semantic approval.
 * Every extracted rule is retained, even when Main supplies only a subset. */
export class RequiredRuleMappingService {
  constructor(private host: MappingHost) {
    host.store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS immutable_required_rule_mapping_update
      BEFORE UPDATE ON records WHEN OLD.kind='${REQUIRED_RULE_MAPPING_KIND}'
      BEGIN SELECT RAISE(ABORT,'immutable required rule mapping'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_required_rule_mapping_delete
      BEFORE DELETE ON records WHEN OLD.kind='${REQUIRED_RULE_MAPPING_KIND}'
      BEGIN SELECT RAISE(ABORT,'immutable required rule mapping'); END;`);
  }
  async freeze(owner: string, inventoryRef: string, raw: RequiredRuleMappingInput, signal: AbortSignal) {
    const body = await assemble(this.host, owner, inventoryRef, raw, signal);
    const sha256 = requiredRuleHash(body), id = requiredRuleHash([REQUIRED_RULE_MAPPING_KIND, owner, sha256]);
    this.host.store.db.prepare('INSERT OR IGNORE INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
      .run(REQUIRED_RULE_MAPPING_KIND, id, owner, JSON.stringify({ id, sha256, ...body }));
    return verifyRecord(this.host.store, owner, id);
  }
  async read(owner: string, ref: string, signal: AbortSignal) {
    sha.parse(ref);
    const original = verifyRecord(this.host.store, owner, ref);
    const current = await assemble(this.host, owner, original.inventory.ref, original.supplied, signal);
    must(requiredRuleHash(current) === original.sha256, '规则映射不属于当前原清单和冻结合同');
    return original;
  }
  async page(owner: string, ref: string, signal: AbortSignal, offset = 0, snapshot?: string) {
    must(Number.isSafeInteger(offset) && offset >= 0 && (offset === 0 || !!snapshot) &&
      (snapshot === undefined || sha.safeParse(snapshot).success), '规则映射续页须带原snapshot');
    const record = await this.read(owner, ref, signal), text = JSON.stringify(packRequiredRuleDisplay(record));
    const protocol = 'lightmao-required-rule-mapping-page-v2';
    const current = requiredRuleDisplaySnapshot(protocol, record.sha256, text);
    must(offset <= text.length && (snapshot === undefined || snapshot === current),
      '规则映射页原清单变化或游标越界');
    const end = Math.min(offset + 3000, text.length);
    const page = { protocol, ref, snapshot: current,
      offset, totalChars: text.length, text: text.slice(offset, end),
      nextOffset: end < text.length ? end : null, complete: end === text.length,
      applicability: 'current' as const,
      semanticCoverage: 'unknown', wholeGameVerified: false, grantsAcceptance: false, grantsPermissions: false };
    sealRequiredRulePage(page, { ownerId: owner, projectId: record.projectId, sessionId: record.sessionId,
      goalId: record.goalId, goalContractHash: record.goalContractHash }, text, {
      purpose: 'required-rule-mapping', requiredRuleRef: record.inventory.ref,
      originalContract: record.originalContract, mappings: record.supplied,
    });
    return page;
  }
}
