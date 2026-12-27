import { readFile, writeFile } from 'node:fs/promises';

const mean = (items) => items.length ? items.reduce((total, n) => total + n, 0) / items.length : null;
const num = (value, digits = 1) => value === null ? '—' : value.toFixed(digits);
const pct = (value) => value === null ? '—' : `${num(value * 100)}%`;
const quantile = (items, p) => {
  if (!items.length) return null;
  const sorted = items.toSorted((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  return sorted[low] + (sorted[Math.ceil(index)] - sorted[low]) * (index - low);
};
const metric = (runs, read) => {
  const values = runs.map(read);
  const known = values.filter(Number.isFinite);
  return `${num(mean(known))}${known.length !== runs.length ? ` (${known.length}/${runs.length})` : ''}`;
};
export const measured = (run) => !['infra_error', 'judge_error'].includes(run.status);
const protocolKeys = ['edition', 'suiteSha256', 'host', 'model', 'provider', 'effort', 'timeoutMs', 'outputTokens', 'requests'];
const matches = (a, b) => a.cohort === 'ark-live' && b.cohort === 'ark-live' &&
  protocolKeys.every((key) => a.protocol[key] === b.protocol[key]);
const load = async (file) => JSON.parse(await readFile(file, 'utf8'));
const seconds = (run) => run.elapsedMs / 1000;
const requests = (run) => run.envelope?.requests;
const byTask = ([run]) => run.task;
const delta = (read) => ([a, b]) => {
  const base = read(a);
  const candidate = read(b);
  return Number.isFinite(base) && Number.isFinite(candidate) ? candidate - base : null;
};
const qualityPoints = (run) => run.grade.quality * 100;
const completionPoints = (run) => Number(run.grade.completed) * 100;

export function markdown(receipt) {
  const { protocol, trials, variants, versions, cohort, createdAt } = receipt;
  const summary = [
    `# ${protocol.edition} · ${cohort}`,
    '',
    `- 日期：${createdAt}`,
    `- 模型：${protocol.model} · effort=${protocol.effort} · ${protocol.provider}`,
    `- 每题：${protocol.timeoutMs / 1000}s · 最多 ${protocol.requests} 次模型请求 · 每次最多 ${protocol.outputTokens} 输出 tokens`,
    `- 题集指纹：\`${protocol.suiteSha256}\``,
    ...variants.map((id) => `- ${id}：\`${versions[id]}\``),
    '',
    '| Harness | 完成 / 有效 / 尝试 | 完成率 | 平均质量 | 平均秒 | 平均输入 tokens | 平均输出 tokens | 平均总 tokens | 首轮 system 字节 | 首轮 tools 字节 | 基础设施 / 判分故障 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const variant of variants) {
    const all = trials.filter((x) => x.variant === variant);
    const good = all.filter(measured);
    const completions = good.filter((x) => x.grade.completed).length;
    summary.push(`| ${variant} | ${completions} / ${good.length} / ${all.length} | ${pct(mean(good.map((x) => Number(x.grade.completed))))} | ${pct(mean(good.map((x) => x.grade.quality)))} | ${metric(good, (x) => x.elapsedMs / 1000)} | ${metric(good, (x) => x.usage?.input)} | ${metric(good, (x) => x.usage?.output)} | ${metric(good, (x) => x.usage?.total)} | ${metric(good, (x) => x.envelope?.first?.systemBytes)} | ${metric(good, (x) => x.envelope?.first?.toolsBytes)} | ${all.length - good.length} |`);
  }
  summary.push('', '完成和质量均按截止时的实际交付物判定。超时、预算耗尽或 Agent 错误保留在评分分母；环境或判分故障单列。缺失用量不会记为零。各组保留原生工具；跨 Harness 的差异也包含执行环境和协议差异。');
  if (variants.length > 1) {
    summary.push('', ...pairRows(receipt, variants[0], receipt, variants.slice(1)));
  }
  summary.push('', '## 逐次运行', '',
    '| 题目 | 轮次 | Harness | 停止状态 | 完成 | 质量 | 耗时 (秒) | 模型请求 | 总 tokens | 未通过的检查 |',
    '| --- | ---: | --- | --- | --- | ---: | ---: | ---: | ---: | --- |',
    ...trials.slice().sort((a, b) => a.task.localeCompare(b.task) || a.round - b.round || a.variant.localeCompare(b.variant)).map((run) =>
      `| ${run.task} | ${run.round} | ${run.variant} | ${run.status} | ${measured(run) ? run.grade.completed ? '是' : '否' : '—'} | ${pct(measured(run) ? run.grade.quality : null)} | ${Number.isFinite(run.elapsedMs) ? num(seconds(run), 2) : '—'} | ${requests(run) ?? '—'} | ${run.usage?.total ?? '—'} | ${run.grade?.checks.filter((x) => !x.passed).map((x) => x.name).join(', ') || '—'} |`));
  return summary.join('\n') + '\n';
}

// Resample whole tasks rather than treating repeat runs of one fixture as new tasks.
function taskInterval(pairs, read) {
  const values = [...Map.groupBy(pairs, byTask).entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => mean(group.map(read).filter(Number.isFinite))).filter(Number.isFinite);
  if (values.length < 8) return '—';
  let seed = 0x5eeda1;
  const samples = Array.from({ length: 4000 }, () => {
    let sum = 0;
    for (let index = 0; index < values.length; index++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      sum += values[Math.floor(seed / 0x100000000 * values.length)];
    }
    return sum / values.length;
  });
  return `[${num(quantile(samples, 0.025), 2)}, ${num(quantile(samples, 0.975), 2)}] (${values.length} 题)`;
}

function pairedBreakdown(baseline, candidate, pairs) {
  if (!pairs.length) return [];
  const latencies = pairs.map(delta(seconds)).filter(Number.isFinite);
  const percentile = (runs, p) => num(quantile(runs.map(seconds).filter(Number.isFinite), p), 2);
  const time = [
    ['基线', pairs.map(([a]) => a)],
    ['对照', pairs.map(([, b]) => b)],
  ];
  const groups = (read) => [...Map.groupBy(pairs, read).entries()].sort(([a], [b]) => String(a).localeCompare(String(b), 'en', { numeric: true }));
  return [
    '',
    `## ${candidate} 相对 ${baseline}：配对明细`,
    '',
    '| 组别 | P50 (秒) | P90 (秒) | 平均模型请求 | 平均工具调用 | 平均缓存输入 tokens |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...time.map(([label, runs]) => `| ${label} | ${percentile(runs, 0.5)} | ${percentile(runs, 0.9)} | ${metric(runs, requests)} | ${metric(runs, (run) => run.toolCalls)} | ${metric(runs, (run) => run.usage?.cachedInput)} |`),
    '',
    `- 对照更快 / 同速 / 更慢：${latencies.filter((x) => x < 0).length} / ${latencies.filter((x) => x === 0).length} / ${latencies.filter((x) => x > 0).length} 个有耗时配对；配对差的中位数 ${num(quantile(latencies, 0.5), 2)} 秒。`,
    `- 以题目为单位重抽样的 95% 区间（每题先平均、题间等权，至少 8 道不同题）：耗时差 ${taskInterval(pairs, delta(seconds))} 秒，质量差 ${taskInterval(pairs, delta(qualityPoints))} pp。本区间描述当前题库的采样敏感度。`,
    '',
    '| 维度 | 条目 | 有效配对 | 完成率差 (pp) | 质量差 (pp) | 平均耗时差 (秒) | 平均请求数差 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ...[
      ['轮次', groups(([run]) => run.round)],
      ['类别', groups(([run]) => run.category ?? '—')],
      ['题目', groups(byTask)],
    ].flatMap(([label, grouped]) => grouped.map(([key, runs]) =>
      `| ${label} | ${key} | ${runs.length} | ${metric(runs, delta(completionPoints))} | ${metric(runs, delta(qualityPoints))} | ${metric(runs, delta(seconds))} | ${metric(runs, delta(requests))} |`)),
  ];
}

function pairRows(left, baseline, right, candidates) {
  const key = (r) => `${r.task}/${r.round}`;
  const reference = new Map(left.trials.filter((r) => r.variant === baseline).map((r) => [key(r), r]));
  const rows = [
    '| 相对基线 | 有效配对 / 总配对 | 完成从否到是 | 完成从是到否 | 完成率差 (pp) | 质量差 (pp) | 每题耗时差 (秒) | 每题总 tokens 差 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  const losses = [];
  const breakdown = [];
  for (const candidate of candidates) {
    const other = new Map(right.trials.filter((r) => r.variant === candidate).map((r) => [key(r), r]));
    const pairs = [...reference].flatMap(([id, a]) => {
      const b = other.get(id);
      return b && measured(a) && measured(b) ? [[a, b]] : [];
    });
    const size = new Set([...reference.keys(), ...other.keys()]).size;
    const difference = (read) => metric(pairs, delta(read));
    const lost = pairs.filter(([a, b]) => a.grade.completed && !b.grade.completed);
    rows.push(`| ${candidate} vs ${baseline} | ${pairs.length} / ${size} | ${pairs.filter(([a, b]) => !a.grade.completed && b.grade.completed).length} | ${lost.length} | ${difference(completionPoints)} | ${difference(qualityPoints)} | ${difference(seconds)} | ${difference((r) => r.usage?.total)} |`);
    if (lost.length) losses.push(`- ${candidate} 未保持完成的题目：${lost.map(([a]) => key(a)).join(', ')}`);
    breakdown.push(...pairedBreakdown(baseline, candidate, pairs));
  }
  return [...rows, ...(losses.length ? ['', ...losses] : []), ...breakdown];
}

// Compare the product default even when a legacy harness ran first. Missing
// or ungraded pairs must not silently reduce the denominator.
export function checkCompletion(left, right) {
  const variant = 'lightmao-default';
  const runs = [left, right].map((receipt) => {
    if (receipt.schema !== 1 || !receipt.variants?.includes(variant) ||
        !receipt.versions?.[variant] || !Array.isArray(receipt.trials) ||
        !protocolKeys.every(key => receipt.protocol?.[key] != null && receipt.protocol[key] !== ''))
      throw Error('Expected a versioned lightmao-default receipt with a complete protocol.');
    const entries = new Map();
    for (const run of receipt.trials) {
      if (run.variant !== variant) continue;
      const key = `${run.task}/${run.round}`;
      if (typeof run.task !== 'string' || !run.task.trim() || !Number.isSafeInteger(run.round) ||
          run.round < 1 || entries.has(key) || typeof run.grade?.completed !== 'boolean' ||
          !['finished', 'timeout', 'agent_error', 'budget_exhausted'].includes(run.status))
        throw Error(`Invalid, duplicate or unmeasured trial at ${key}.`);
      entries.set(key, run);
    }
    return entries;
  });
  if (!matches(left, right)) throw Error('Expected live receipts with identical evaluation protocols.');
  const [before, after] = runs;
  if (!before.size || before.size !== after.size || [...before.keys()].some(key => !after.has(key)))
    throw Error('Expected the same nonempty set of tasks and rounds in both receipts.');
  const losses = [];
  let baseline = 0, candidate = 0;
  for (const [task, group] of Map.groupBy(before, ([, run]) => run.task)) {
    const a = group.filter(([, run]) => run.grade.completed).length;
    const b = group.filter(([key]) => after.get(key).grade.completed).length;
    baseline += a;
    candidate += b;
    if (a > b) losses.push(`${task} (${a}/${group.length} → ${b}/${group.length})`);
  }
  const score = count => `${count}/${before.size} (${pct(count / before.size)})`;
  return { summary: `${variant} 完成率 ${score(baseline)} → ${score(candidate)}`, losses };
}

export async function compare(base, candidate, baseVariant, candidateVariant) {
  const [left, right] = await Promise.all([base, candidate].map(load));
  if (!matches(left, right))
    throw Error('Only live runs with the same suite, environment, provider, model, effort and budgets can be paired.');
  const a = baseVariant ?? left.variants[0];
  const b = candidateVariant ?? right.variants[0];
  if (!left.variants.includes(a) || !right.variants.includes(b)) throw Error('Unknown variant in receipt.');
  return [
    `Baseline: ${a} (${left.createdAt}, ${left.versions[a]})`,
    `Candidate: ${b} (${right.createdAt}, ${right.versions[b]})`, '',
    ...pairRows(left, a, right, [b]), '',
  ].join('\n');
}

export async function combine(output, paths) {
  const records = await Promise.all(paths.map(load));
  const base = records[0];
  if (records.some((item) => !matches(base, item))) throw Error('Cannot combine different evaluation protocols.');
  const variants = [...new Set(records.flatMap((item) => item.variants))];
  const versions = Object.fromEntries(variants.map((variant) => {
    const builds = new Set(records.flatMap((item) => item.variants.includes(variant) ? [item.versions[variant]] : []));
    if (builds.size !== 1) throw Error(`Cannot combine inconsistent versions of ${variant}.`);
    return [variant, [...builds][0]];
  }));
  const trials = records.flatMap((item) => item.trials);
  if (trials.length !== new Set(trials.map((run) => [run.variant, run.task, run.round].join('/'))).size)
    throw Error('Cannot combine duplicate task, variant and round.');
  await writeFile(output, markdown({
    ...base,
    createdAt: records.map((item) => item.createdAt).join(' / '),
    variants,
    versions,
    trials,
  }), { mode: 0o600, flag: 'wx' });
}
