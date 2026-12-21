import type { Store } from '../../packages/shared/store.ts';
import {
  chinaDay,
  dayMs,
  type AccountUsage,
  type ReasoningEffort,
  type TokenDay,
} from '../../packages/shared/account.ts';

const knownTokens = `CASE WHEN json_type(data,'$.totalTokens')='integer'
  AND json_extract(data,'$.totalTokens') BETWEEN 0 AND 9007199254740991
  THEN json_extract(data,'$.totalTokens') END`;
const ownerUsage = `kind='usage' AND owner='system' AND json_extract(data,'$.userId')=?`;

export function prepareAccountUsage(store: Store) {
  store.db.exec(`CREATE INDEX IF NOT EXISTS account_usage_owner_v1
    ON records(json_extract(data,'$.userId')) WHERE kind='usage' AND owner='system'`);
}

export function accountUsage(store: Store, owner: string, time = Date.now()): AccountUsage {
  const debits = store.db
    .prepare(
      `SELECT sum(json_extract(data,'$.charge.deducted')) AS total FROM records WHERE ${ownerUsage}`,
    )
    .get(owner) as { total: number | null };
  const today = chinaDay(time);
  const firstDay = chinaDay(time - 363 * dayMs);
  const rows = store.db
    .prepare(
      `
    SELECT date(json_extract(data,'$.at'), '+8 hours') AS day,
      count(*) AS requests, count(${knownTokens}) AS measured,
      coalesce(sum(CAST(${knownTokens} AS REAL)),0) AS tokens
    FROM records WHERE ${ownerUsage} AND date(json_extract(data,'$.at'), '+8 hours') <= ?
    GROUP BY day ORDER BY day
  `,
    )
    .all(owner, today) as unknown as TokenDay[];
  const lookup = new Map(rows.map((row) => [row.day, row]));
  const days = Array.from({ length: 364 }, (_, index) => {
    const day = chinaDay(time - (363 - index) * dayMs);
    return lookup.get(day) || { day, tokens: 0, requests: 0, measured: 0 };
  });
  let tokensBeforeWindow = 0;
  let totalTokens = 0;
  let requests = 0;
  let measured = 0;
  let peakTokens = 0;
  let longestStreak = 0;
  let chain = 0;
  let previous: number | undefined;
  for (const row of rows) {
    requests += row.requests;
    measured += row.measured;
    totalTokens += row.tokens;
    if (row.day < firstDay) tokensBeforeWindow += row.tokens;
    peakTokens = Math.max(peakTokens, row.tokens);
    const date = Date.parse(row.day);
    chain = previous !== undefined && date - previous === dayMs ? chain + 1 : 1;
    longestStreak = Math.max(longestStreak, chain);
    previous = date;
  }
  const currentStreak = previous !== undefined && Date.parse(today) - previous <= dayMs ? chain : 0;

  const efforts = store.db
    .prepare(
      `
    SELECT json_extract(data,'$.reasoningEffort') AS level, count(*) AS count
    FROM records WHERE ${ownerUsage}
      AND json_extract(data,'$.status')='completed'
      AND json_extract(data,'$.reasoningEffort') IN ('none','minimal','low','medium','high','xhigh','max')
    GROUP BY level ORDER BY count DESC, level ASC
  `,
    )
    .all(owner) as { level: ReasoningEffort; count: number }[];
  const fastCount = efforts.find((item) => item.level === 'none')?.count || 0;
  const samples = efforts.reduce((sum, item) => sum + item.count, 0);
  const top = efforts.find(
    (item): item is { level: Exclude<ReasoningEffort, 'none'>; count: number } =>
      item.level !== 'none',
  );
  return {
    today,
    ...(debits.total !== null && { deductedFood: debits.total }),
    days,
    tokensBeforeWindow,
    totalTokens,
    requests,
    measured,
    peakTokens,
    longestStreak,
    currentStreak,
    fast: { count: fastCount, samples },
    ...(top && { reasoning: { ...top, samples: samples - fastCount } }),
  };
}
