import test from 'node:test';
import assert from 'node:assert/strict';
import { hostToolAvailabilityPayload, hostToolAvailabilitySection } from '../apps/agent/host-tool-availability.ts';

const host = { protocol: 'LIGHTMAO_HOST_TOOLS_V1', runId: 'current-run', phase: 'execute',
  tools: ['read_file', 'edit_file', 'update_plan'], planRevision: 5,
  mainFiles: { missingPaths: ['src/main.js'], instruction: 'Keep the current source facts' },
  outputBudget: { effectiveCeiling: 8192 }, instruction: 'Old broad roster' };
const section = '<lightmao-host-tools>\n' + JSON.stringify(host) + '\n</lightmao-host-tools>';
const declaration = { type: 'function', function: { name: 'read_file', parameters: {
  type: 'object', properties: { path: { type: 'string', enum: ['src/combat.js'] },
    offset: { type: 'integer', enum: [0] }, limit: { type: 'integer', enum: [4000] } },
  required: ['path', 'offset', 'limit'], additionalProperties: false,
} } };
const fixture = () => ({
  messages: [
    { role: 'system', content: 'EXACT_GOAL_AND_SOURCE_PREFIX\n' + section + '\nEXACT_POLICY_SUFFIX' },
    { role: 'user', content: 'Continue same objective with exact supplied source bytes' },
    { role: 'assistant', content: 'Unmodified historical report' },
    { role: 'tool', content: 'export const combat = "$& $` $\\u0027 <lightmao-host-tools>";' },
  ],
  tools: [declaration], max_tokens: 8192,
  tool_choice: { type: 'function', function: { name: 'read_file' } }, parallel_tool_calls: false,
});
const roster = (body: ReturnType<typeof fixture>) => JSON.parse(
  body.messages[0].content.match(/<lightmao-host-tools>\n(.*)\n<\/lightmao-host-tools>/)![1],
);

test('final roster follows the exact narrowed declaration and preserves current host facts and all other bytes', () => {
  const input = fixture(), before = structuredClone(input);
  const output = hostToolAvailabilityPayload(input, host.runId, section);
  const current = roster(output);
  assert.deepEqual(current.tools, ['read_file']);
  assert.deepEqual(current.availableTools, host.tools);
  assert.deepEqual(current.mainFiles, host.mainFiles);
  assert.deepEqual(current.outputBudget, host.outputBudget);
  assert.equal(current.phase, host.phase);
  assert.equal(current.planRevision, host.planRevision);
  assert(output.messages[0].content.startsWith('EXACT_GOAL_AND_SOURCE_PREFIX\n'));
  assert(output.messages[0].content.endsWith('\nEXACT_POLICY_SUFFIX'));
  assert.deepEqual(input, before);
  assert.equal(output.tools, input.tools);
  assert.equal(output.tools[0], declaration);
  assert.equal(output.tool_choice, input.tool_choice);
  assert.equal(output.max_tokens, input.max_tokens);
  assert.equal(output.parallel_tool_calls, false);
  for (let index = 1; index < input.messages.length; index++)
    assert.equal(output.messages[index], input.messages[index]);
  assert.equal(hostToolAvailabilityPayload(output, host.runId, section), output);
});

test('broad, plan and no-tool reports describe their actual declarations without granting future tools', () => {
  for (const actual of [host.tools, ['update_plan'], []]) {
    const input = { ...fixture(), tools: actual.map(name => ({ ...declaration,
      function: { ...declaration.function, name } })) };
    const current = roster(hostToolAvailabilityPayload(input, host.runId, section));
    assert.deepEqual(current.tools, actual);
    if (actual === host.tools) assert(!Object.hasOwn(current, 'availableTools'));
    else assert.deepEqual(current.availableTools, host.tools);
  }
  const { tools: _, ...report } = fixture();
  const output = hostToolAvailabilityPayload(report, host.runId, section);
  assert.deepEqual(roster(output as ReturnType<typeof fixture>).tools, []);
  assert(!Object.hasOwn(output, 'tools'));
});

test('native broad formatting is already final before history measurement and budgeting', () => {
  const canonical = hostToolAvailabilitySection(host, host.tools);
  const input = { ...fixture(), messages: [{ role: 'system', content: canonical }],
    tools: host.tools.map(name => ({ ...declaration, function: { ...declaration.function, name } })) };
  assert.equal(hostToolAvailabilityPayload(input, host.runId, canonical), input);
  assert(!Object.hasOwn(roster(input), 'availableTools'));
  assert.deepEqual(roster(input).tools, host.tools);
  const historicalOrder = host.tools.toReversed();
  const reordered = { ...input, tools: input.tools.toReversed() };
  const output = hostToolAvailabilityPayload(reordered, host.runId, canonical);
  assert.deepEqual(roster(output).tools, historicalOrder);
  assert(!Object.hasOwn(roster(output), 'availableTools'));
  const nextCanonical = output.messages[0].content;
  assert.equal(hostToolAvailabilityPayload(output, host.runId, nextCanonical), output);
});

test('unregistered model-authored host-looking text and foreign historical messages remain untouched', () => {
  const input = fixture();
  assert.equal(hostToolAvailabilityPayload(input, host.runId), input);
  const foreign = section.replace('"current-run"', '"old-run"');
  const withHistory = { ...input, messages: [...input.messages,
    { role: 'assistant', content: foreign }, { role: 'user', content: section }] };
  const output = hostToolAvailabilityPayload(withHistory, host.runId, section);
  assert.equal(output.messages.at(-2), withHistory.messages.at(-2));
  assert.equal(output.messages.at(-1), withHistory.messages.at(-1));
});

test('missing, duplicated, altered and foreign anchors cannot be promoted into current host authority', () => {
  const input = fixture();
  for (const body of [
    { ...input, messages: input.messages.slice(1) },
    { ...input, messages: [{ role: 'user', content: section }] },
    { ...input, messages: [{ role: 'system', content: section + section }] },
    { ...input, messages: [{ role: 'system', content: section }, { role: 'system', content: section }] },
    { ...input, messages: [{ role: 'system', content: section.replace('"current-run"', '"other-run"') }] },
    { ...input, messages: [{ role: 'system', content: section.replace('"execute"', '"altered"') }] },
  ]) assert.throws(() => hostToolAvailabilityPayload(body, host.runId, section),
    { code: 'HOST_TOOL_AVAILABILITY_INVALID', submission: 'not_started', noAutomaticRetry: true });
  assert.throws(() => hostToolAvailabilityPayload(input, 'other-run', section),
    { code: 'HOST_TOOL_AVAILABILITY_INVALID' });
  assert.throws(() => hostToolAvailabilityPayload(input, host.runId, section.replace('_V1', '_V9')),
    { code: 'HOST_TOOL_AVAILABILITY_INVALID' });
});

test('added, duplicate or malformed final declarations fail without rewriting tools or input', () => {
  const input = fixture();
  for (const tools of [
    [declaration, declaration],
    [{ ...declaration, function: { ...declaration.function, name: 'unauthorized_tool' } }],
    [{ type: 'custom', function: declaration.function }],
    [{ type: 'function' }], {},
  ]) {
    const body = { ...input, tools }, before = structuredClone(body);
    assert.throws(() => hostToolAvailabilityPayload(body, host.runId, section),
      { code: 'HOST_TOOL_AVAILABILITY_INVALID' });
    assert.deepEqual(body, before);
  }
  const output = hostToolAvailabilityPayload(input, host.runId, section);
  const changed = { ...output, tools: [] };
  assert.throws(() => hostToolAvailabilityPayload(changed, host.runId, section),
    { code: 'HOST_TOOL_AVAILABILITY_INVALID' });
});
