import { contentMedia } from './content-creation.ts';
import type { Usage } from './types.ts';

export type PriceUnit = 'tokens' | 'image' | 'video' | 'minute';
export interface Rate {
  // Inclusive prompt token / output pixel boundary. The final row is open-ended.
  upTo?: number;
  input: number;
  cached: number;
  output: number;
  audio?: number;
  cachedAudio?: number;
  layer?: number;
}
export interface ModelPrice {
  model: string;
  unit: PriceUnit;
  rates: Rate[];
  offPeak?: Rate[];
  multiplier?: number;
}
export interface PriceBook {
  foodPerYuan: number;
  multiplier: number;
  quiet?: { start: string; end: string };
  models: ModelPrice[];
}
export interface PriceVersion extends PriceBook {
  id: string;
  revision: number;
  at: string;
  actor: string;
  note: string;
}
export interface Charge {
  revision: number;
  foodPerYuan: number;
  multiplier: number;
  offPeak: boolean;
  costYuan?: number;
  billedYuan?: number;
  food?: number;
  deducted: number;
  issue?: 'unknown-model' | 'missing-usage' | 'unit-mismatch';
}
export type PriceSummary = {
  model: string;
  requests: number;
  missing: number;
  costYuan: number;
  food: number;
};

// Four decimals each for the CNY price and multiplier. The factor of three
// also makes a millisecond at a per-minute rate exactly representable.
export const scale = 300_000_000_000_000n;
export const amount = (n: bigint) => Number(n / scale) + Number(n % scale) / Number(scale);
const fixed = (n: number) => BigInt(Math.round(n * 10_000));
const count = (n?: number): n is number => Number.isSafeInteger(n) && n! >= 0;
const tier = (rates: Rate[], n: number) => rates.find((r) => r.upTo === undefined || n <= r.upTo)!;
function quietTime(at: string, schedule: PriceBook['quiet']) {
  if (!schedule || !Number.isFinite(Date.parse(at))) return false;
  const hm = new Date(Date.parse(at) + 8 * 3600000).toISOString().slice(11, 16);
  return schedule.start < schedule.end
    ? hm >= schedule.start && hm < schedule.end
    : hm >= schedule.start || hm < schedule.end;
}
export type Meter = Pick<
  Usage,
  | 'model'
  | 'at'
  | 'capability'
  | 'promptTokens'
  | 'completionTokens'
  | 'cachedPromptTokens'
  | 'totalTokens'
  | 'audioTokens'
  | 'cachedAudioTokens'
  | 'audioSeconds'
  | 'imagePixels'
  | 'referenceCount'
  | 'layered'
>;
export function quote(
  book: PriceBook,
  revision: number,
  usage: Meter,
): { charge: Charge; units: bigint; costUnits: bigint } {
  const entry = book.models.find((row) => row.model === usage.model);
  const offPeak = !!entry?.offPeak && quietTime(usage.at, book.quiet);
  const multiplier = entry?.multiplier ?? book.multiplier;
  const charge: Charge = {
    revision,
    foodPerYuan: book.foodPerYuan,
    multiplier,
    offPeak,
    deducted: 0,
  };
  const skip = (issue: NonNullable<Charge['issue']>) => ({
    charge: { ...charge, issue },
    units: 0n,
    costUnits: 0n,
  });
  if (!entry) return skip('unknown-model');
  const unit =
    usage.capability === 'audio-generation'
      ? 'minute'
      : usage.capability === 'image'
        ? 'image'
        : usage.capability === 'video'
          ? 'video'
          : 'tokens';
  if (unit !== entry.unit) return skip('unit-mismatch');
  const rates = offPeak ? entry.offPeak! : entry.rates;
  let cost = 0n;
  if (unit === 'tokens') {
    const {
      totalTokens: total,
      cachedPromptTokens: cached = 0,
      audioTokens: audio = 0,
      cachedAudioTokens: hitAudio = 0,
    } = usage;
    let { promptTokens: p, completionTokens: o } = usage;
    if (count(total) && count(o) && p === undefined) p = total - o;
    if (count(total) && count(p) && o === undefined) o = total - p;
    if (
      !count(p) ||
      !count(o) ||
      !count(cached) ||
      !count(audio) ||
      !count(hitAudio) ||
      hitAudio > audio ||
      hitAudio > cached ||
      p < cached + audio - hitAudio ||
      (total !== undefined && total !== p + o)
    )
      return skip('missing-usage');
    const r = tier(rates, p);
    if (audio && (r.audio === undefined || (hitAudio && r.cachedAudio === undefined)))
      return skip('missing-usage');
    cost =
      3n *
      (BigInt(p - cached - audio + hitAudio) * fixed(r.input) +
        BigInt(cached - hitAudio) * fixed(r.cached) +
        BigInt(o) * fixed(r.output) +
        BigInt(audio - hitAudio) * fixed(r.audio ?? 0) +
        BigInt(hitAudio) * fixed(r.cachedAudio ?? 0));
  } else if (unit === 'image') {
    if (!usage.imagePixels?.length || !count(usage.referenceCount)) return skip('missing-usage');
    // Seedream 5.5 charges every reference, including the first.
    const included = usage.model === contentMedia.image.modelId ? 0 : 1;
    cost = BigInt(Math.max(0, usage.referenceCount - included)) * fixed(rates[0].input);
    for (const pixels of usage.imagePixels) {
      if (!count(pixels) || !pixels) return skip('missing-usage');
      const r = tier(rates, pixels);
      cost += fixed(usage.layered ? (r.layer ?? r.output) : r.output);
    }
    cost *= 3_000_000n;
  } else if (unit === 'minute') {
    const ms = Math.round((usage.audioSeconds ?? NaN) * 1000);
    if (!count(ms) || !ms) return skip('missing-usage');
    cost = BigInt(ms) * fixed(rates[0].output) * 50n;
  } else {
    // LightMao submits 720p Seedance tasks without video input.
    const n = usage.completionTokens ?? usage.totalTokens;
    if (!count(n)) return skip('missing-usage');
    cost = BigInt(n) * fixed(rates[0].output) * 3n;
  }
  const billed = cost * fixed(multiplier);
  const units = billed * BigInt(book.foodPerYuan);
  const costUnits = cost * 10000n;
  return {
    units,
    costUnits,
    charge: {
      ...charge,
      costYuan: amount(costUnits),
      billedYuan: amount(billed),
      food: amount(units),
    },
  };
}
