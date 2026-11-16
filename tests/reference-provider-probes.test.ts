import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readReferenceProviderProbeCharges } from '../scripts/reference-provider-probes.ts';
import { referenceGameCaps } from '../scripts/reference-game-benchmark.ts';

test('closed capability ledgers charge unknown requests once and cannot silently extend or lose the original allowance', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'lm-provider-probe-charges-'));
  await mkdir(join(folder, 'provider-probes'));
  const caps = { ...referenceGameCaps, chat: 600, vision: 120 };
  const initialCounts = Object.fromEntries(Object.keys(caps).map((kind) => [kind, 0]));
  initialCounts.chat = 600; initialCounts.vision = 28;
  const parent = { id: randomUUID(), caps, counts: initialCounts };
  const id = randomUUID(), path = join(folder, 'provider-probes', id + '.json');
  const ledger = { id, protocol: 'reference-provider-probe-ledger-v1',
    parentCaseId: parent.id, parentReceiptSha256: 'a'.repeat(64),
    parentEndedAt: '2026-11-11T13:42:27.026Z', startedAt: '2026-11-11T13:45:00.000Z',
    endedAt: '2026-11-11T13:45:10.000Z', caps, initialCounts, counts: { ...initialCounts, vision: 29 },
    requests: [{ kind: 'vision', requestSha256: 'b'.repeat(64), at: '2026-11-11T13:45:02.000Z' }],
    status: 'unknown' };
  const save = (value: unknown) => writeFile(path, JSON.stringify(value));
  try {
    await save(ledger);
    const charged = await readReferenceProviderProbeCharges(folder, parent);
    assert.equal(charged.counts.vision, 29); assert.equal(charged.counts.chat, 600);
    const repeated = await readReferenceProviderProbeCharges(folder, { ...parent, ...charged });
    assert.deepEqual(repeated, charged);
    await save({ ...ledger, status: 'failed' });
    await assert.rejects(readReferenceProviderProbeCharges(folder, { ...parent, ...charged }), /changed/);
    await save({ ...ledger, endedAt: undefined });
    await assert.rejects(readReferenceProviderProbeCharges(folder, parent));
    await save({ ...ledger, counts: initialCounts });
    await assert.rejects(readReferenceProviderProbeCharges(folder, parent), /count or cap/);
    await save({ ...ledger, caps: { ...caps, vision: 121 } });
    await assert.rejects(readReferenceProviderProbeCharges(folder, parent), /count or cap/);
    await save({ ...ledger, parentCaseId: randomUUID() });
    await assert.rejects(readReferenceProviderProbeCharges(folder, parent), /identity/);
    await save(ledger);
    const bytes = await readFile(path);
    await rm(path);
    await assert.rejects(readReferenceProviderProbeCharges(folder, { ...parent, ...charged }), /missing/);
    await writeFile(path, bytes);
    await assert.rejects(readReferenceProviderProbeCharges(folder, { ...parent, counts: { ...initialCounts, vision: 120 } }),
      /allowance exhausted/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
