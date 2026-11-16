import { assertReferenceProductionToolEvolutionV33 } from './reference-production-tool-evolution-v33.mts';

// The ordinary production surfaces are unchanged; the dynamically selected
// run_godot surface is authenticated separately from native Main/child HTTP.
// This explicit route never permits another release to reuse these proofs.
export const referenceProductionToolEvolutionV34Profile = 'godot-produced-signal-v34';
export const referenceProductionToolEvolutionV34Runtime =
  '8755a32ec7cf854ff5fc711235a36d315301060790b02493daf6aa781c2d562f';

export async function assertReferenceProductionToolEvolutionV34(
  before: any[], after: any[], surface: 'main' | 'assets' = 'main',
) {
  const inheritedEvolution = await assertReferenceProductionToolEvolutionV33(before, after, surface);
  return { ...inheritedEvolution, profile: referenceProductionToolEvolutionV34Profile,
    declarationsUnchangedSinceV33: true, changesSinceV33: [], inheritedEvolution };
}
