import test from 'node:test';
import assert from 'node:assert/strict';
import { modelImageToolPayload, playtestCaptureKinds, playtestPixelReadDescription } from '../apps/agent/model-image-tools.ts';
const textModel = { provider: 'lightmao:ark', input: ['text'] as ['text'] };
const imageModel = { provider: 'lightmao:ark', input: ['text', 'image'] as ['text', 'image'] };
function payload(kinds: readonly string[]) {
  return { tools: [{ type: 'function', function: {
    name: 'inspect_playtest_capture', description: playtestPixelReadDescription + 'Original trailing guidance.',
    parameters: { type: 'object', required: ['playtestId'], properties: {
      playtestId: { type: 'string' }, captureKind: { anyOf: kinds.map(kind => ({ type: 'string', const: kind })) },
      timelineView: { anyOf: [{ type: 'string', const: 'video' }, { type: 'string', const: 'audio' }] },
    } },
  } }], messages: [{ role: 'user', content: 'Original recording request.' }] };
}
for (const kinds of [
  ['image', 'pixels', 'audio', 'rendering', 'video'],
  playtestCaptureKinds,
]) test('text model projection removes only pixels from known ' + kinds.length + '-kind builtin', () => {
  const original = payload(kinds), before = JSON.stringify(original);
  const output = modelImageToolPayload(original, textModel);
  assert.deepEqual(output.tools[0].function.parameters.properties.captureKind.anyOf.map(b => b.const),
    kinds.filter(kind => kind !== 'pixels'));
  assert.equal(output.tools[0].function.parameters.properties.timelineView,
    original.tools[0].function.parameters.properties.timelineView);
  assert.equal(output.messages, original.messages);
  assert(output.tools[0].function.description.endsWith('Original trailing guidance.'));
  assert(!output.tools[0].function.description.includes('captureKind:pixels'));
  assert.equal(modelImageToolPayload(output, textModel), output);
  assert.equal(modelImageToolPayload(original, imageModel), original);
  assert.equal(JSON.stringify(original), before, 'Model switch cannot mutate the loaded tool pool');
});
test('custom names, kinds, descriptions and required selectors retain their complete schema', () => {
  for (const change of ['name', 'extra-kind', 'reordered-kinds', 'description', 'required-selector'] as const) {
    const original = payload(playtestCaptureKinds), f = original.tools[0].function;
    switch (change) {
      case 'name': f.name = 'plugin_capture'; break;
      case 'extra-kind': f.parameters.properties.captureKind.anyOf.push({ type: 'string', const: 'plugin_data' }); break;
      case 'reordered-kinds': f.parameters.properties.captureKind.anyOf.reverse(); break;
      case 'description': f.description = 'Custom plugin instructions.'; break;
      case 'required-selector': f.parameters.required.push('captureKind'); break;
    }
    assert.equal(modelImageToolPayload(original, textModel), original);
  }
  const original = payload(playtestCaptureKinds);
  assert.equal(modelImageToolPayload(original, { provider: 'external', input: ['text'] }), original);
});
