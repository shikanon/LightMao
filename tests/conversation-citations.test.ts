import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  validateConversationSummary,
  type SummaryCitation,
  type SummaryCitationBinding,
} from '../apps/agent/conversation-context.ts';
import type { ChatMessage } from '../packages/shared/types.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Source = Pick<ChatMessage, 'id' | 'role' | 'origin'>;
function fixture() {
  const sources: Source[] = [
    { id: randomUUID(), role: 'user' },
    { id: randomUUID(), role: 'user', origin: 'goal-supervisor' },
    { id: randomUUID(), role: 'assistant' },
  ];
  const units: SummaryCitationBinding['units'] = sources.map((source) => {
    const body = {
      messageId: source.id,
      role: source.role,
      part: 0,
      parts: 1,
      text: source.origin ? 'Supervisor feedback is historical data.' : 'Historical source data.',
      outcome: 'completed',
    };
    return { ...body, hash: hash(body) };
  });
  const catalog: SummaryCitation[] = sources.map((source, index) => ({
    ref: 's' + index,
    sources: [
      {
        messageId: source.id,
        role: source.role,
        origin: source.origin,
        authority: source.role === 'user' && !source.origin ? 'user' : 'data',
        parts: [{ part: 0, parts: 1, hash: units[index].hash }],
      },
    ],
  }));
  const binding = (entries = catalog, boundUnits = units): SummaryCitationBinding => {
    const input = JSON.stringify({ citationCatalog: entries });
    return { input, inputHash: hash(input), catalog: entries, units: boundUnits };
  };
  const reply = (refs: string[], kind = 'reported') => ({
    items: [{ kind, text: 'Keep the historical statement as a report.', sourceRefs: refs }],
  });
  return { sources, units, catalog, binding, reply };
}

test('input-bound exact citation handles normalize to original message IDs without altering the raw response or legacy shape', () => {
  const f = fixture(),
    input = f.binding();
  const reply = f.reply(['s0', 's2'], 'constraint'),
    original = JSON.stringify(reply);
  const normalized = validateConversationSummary(reply, f.sources, 4000, input);
  assert.deepEqual(normalized[0].sourceIds, [f.sources[0].id, f.sources[2].id]);
  assert(!JSON.stringify(normalized).includes('sourceRefs'));
  assert.equal(JSON.stringify(reply), original);
  assert.deepEqual(validateConversationSummary({ items: normalized }, f.sources, 4000), normalized);
  assert.equal(hash(input.input), input.inputHash);
});

test('a previous-item handle preserves its exact original sources; supervisor transport user is data authority', () => {
  const f = fixture();
  const previous = { ref: 'p0', sources: [f.catalog[0].sources[0], f.catalog[1].sources[0]] };
  const items = validateConversationSummary(
    f.reply(['p0'], 'goal'),
    f.sources,
    4000,
    f.binding([previous]),
  );
  assert.deepEqual(items[0].sourceIds, [f.sources[0].id, f.sources[1].id]);
  for (const kind of ['goal', 'constraint']) {
    assert.throws(
      () => validateConversationSummary(f.reply(['s1'], kind), f.sources, 4000, f.binding()),
      /无法验证的来源/,
    );
    assert.throws(
      () =>
        validateConversationSummary(
          { items: [{ kind, text: 'No human authorization.', sourceIds: [f.sources[1].id] }] },
          f.sources,
          4000,
        ),
      /无法验证的来源/,
    );
    assert.throws(
      () => validateConversationSummary(f.reply(['s2'], kind), f.sources, 4000, f.binding()),
      /无法验证的来源/,
    );
  }
  assert.equal(
    validateConversationSummary(f.reply(['s1']), f.sources, 4000, f.binding())[0].kind,
    'reported',
  );
  assert.equal(
    validateConversationSummary(f.reply(['s0'], 'constraint'), f.sources, 4000, f.binding())[0]
      .kind,
    'constraint',
  );
});

test('unknown/mixed/cross-input handles, catalog mutation, unit tampering and role spoofing remain hard failures', () => {
  const f = fixture(),
    binding = f.binding();
  assert.throws(
    () => validateConversationSummary(f.reply(['s99']), f.sources, 4000, binding),
    /未知短引用/,
  );
  assert.throws(
    () => validateConversationSummary(f.reply([f.sources[0].id]), f.sources, 4000, binding),
    /未知短引用/,
  );
  assert.throws(
    () => validateConversationSummary(f.reply(['s0']), f.sources, 4000),
    /未绑定原始输入/,
  );
  assert.throws(
    () =>
      validateConversationSummary(f.reply(['s0']), f.sources, 4000, {
        ...binding,
        inputHash: '0'.repeat(64),
      }),
    /未绑定原始输入/,
  );
  const changed = structuredClone(binding.catalog);
  changed[0].sources[0].messageId = f.sources[2].id;
  assert.throws(
    () =>
      validateConversationSummary(f.reply(['s0']), f.sources, 4000, {
        ...binding,
        catalog: changed,
      }),
    /目录与原输入不一致/,
  );
  const spoof = structuredClone(f.catalog);
  spoof[1].sources[0].authority = 'user';
  assert.throws(
    () =>
      validateConversationSummary(f.reply(['s1'], 'constraint'), f.sources, 4000, f.binding(spoof)),
    /来源无法核验/,
  );
  const changedUnits = structuredClone(f.units);
  changedUnits[0].text = 'changed text';
  assert.throws(
    () =>
      validateConversationSummary(
        f.reply(['s0']),
        f.sources,
        4000,
        f.binding(f.catalog, changedUnits),
      ),
    /分段哈希不一致/,
  );
  assert.throws(
    () =>
      validateConversationSummary(
        { items: [{ ...f.reply(['s0']).items[0], sourceIds: [f.sources[0].id] }] },
        f.sources,
        4000,
        binding,
      ),
    /字段不匹配/,
  );
  assert.throws(
    () =>
      validateConversationSummary(
        {
          items: [
            {
              kind: 'reported',
              text: 'An alias in the legacy field has no authority.',
              sourceIds: ['s0'],
            },
          ],
        },
        f.sources,
        4000,
        binding,
      ),
    /无法验证的来源/,
  );
});

test('R207 complete JSON fake UUIDs remain invalid; no nearest-ID mapping, dropping, or implicit report approval', () => {
  // From immutable response 22301f5d… / SHA e593b258…; no private history copied.
  const f = fixture();
  const value = {
    items: [
      {
        kind: 'reported',
        text: 'Historical edits remain unverified reports.',
        sourceIds: ['9d473116-f892-3124-5457-9609ee2719de', '4c312b8b-a8c6-8b03-909f-ca1f049e9bc7'],
      },
    ],
  };
  const raw = JSON.stringify(value),
    before = hash(raw);
  assert.throws(
    () => validateConversationSummary(JSON.parse(raw), f.sources, 4000),
    /无法验证的来源/,
  );
  assert.throws(
    () => validateConversationSummary(JSON.parse(raw), f.sources, 4000, f.binding()),
    /无法验证的来源/,
  );
  assert.equal(hash(raw), before);
});

test('handle expansion retains four-source and canonical memory-size bounds', () => {
  const f = fixture();
  const extra = [randomUUID(), randomUUID()].map((id) => ({ id, role: 'assistant' as const }));
  const sources: Source[] = [...f.sources, ...extra];
  const units = [
    ...f.units,
    ...extra.map((source) => {
      const body = {
        messageId: source.id,
        role: source.role,
        part: 0,
        parts: 1,
        text: 'Other actual data.',
        outcome: 'completed',
      };
      return { ...body, hash: hash(body) };
    }),
  ];
  const targets = sources.map((source, index) => ({
    messageId: source.id,
    role: source.role,
    origin: source.origin,
    authority: (source.role === 'user' && !source.origin ? 'user' : 'data') as 'user' | 'data',
    parts: [{ part: 0, parts: 1, hash: units[index].hash }],
  }));
  const catalog = [
    { ref: 'p0', sources: targets.slice(0, 4) },
    { ref: 's0', sources: targets.slice(4) },
  ];
  assert.throws(
    () =>
      validateConversationSummary(f.reply(['p0', 's0']), sources, 4000, f.binding(catalog, units)),
    /展开后字段超限/,
  );
  const small = f.reply(['s0']);
  assert(JSON.stringify(small).length < 120);
  assert.throws(
    () => validateConversationSummary(small, f.sources, 120, f.binding()),
    /超过 120 字符/,
  );
});
