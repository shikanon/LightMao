import type { Store } from '../../packages/shared/store.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';

/** Coverage of this receipt only. The complement is still pending for this
 * repair's assessment, not a claim about other receipts in the quality ledger. */
export interface GameAssessmentReferenceScope {
  assessedSources: Array<{ id: string; sha256: string }>;
  pendingAssessmentReferenceIds: string[];
  status: 'subset' | 'selected';
  grantsCompletion: false;
}

export function gameAssessmentReferenceScope(
  selectedIds: readonly string[],
  assessed: readonly { id: string; sha256: string }[],
): GameAssessmentReferenceScope | undefined {
  if (!Array.isArray(assessed) || !assessed.length || assessed.length > 12 ||
      assessed.some(r => !r || typeof r.id !== 'string' || typeof r.sha256 !== 'string') ||
      new Set(assessed.map(r => r.id)).size !== assessed.length ||
      assessed.some(r => !selectedIds.includes(r.id) || !/^[a-f0-9]{64}$/u.test(r.sha256)))
    return;
  const pending = [...new Set(selectedIds)].filter(id => !assessed.some(r => r.id === id)).sort();
  return {
    assessedSources: assessed.map(r => ({ id: r.id, sha256: r.sha256 })).sort((a, b) => a.id.localeCompare(b.id)),
    pendingAssessmentReferenceIds: pending,
    status: pending.length ? 'subset' : 'selected',
    grantsCompletion: false,
  };
}

/** Recheck original owner/project/version at each dispatch effect boundary.
 * Reading a bound receipt never grants replay, completion or new permissions. */
export function gameAssessmentReferencesCurrent(
  store: Pick<Store, 'get'>,
  owner: string,
  projectId: string,
  scope: GameAssessmentReferenceScope,
) {
  return scope.assessedSources.every(({ id, sha256 }) => {
    const reference = store.get<ReferenceMedia>('reference-media', id, owner);
    return reference?.id === id && reference.projectId === projectId &&
      reference.status === 'ready' && reference.sha256 === sha256;
  });
}
