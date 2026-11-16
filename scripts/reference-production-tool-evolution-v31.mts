import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assertReferenceProductionToolEvolutionV30 } from './reference-production-tool-evolution-v30.mts';

// Frozen31 repairs historical Main merge planning. Its declarations are
// byte-for-byte identical to frozen30, as witnessed by both original current
// production requests. Keep this release identity separate from older profiles.
export const referenceProductionToolEvolutionV31Profile = 'historical-merge-plan-v31';
export const referenceProductionToolEvolutionV31Runtime =
  'dc702b478bc2bb23e24a760fe1bfa5d12071492ba576adf593f36ed965e3736d';
const pins = {
  main: '95556c80af5612258a547d1a480c9a2e6c5d7e0bf70b65b01f0046c4a27ef1f1',
  assets: '4622d8c272c81a17f37e9721bec40be02092354eee43e8ab708a386b7a6061ec',
} as const;

export async function assertReferenceProductionToolEvolutionV31(
  before: any[], after: any[], surface: 'main' | 'assets' = 'main',
) {
  assert.equal(createHash('sha256').update(JSON.stringify(after)).digest('hex'),
    pins[surface], 'Unknown frozen31 ordered tool declaration');
  // The unchanged v30 verifier authenticates the original v29 SQLite/HTTP
  // bridge and every inherited field. No declaration is rewritten or projected.
  const inheritedEvolution = await assertReferenceProductionToolEvolutionV30(before, after, surface);
  assert.equal(inheritedEvolution.afterToolsSha256, pins[surface]);
  return {
    ...inheritedEvolution,
    profile: referenceProductionToolEvolutionV31Profile,
    declarationsUnchangedSinceV30: true,
    changesSinceV30: [],
    inheritedEvolution,
  };
}
