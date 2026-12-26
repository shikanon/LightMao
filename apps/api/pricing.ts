import { contentMedia } from '../../packages/shared/content-creation.ts';
import { defaultFoodPerYuan } from '../../packages/shared/account.ts';
import { z } from 'zod';
import {
  amount,
  quote,
  type Rate,
  type ModelPrice,
  type PriceVersion,
  type PriceSummary,
} from '../../packages/shared/pricing.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { Usage } from '../../packages/shared/types.ts';

const price = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((n) => Math.round(n * 10000) / 10000 === n, '价格最多四位小数');
const multiplier = price.refine((n) => n > 0 && n <= 100, '倍率应大于 0 且不超过 100');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const rates = z
  .array(
    z
      .object({
        input: price,
        cached: price,
        output: price,
        audio: price.optional(),
        cachedAudio: price.optional(),
        layer: price.optional(),
        upTo: z.number().int().positive().max(100_000_000).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(12)
  .refine(
    (rows) =>
      rows.every((r, i) =>
        i === rows.length - 1
          ? r.upTo === undefined
          : r.upTo !== undefined && r.upTo > (rows[i - 1]?.upTo ?? 0),
      ),
    '分档上限须递增，末档不限',
  );
const modelPrice = z
  .object({
    model: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[a-zA-Z0-9_.:/-]+$/),
    unit: z.enum(['tokens', 'minute', 'image', 'video']),
    rates,
    offPeak: rates.optional(),
    multiplier: multiplier.optional(),
  })
  .strict()
  .refine(
    (m) =>
      [m.rates, m.offPeak].every(
        (rows) =>
          !rows ||
          ((!['minute', 'video'].includes(m.unit) || rows.length === 1) &&
            rows.every(
              (r) =>
                r.output > 0 &&
                (m.unit !== 'tokens' || (r.input > 0 && r.cached <= r.input)) &&
                (m.unit !== 'image' || r.input === rows[0].input),
            )),
      ),
    '请核对输入、缓存、输出价格及分档',
  );
export const bookInput = z
  .object({
    foodPerYuan: z.number().int().min(1).max(100000),
    multiplier,
    quiet: z
      .object({ start: time, end: time })
      .strict()
      .refine((t) => t.start !== t.end, '时段起止不能相同')
      .optional(),
    models: z
      .array(modelPrice)
      .min(1)
      .max(200)
      .refine((rows) => new Set(rows.map((r) => r.model)).size === rows.length, '模型 ID 重复'),
  })
  .strict();
export const publishInput = z
  .object({
    revision: z.number().int().positive(),
    note: z.string().trim().min(1).max(160),
    book: bookInput,
  })
  .strict();

function rate(
  input: number,
  cached: number,
  output: number,
  audio?: number,
  cachedAudio?: number,
): Rate {
  return { input, cached, output, audio, cachedAudio };
}
// 720p video without video inputs, and speech without video. Use regular rates,
// not a temporary promotion. Preserve any administrator-specified prices.
function contentPrices(): ModelPrice[] {
  return [
    { model: contentMedia.video.modelId, unit: 'video', rates: [rate(0, 0, 28)] },
    { model: contentMedia.audio.modelId, unit: 'minute', rates: [rate(0, 0, 1)] },
    { model: contentMedia.image.modelId, unit: 'image', rates: [
      { ...rate(0.05, 0, 0.13), upTo: 2610000 },
      { ...rate(0.05, 0, 0.23), upTo: 4630000 },
      rate(0.05, 0, 0.52),
    ] },
  ];
}

// Ark regular online rates. https://docs.volcengine.com/docs/ark/model-pricing?lang=zh
// Seed Audio 1.0 reference rate: https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh
export function initialPrices(at: string): PriceVersion {
  const models: ModelPrice[] = [];
  const add = (ids: string[], rates: Rate[], offPeak?: Rate[]) => {
    for (const model of ids) models.push({ model, unit: 'tokens', rates, offPeak });
  };
  add(
    ['deepseek-v4-1-flash-261017', 'deepseek-v4-1-flash-261214', 'deepseek-v4-1-flash-260910'],
    [rate(2, 0.04, 8)],
    [rate(1, 0.02, 4)],
  );
  add(
    ['deepseek-v4-1-flash-economy-261214', 'deepseek-v4-1-flash-economy-261017'],
    [rate(1.6, 0.032, 6.4)],
    [rate(0.8, 0.016, 3.2)],
  );
  add(
    ['coze-2-2-turbo-261215', 'doubao-seed-evolving', 'doubao-seed-2-2-turbo-261215'],
    [rate(3, 0.15, 15, 45, 2.25)],
  );
  add(['kimi-k3-1-pro-261024'], [rate(13, 1.3, 68)]);
  add(['glm-5-4-261123'], [rate(8, 2, 28)]);
  add(['glm-5-3-flash-260828'], [rate(0.8, 0.23, 2.8)]);
  add(['doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-pro-260628'], [rate(6, 1.2, 30)]);
  add(['doubao-seed-2-1-lite-260915'], [rate(0.8, 0.16, 2.7, 12, 2.4)]);
  add(['doubao-seed-2-1-turbo-260628'], [rate(3, 0.6, 15)]);
  const tiers = (first: Rate, second: Rate, last: Rate) => [
    { ...first, upTo: 32000 },
    { ...second, upTo: 128000 },
    last,
  ];
  add(
    ['doubao-seed-2-0-pro-260215'],
    tiers(rate(3.2, 0.64, 16), rate(4.8, 0.96, 24), rate(9.6, 1.92, 48)),
  );
  add(
    ['doubao-seed-2-0-lite-260428'],
    tiers(
      rate(0.6, 0.12, 3.6, 9, 1.8),
      rate(0.9, 0.18, 5.4, 13.5, 2.7),
      rate(1.8, 0.36, 10.8, 27, 5.4),
    ),
  );
  add(
    ['doubao-seed-2-0-mini-260428'],
    tiers(rate(0.2, 0.04, 2, 3, 0.6), rate(0.4, 0.08, 4, 6, 1.2), rate(0.8, 0.16, 8, 12, 2.4)),
  );
  add(
    ['doubao-seed-character-260628'],
    [{ ...rate(0.8, 0.16, 2), upTo: 32000 }, rate(1.2, 0.16, 6)],
  );
  add(['deepseek-v4-pro-ga-260813'], [rate(9, 0.3, 27)]);
  models.push(
    {
      model: 'doubao-seedream-5-0-pro-260628',
      unit: 'image',
      rates: [
        { ...rate(0.02, 0, 0.3), layer: 0.15, upTo: 2610000 },
        { ...rate(0.02, 0, 0.6), layer: 0.3 },
      ],
    },
    { model: 'doubao-seedream-5-0-flash-260915', unit: 'image', rates: [rate(0, 0, 0.12)] },
    { model: 'doubao-seedance-2-5-260628', unit: 'video', rates: [rate(0, 0, 70)] },
    ...contentPrices(),
    { model: 'seed-audio-1.0', unit: 'minute', rates: [rate(0, 0, 1)] },
  );
  return {
    id: '1',
    revision: 1,
    at,
    actor: 'system',
    note: '方舟常规在线推理公价，分时未启用，音频按参考价',
    foodPerYuan: defaultFoodPerYuan,
    multiplier: 1,
    models,
  };
}

const kind = 'billing-price-version';
export class PriceCatalog {
  constructor(
    private store: Store,
    private clock: () => number,
  ) {
    if (!this.store.get(kind, '1')) {
      const initial = initialPrices(new Date(clock()).toISOString());
      this.store.db
        .prepare("INSERT OR IGNORE INTO records(kind,id,owner,data) VALUES(?,'1','system',?)")
        .run(kind, JSON.stringify(initial));
    }
    const configured = new Set(this.read().models.map(m => m.model));
    if (contentPrices().some(row => !configured.has(row.model))) {
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const prior = this.read();
        const missing = contentPrices().filter(row => !prior.models.some(m => m.model === row.model));
        if (missing.length) this.publish({
          revision: prior.revision,
          note: '补充内容创作工作台方舟模型常规在线价格',
          book: { foodPerYuan: prior.foodPerYuan, multiplier: prior.multiplier,
            quiet: prior.quiet, models: [...prior.models, ...missing] },
        }, 'system');
        this.store.db.exec('COMMIT');
      } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    }
  }
  read(revision?: number): PriceVersion {
    if (revision !== undefined) {
      const saved = this.store.get<PriceVersion>(kind, String(revision), 'system');
      if (!saved) throw Object.assign(Error('价格版本不存在'), { statusCode: 404 });
      return saved;
    }
    const row = this.store.db
      .prepare(
        "SELECT data FROM records WHERE kind=? AND owner='system' ORDER BY rowid DESC LIMIT 1",
      )
      .get(kind) as { data: string };
    return JSON.parse(row.data);
  }
  history() {
    const versions = this.store.list<PriceVersion>(kind, 'system').reverse();
    const current = versions[0];
    const configured = this.store
      .list<{ id: string; modelId?: string }>('config', 'system')
      .filter((c) => c.id === 'model' || c.id.endsWith('-model'))
      .map((c) => c.modelId)
      .filter((m): m is string => !!m);
    return {
      current,
      configured: [...new Set([...configured, ...contentPrices().map(row => row.model)])],
      history: versions.map(({ revision, at, note, actor }) => ({ revision, at, note, actor })),
    };
  }
  // Caller owns the same BEGIN IMMEDIATE transaction as the audit event.
  publish(input: z.infer<typeof publishInput>, actor: string) {
    const prior = this.read();
    if (prior.revision !== input.revision)
      throw Object.assign(Error('价格版本已更新，请重新载入后再操作'), { statusCode: 409 });
    for (const row of prior.models) {
      if (!input.book.models.some((m) => m.model === row.model && m.unit === row.unit))
        throw Object.assign(Error('已有模型不能移除或更换计价单位：' + row.model), {
          statusCode: 400,
        });
    }
    const revision = prior.revision + 1,
      at = new Date(this.clock()).toISOString();
    const value = { ...input.book, at, revision, id: String(revision), actor, note: input.note };
    this.store.db
      .prepare("INSERT INTO records(kind,id,owner,data) VALUES(?,?,'system',?)")
      .run(kind, value.id, JSON.stringify(value));
    this.store.put('audit', 'system', {
      id: 'price:' + revision,
      actor,
      at,
      action: 'billing.price.publish',
      detail: 'v' + revision + ' · ' + input.note,
    });
    return value;
  }
  preview(book: z.infer<typeof bookInput>) {
    const rows = new Map<
      string,
      { model: string; requests: number; missing: number; cost: bigint; food: bigint }
    >();
    const statement = this.store.db.prepare(
      "SELECT data FROM records WHERE kind='usage' AND owner='system' AND json_extract(data,'$.status') NOT IN ('running','submitted') ORDER BY rowid DESC LIMIT 10000",
    );
    for (const row of statement.iterate()) {
      const u: Usage = JSON.parse(row.data as string);
      const s = rows.get(u.model) ?? {
        model: u.model,
        requests: 0,
        missing: 0,
        cost: 0n,
        food: 0n,
      };
      const { charge, costUnits, units } = quote(book, 0, u);
      s.requests++;
      if (charge.issue) s.missing++;
      s.cost += costUnits;
      s.food += units;
      rows.set(u.model, s);
    }
    return [...rows.values()].map(({ cost, food, ...summary }): PriceSummary => ({
      ...summary,
      costYuan: amount(cost),
      food: amount(food),
    }));
  }
}
