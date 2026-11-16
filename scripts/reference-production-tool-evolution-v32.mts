import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assertReferenceProductionToolEvolutionV31 } from './reference-production-tool-evolution-v31.mts';

// These original production surfaces remain byte-for-byte unchanged. The
// dynamically requested Godot compiler surface is separately authenticated by
// native Main and child/Main fixtures; this profile does not normalize it.
export const referenceProductionToolEvolutionV32Profile = 'godot-compiler-handoff-v32';
export const referenceProductionToolEvolutionV32Runtime =
  'ad56eb88851ae7ca6e7922be8a8c57ff8c919d78e4d7af070e62fbdcbc9ad00a';
const pins = {
  main: '95556c80af5612258a547d1a480c9a2e6c5d7e0bf70b65b01f0046c4a27ef1f1',
  assets: '4622d8c272c81a17f37e9721bec40be02092354eee43e8ab708a386b7a6061ec',
} as const;

export async function assertReferenceProductionToolEvolutionV32(
  before: any[], after: any[], surface: 'main' | 'assets' = 'main',
) {
  assert.equal(createHash('sha256').update(JSON.stringify(after)).digest('hex'),
    pins[surface], 'Unknown frozen32 ordered production tool declaration');
  const inheritedEvolution = await assertReferenceProductionToolEvolutionV31(before, after, surface);
  assert.equal(inheritedEvolution.afterToolsSha256, pins[surface]);
  return { ...inheritedEvolution, profile: referenceProductionToolEvolutionV32Profile,
    declarationsUnchangedSinceV31: true, changesSinceV31: [], inheritedEvolution };
}
