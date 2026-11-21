import type { Store } from '../../packages/shared/store.ts';
import type { RequiredRuleInventoryService } from './game-required-rule-inventory.ts';
import {
  RequiredRuleMappingService, REQUIRED_RULE_MAPPING_KIND,
  type RequiredRuleMappingInput, type RequiredRuleMappingRecord,
} from './game-required-rule-mapping.ts';
import {
  RequiredRuleReviewService, requiredRuleReviewKinds, type RequiredRuleReviewSelection,
  type RequiredRuleReviewHost,
} from './game-required-rule-review.ts';
import type { GameFunctionalSliceContractPointer } from './game-functional-slice-contract.ts';

export type RequiredRuleOperation = {
  name: 'analyze_reference' | 'list_references'; args: Record<string, unknown>;
};
export interface RequiredRuleImplementationAccess {
  map: (ref: string, contract: GameFunctionalSliceContractPointer, rows: RequiredRuleMappingInput,
    signal?: AbortSignal) => Promise<unknown>;
  mappingPage: (ref: string, offset: number, snapshot: string | undefined, signal?: AbortSignal) => Promise<unknown>;
  review: (selection: RequiredRuleReviewSelection, signal?: AbortSignal) => Promise<unknown>;
  reviewPage: (ref: string, offset: number, snapshot: string | undefined, signal?: AbortSignal) => Promise<unknown>;
}
type ContractHost = ConstructorParameters<typeof RequiredRuleMappingService>[0];
/** Ordinary-tool adapter. Only the server supplies physical execution context,
 * canonical sources and the existing gateway. Caller packets are never inputs.
 * Every action, including historical page reads, keeps the ordinary guard. */
export function createRequiredRuleImplementationAccess(host: {
  store: Store; owner: string; signal: AbortSignal;
  assertAuthority: (operation: RequiredRuleOperation, signal: AbortSignal) => Promise<void>;
  inventory: (operation: RequiredRuleOperation) => Pick<RequiredRuleInventoryService, 'read'>;
  loadContract: (pointer: GameFunctionalSliceContractPointer, signal: AbortSignal) =>
    ReturnType<ContractHost['loadContract']>;
  loadSources: (selection: RequiredRuleReviewSelection, signal: AbortSignal,
    operation: RequiredRuleOperation) => ReturnType<RequiredRuleReviewHost['loadSources']>;
  /** Check the original record's actual project/session/Goal and every saved
   * playtest run before exposing historical results. Current applicability
   * alone is insufficient: the review reader deliberately preserves history. */
  assertReviewScope: (selection: RequiredRuleReviewSelection, signal: AbortSignal) => Promise<void>;
  invoke: (request: Parameters<RequiredRuleReviewHost['invoke']>[0], signal: AbortSignal,
    operation: RequiredRuleOperation) => ReturnType<RequiredRuleReviewHost['invoke']>;
}): RequiredRuleImplementationAccess {
  const requestSignal = (signal?: AbortSignal) => AbortSignal.any([
    host.signal, ...(signal ? [signal] : []),
  ]);
  const authority = async (operation: RequiredRuleOperation, signal: AbortSignal) => {
    signal.throwIfAborted(); await host.assertAuthority(operation, signal); signal.throwIfAborted();
  };
  const mapping = (operation: RequiredRuleOperation, pointer: GameFunctionalSliceContractPointer) =>
    new RequiredRuleMappingService({
      store: host.store, inventory: host.inventory(operation),
      loadContract: async signal => {
        await authority(operation, signal);
        return host.loadContract(pointer, signal);
      },
    });
  const review = (operation: RequiredRuleOperation) => new RequiredRuleReviewService({
    store: host.store, assertAuthority: signal => authority(operation, signal),
    loadSources: (selection, signal) => host.loadSources(selection, signal, operation),
    invoke: (request, signal) => host.invoke(request, signal, operation),
  });
  return {
    map: async (ref, contract, rows, signal) => {
      const operation: RequiredRuleOperation = { name: 'analyze_reference',
        args: { purpose: 'required-rule-mapping', requiredRuleRef: ref, originalContract: contract, mappings: rows } };
      const s = requestSignal(signal); await authority(operation, s);
      const service = mapping(operation, contract);
      const record = await service.freeze(host.owner, ref, rows, s);
      const page = await service.page(host.owner, record.id, s);
      await authority(operation, s); return page;
    },
    mappingPage: async (ref, offset, snapshot, signal) => {
      const operation: RequiredRuleOperation = { name: 'list_references',
        args: { view: 'required_rule_mapping', mappingRef: ref, offset, ...(snapshot ? { snapshot } : {}) } };
      const s = requestSignal(signal); await authority(operation, s);
      const record = host.store.get<RequiredRuleMappingRecord>(REQUIRED_RULE_MAPPING_KIND, ref, host.owner);
      if (!record) throw Error('原规则映射不存在或不属于当前owner');
      const page = await mapping(operation, record.originalContract).page(host.owner, ref, s, offset, snapshot);
      await authority(operation, s); return page;
    },
    review: async (selection, signal) => {
      const operation: RequiredRuleOperation = { name: 'analyze_reference',
        args: { purpose: 'required-rule-review', ...selection } };
      const s = requestSignal(signal); await authority(operation, s);
      await host.assertReviewScope(selection, s);
      const service = review(operation), result = await service.review(selection, s);
      const page = await service.page(host.owner, result.ref, s);
      await host.assertReviewScope(selection, s);
      await authority(operation, s); return page;
    },
    reviewPage: async (ref, offset, snapshot, signal) => {
      const operation: RequiredRuleOperation = { name: 'list_references',
        args: { view: 'required_rule_review', reviewRef: ref, offset, ...(snapshot ? { snapshot } : {}) } };
      const s = requestSignal(signal); await authority(operation, s);
      const record = host.store.get<{ ownerId: string; selection: RequiredRuleReviewSelection }>(
        requiredRuleReviewKinds[0], ref, host.owner);
      if (!record || record.ownerId !== host.owner) throw Error('原规则审阅不存在或不属于当前owner');
      await host.assertReviewScope(record.selection, s);
      const page = await review(operation).page(host.owner, ref, s, offset, snapshot);
      await host.assertReviewScope(record.selection, s);
      await authority(operation, s); return page;
    },
  };
}
