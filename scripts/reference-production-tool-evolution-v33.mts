import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assertReferenceProductionToolEvolutionV32 } from './reference-production-tool-evolution-v32.mts';

// Both current production modes independently witnessed these complete ordered
// declarations over HTTP. Only this release accepts the one readonly child
// inspector addition. Older profiles and default equality remain unchanged.
export const referenceProductionToolEvolutionV33Profile = 'godot-signal-semantics-v33';
export const referenceProductionToolEvolutionV33Runtime =
  'b7426b85b4cf84babed58b2d2d5a6a0dedef40fd362e8ea61acf37a006b3f3ed';
const pins = {
  main: '95556c80af5612258a547d1a480c9a2e6c5d7e0bf70b65b01f0046c4a27ef1f1',
  assets: '93936bc561cff11e409111d64e40c518fb0ee2e919a39aa4f1238e9d9aa61c2c',
} as const;
const inspector = {
  type: 'function',
  function: {
    name: 'inspect_godot_integration',
    description: 'Readonly bounded Godot entry/resource graph (default project.godot): main scene, autoload, ext_resource, literal load/preload and unique global class identifiers. Reports source SHA, static entry reachability and resource literal presence. Dynamic/UID/unread scope stays unknown. Static references never prove construction, add_child, drawing, audio playback or game acceptance. Recheck after source edits.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', minLength: 1, maxLength: 400 } },
      additionalProperties: false,
    },
  },
};

export async function assertReferenceProductionToolEvolutionV33(
  before: any[], after: any[], surface: 'main' | 'assets' = 'main',
) {
  assert.equal(createHash('sha256').update(JSON.stringify(after)).digest('hex'),
    pins[surface], 'Unknown frozen33 complete ordered production declaration');
  const inherited = after.slice();
  const changesSinceV32: { name: string; operation: 'added'; index: number; declaration: unknown }[] = [];
  if (surface === 'assets') {
    assert.equal(after.length, 29);
    assert.deepEqual(after[5], inspector);
    assert.equal(after.filter(t => t.function.name === inspector.function.name).length, 1);
    inherited.splice(5, 1);
    changesSinceV32.push({ name: inspector.function.name, operation: 'added', index: 5, declaration: inspector });
  } else assert.equal(after.length, 54);
  // The inherited validator authenticates every original field of the other
  // 28/54 declarations; the full current list was pinned before extraction.
  const inheritedEvolution = await assertReferenceProductionToolEvolutionV32(before, inherited, surface);
  return {
    ...inheritedEvolution,
    profile: referenceProductionToolEvolutionV33Profile,
    afterToolsSha256: pins[surface],
    toolCount: after.length,
    toolNamesAndOrderUnchanged: surface === 'main',
    declarationsUnchangedSinceV32: surface === 'main',
    changesSinceV32,
    inheritedEvolution,
  };
}
