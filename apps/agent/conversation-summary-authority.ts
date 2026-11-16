import { normalizeConversationSummaryLineage } from './conversation-summary-lineage.ts';

export const SUMMARY_AUTHORITY_OPERATION = 'host-summary-data-authority-v1';
export const SUMMARY_AUTHORITY_KIND = 'conversation-summary-authority-recovery';
export type SummaryAuthorityChange = {
  index: number;
  from: 'goal' | 'constraint';
  to: 'reported';
};

/** An explicit derived operation, never a permissive version of the validator.
 * The caller must authenticate the native complete response and its exact input.
 * No text, reference, ordering, pending identity or true-user claim is changed.
 * The original failed response remains immutable and independently readable. */
export function classifySummaryDataClaims(
  options: Parameters<typeof normalizeConversationSummaryLineage>[0],
) {
  let indexes: number[];
  try {
    normalizeConversationSummaryLineage(options);
    return;
  } catch (error) {
    const failure = error as { code?: string; reason?: string; itemIndexes?: number[] };
    if (
      failure.code !== 'CONTEXT_SUMMARY_INVALID' ||
      failure.reason !== 'data_authority_claim' ||
      !failure.itemIndexes?.length
    ) throw error;
    indexes = failure.itemIndexes;
  }
  const value = typeof options.value === 'string'
    ? JSON.parse(options.value) : structuredClone(options.value);
  const changes: SummaryAuthorityChange[] = indexes.map((index) => {
    const item = value.items[index];
    const from = item.kind;
    item.kind = 'reported';
    return { index, from, to: 'reported' };
  });
  // This second full validation also enforces the unexpanded visible budget.
  const normalized = normalizeConversationSummaryLineage({ ...options, value });
  return { operationVersion: SUMMARY_AUTHORITY_OPERATION, changes, normalized };
}
