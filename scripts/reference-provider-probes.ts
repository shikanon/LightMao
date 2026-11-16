import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { referenceGameCaps } from './reference-game-benchmark.ts';
import type { ReferenceRelayState } from './reference-game-relay.ts';

type ProbeCharge = { id: string; sha256: string };
type Parent = Pick<ReferenceRelayState, 'caps' | 'counts'> & {
  id: string; chargedProviderProbes?: ProbeCharge[];
};
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const counts = z.object(Object.fromEntries(Object.keys(referenceGameCaps).map((kind) =>
  [kind, z.number().int().nonnegative()]))).strict();
const ledgerSchema = z.object({
  protocol: z.literal('reference-provider-probe-ledger-v1'),
  id: z.uuid(), parentCaseId: z.string().min(1), parentReceiptSha256: sha,
  parentEndedAt: z.iso.datetime(), startedAt: z.iso.datetime(), endedAt: z.iso.datetime(),
  caps: counts, initialCounts: counts, counts,
  requests: z.array(z.object({
    kind: z.enum(Object.keys(referenceGameCaps) as [string, ...string[]]),
    requestSha256: sha, at: z.iso.datetime(),
  }).passthrough()),
}).passthrough();

/** Out-of-band capability checks spend the original case's remaining allowance.
 * A closed immutable ledger is charged once on continuation. An active/missing/
 * changed ledger blocks dispatch; uncertain upstream outcomes remain charged. */
export async function readReferenceProviderProbeCharges(caseDir: string, parent: Parent) {
  const folder = join(caseDir, 'provider-probes');
  const names = await readdir(folder).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const charged = new Map((parent.chargedProviderProbes || []).map((charge) => [charge.id, charge.sha256]));
  if (charged.size !== (parent.chargedProviderProbes || []).length)
    throw Error('Duplicate provider probe charge');
  const result = { counts: { ...parent.counts }, chargedProviderProbes: [] as ProbeCharge[] };
  const initialFloors: Record<string, number>[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) throw Error('Unclosed provider probe ledger');
    const path = join(folder, name), stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024)
      throw Error('Invalid provider probe ledger file');
    const bytes = await readFile(path);
    const ledger = ledgerSchema.parse(JSON.parse(bytes.toString()));
    if (name !== ledger.id + '.json' || ledger.parentCaseId !== parent.id ||
      ledger.endedAt < ledger.startedAt)
      throw Error('Provider probe ledger identity mismatch');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const previous = charged.get(ledger.id);
    if (previous && previous !== digest) throw Error('Charged provider probe ledger changed');
    const spent: Record<string, number> = {};
    for (const request of ledger.requests) spent[request.kind] = (spent[request.kind] || 0) + 1;
    for (const kind of Object.keys(referenceGameCaps)) {
      if (ledger.counts[kind] !== ledger.initialCounts[kind] + (spent[kind] || 0) ||
        ledger.counts[kind] > ledger.caps[kind] || ledger.caps[kind] > parent.caps[kind])
        throw Error('Provider probe cumulative count or cap mismatch');
      if (!previous) result.counts[kind] += spent[kind] || 0;
    }
    initialFloors.push(ledger.initialCounts);
    result.chargedProviderProbes.push({ id: ledger.id, sha256: digest });
    charged.delete(ledger.id);
  }
  if (charged.size) throw Error('Previously charged provider probe ledger missing');
  for (const kind of Object.keys(referenceGameCaps)) {
    if (result.counts[kind] > parent.caps[kind] ||
      initialFloors.some((floor) => floor[kind] > result.counts[kind]))
      throw Error('Provider probe allowance exhausted or inherited charges missing');
  }
  return result;
}
