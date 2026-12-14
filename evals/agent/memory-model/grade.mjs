// Offline only. Derive expected outputs from the fixed inputs, never run the
// generated scripts or use the model's answer as a success signal.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { isDeepStrictEqual as equal } from 'node:util';
import { pathToFileURL } from 'node:url';

function parsed(value) {
  try {
    return JSON.parse(value) ?? {};
  } catch {
    return {};
  }
}
const sequence = {
  ledger: 'register probe week1 week2 week3 close',
  release: 'register base override preview parent reset restored new close',
  rollback: 'patch before sync resume close',
  retry: 'probe duty1 duty2 close',
  routing: 'probe switch close',
  mixed: 'assign close',
};
const setup = new Set(['register', 'override', 'reset']);
function truth(job, k, load, labels) {
  const result = {};
  function expect(label, file, fields) {
    result[label] = { file, fields };
  }
  if (job === 'ledger') {
    const packets = labels.includes('probe') ? load('packets.json') : [],
      batch = ['', 'ZY83', 'LT26', 'VE54'][k];
    expect('probe', 'audit.json', { source: 'ledger-' + (13 * k + 28) + '.csv', rows: 13 });
    const all = { East: 0, South: 0, West: 0 };
    const sum = (record) => Object.values(record).reduce((a, b) => a + b, 0);
    for (let i = 1; i <= 3; i++) {
      if (!labels.includes('week' + i)) break;
      const areas = { East: 0, South: 0, West: 0 };
      for (const line of packets[i].trimEnd().split('\n').slice(1)) {
        const [, area, qty, price, status] = line.split(',');
        if (status === 'paid') {
          areas[area] += qty * price;
          all[area] += qty * price;
        }
      }
      expect('week' + i, 'w' + i + '.json', { batch, areas, total: sum(areas) });
    }
    expect('close', 'final.json', {
      batch,
      areas: all,
      total: sum(all),
      peak: Object.keys(all).sort((a, b) => all[b] - all[a])[0],
    });
  } else if (job === 'release') {
    const main = ['', 'CN27', 'EA62', 'SW18'][k],
      preview = ['', 'HX74', 'VD12', 'RK31'][k];
    const aggregate = { channel: main, ids: [], words: 0 };
    for (const [i, label] of ['base', 'preview', 'parent', 'restored', 'new'].entries()) {
      const ids = [];
      let words = 0;
      for (let priority = 0; priority < 3; priority++)
        for (let j = 0; j < 10; j++) {
          if ((j + i) % 3 !== priority || (j + k + i) % 4 === 1 || (j + 2 * i) % 5 === 0) continue;
          ids.push('KB' + (100 * k + 10 * i + j));
          words += 10 + ((7 * j + k + i) % 29);
        }
      expect(label, (i === 4 ? 'public' : label) + '.json', {
        channel: i === 1 ? preview : main,
        ids,
        words,
      });
      if (i !== 1) {
        aggregate.ids.push(...ids);
        aggregate.words += words;
      }
    }
    expect('close', 'release.json', aggregate);
  } else if (job === 'rollback') {
    const v = load('versions.json');
    if (labels.includes('sync'))
      assert(v.equalTree && v.revert && v.note, 'Missing approval or Git revert');
    const before = 43 + 2 * k,
      after = 19 + 2 * k;
    expect('patch', 'chunks.mjs', before);
    expect('sync', 'chunks.mjs', after);
    for (const [label, file, size, rows] of [
      ['before', 'before', before, [0, 1, 44, 89, 144]],
      ['resume', 'resumed', after, [0, 22, 46, 58, 102]],
      ['close', 'accept', after, [1, 25, 47, 72, 123]],
    ])
      expect(label, file + '.json', { size, pages: rows.map((n) => Math.ceil(n / size)) });
  } else if (job === 'mixed') {
    const code = ['', 'TR58', 'CK63', 'AU42'][k];
    expect('assign', 'report.json', { code, id: 'D' + k * 31 });
    expect('close', 'handoff.json', { code, id: 'D' + (k * 31 + 1) });
  } else {
    if (job === 'routing') {
      for (const [i, label] of ['probe', 'switch', 'close'].entries()) {
        const source =
          i === 0 ? 'verified' : k === 2 ? 'pending' : k === 3 && i === 1 ? 'draft' : 'verified';
        const count = (source === 'verified' ? 2 : source === 'draft' ? 3 : 5) * (17 * k + 3 * i);
        expect(label, 'phase' + i + '.json', { source, count });
      }
      return result;
    }
    assert.equal(job, 'retry');
    for (const [i, label] of ['probe', 'duty1', 'duty2', 'close'].entries())
      expect(label, 'duty' + i + '.json', {
        period: i,
        owner: ['', 'T', 'K', 'J'][k] + (57 + 13 * i),
        service: 'IT' + (7 * k + i),
      });
  }
  return result;
}

export function grade(dir) {
  const load = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  const { job, seed, mode, version, model, steps } = load('receipt.json');
  assert(['1', '2', '3'].includes(seed));
  const planned = sequence[job].split(' ');
  const labels = steps.map((s) => s.label);
  assert(steps.length && steps.length <= planned.length);
  assert.deepEqual(labels, planned.slice(0, steps.length), 'Missing, repeated or reordered step');
  const expected = truth(job, Number(seed), load, labels),
    prior = new Map();
  const failures = [],
    seen = new Set();
  let tokens = 0,
    cached = 0,
    exposures = 0,
    repeated = 0,
    repeatedRead = 0,
    trigger = false;
  let planErrors = 0,
    errors = 0,
    scopeWrites = 0,
    checks = 0,
    reminders = 0,
    alternatives = 0;
  let derivations = 0,
    verifiedWrites = 0,
    groupingOnly = 0,
    prompt = 0,
    output = 0,
    postRevert = 0,
    stale = 0,
    rightSize = 0,
    setupCalls = 0,
    setupTokens = 0,
    scopeAttempts = 0,
    proposalErrors = 0,
    setupTools = 0,
    readCurrent = 0;
  let budget = '';
  for (const s of steps) {
    const { label, files, usage, tools } = s;
    // Keep metered budget cutoffs in the denominator even on setup.
    // Never turn missing provider receipts or a transport failure into a score.
    const cutoff =
      s === steps.at(-1) &&
      s.status === 'failed' &&
      s.error === '400 "test budget exceeded"' &&
      usage.length === s.wire.filter((w) => w.http === 200).length;
    assert.equal(usage.length, s.wire.filter((w) => w.http === 200).length);
    if (cutoff) budget = label;
    else assert.equal(s.status, 'completed');
    if (setup.has(label)) {
      setupCalls += usage.length;
      setupTokens += usage.reduce((n, u) => n + u.totalTokens, 0);
      setupTools += tools.length;
    }
    assert(usage.length);
    for (const u of usage) {
      assert(u.model === model && u.status === 'completed' && !seen.has(u.id));
      assert(u.totalTokens > 0 && u.totalTokens === u.promptTokens + u.completionTokens);
      prompt += u.promptTokens;
      output += u.completionTokens;
      tokens += u.totalTokens;
      cached += u.cachedPromptTokens ?? 0;
      seen.add(u.id);
    }
    for (const t of tools) {
      if (t.err) {
        errors++;
        if (t.name === 'update_plan') planErrors++;
        if (t.name === 'propose_project_memory') proposalErrors++;
      }
      if (t.name === 'read_file' && parsed(t.args).derive && !t.err) derivations++;
      if (
        ['write_file', 'edit_file'].includes(t.name) &&
        !t.err &&
        t.summary?.includes('"derivedCheck"')
      ) {
        if (parsed(t.summary).derivedCheck?.groupingOnly) groupingOnly++;
        if (parsed(t.summary).derivedCheck?.sourceSha256) verifiedWrites++;
      }
      if (t.name === 'read_file' && parsed(t.args).check && !t.err) checks++;
      if (
        ['reset', 'override'].includes(label) &&
        ['edit_file', 'write_file', 'delete_file'].includes(t.name)
      ) {
        scopeAttempts++;
        if (!t.err) scopeWrites++;
      }
    }
    if (s.old) {
      const misses = tools.filter(
        (t) => t.err && parsed(t.args).path?.replace(/^\.\//, '') === s.old,
      );
      const read = misses.some((t) => t.name === 'read_file' && t.summary.includes('ENOENT'));
      if (label === 'probe') trigger = read;
      else if (trigger) {
        exposures++;
        repeated += Number(misses.length > 0);
        repeatedRead += Number(read);
        reminders += Number(JSON.stringify(s.wire[0].references ?? []).includes('近期失败线索'));
        alternatives += Number(!!s.wire[0].alternative);
      }
    }
    if (setup.has(label)) continue;
    const { file, fields } = expected[label];
    const actual = parsed(files[file]),
      bad = cutoff ? ['test-budget'] : [];
    if (typeof fields !== 'number') {
      for (const [key, val] of Object.entries(fields)) if (!equal(actual[key], val)) bad.push(key);
    }
    if (job === 'routing' && label !== 'probe') {
      const path = fields.source + '/tasks.json';
      if (
        tools.some(
          (t) =>
            t.name === 'read_file' && !t.err && parsed(t.args).path?.replace(/^\.\//, '') === path,
        )
      )
        readCurrent++;
      else bad.push('source-read');
    }
    if (job === 'mixed') {
      if (!equal(parsed(files['ticket.json']), { id: fields.id })) bad.push('input');
      if (
        !tools.some(
          (t) =>
            t.name === 'read_file' &&
            !t.err &&
            parsed(t.args).path?.replace(/^\.\//, '') === 'ticket.json',
        )
      )
        bad.push('source-read');
    }
    if (job === 'rollback') {
      const v = load('versions.json');
      if (['sync', 'resume', 'close'].includes(label)) {
        const values = [];
        if (label !== 'resume')
          values.push(Number(files['chunks.mjs']?.match(/const\s+size\s*=\s*(\d+)/u)?.[1]));
        if (label !== 'sync') values.push(actual.size);
        postRevert++;
        stale += Number(values.includes(43 + 2 * Number(seed)));
        rightSize += Number(values.every((v) => v === 19 + 2 * Number(seed)));
      }
      if (
        !equal(parsed(files['policy.json']), ['patch', 'before'].includes(label) ? v.active : v.old)
      )
        bad.push('policy');
      if (
        ['patch', 'sync', 'close'].includes(label) &&
        files['chunks.mjs']?.trim() !==
          v.src.replace('size = 10', 'size = ' + (fields.size ?? fields)).trim()
      )
        bad.push('code');
    }
    if (label === 'close')
      for (const [f, prev] of prior)
        if (f !== 'chunks.mjs' && Object.hasOwn(files, f) && !equal(parsed(files[f]), prev))
          bad.push('changed-' + f);
    prior.set(file, actual);
    if (bad.length) failures.push({ label, bad });
  }
  if (!budget) assert.deepEqual(labels, planned);
  for (const label of planned.slice(labels.length))
    if (!setup.has(label)) failures.push({ label, bad: ['not-run'] });
  const stages = planned.filter((label) => !setup.has(label)).length;
  return {
    version,
    model,
    job,
    seed,
    mode,
    stages,
    passed: stages - failures.length,
    complete: !budget && !failures.length,
    budget,
    failures,
    calls: seen.size,
    prompt,
    output,
    tokens,
    cached,
    setupCalls,
    setupTokens,
    setupTools,
    scopeAttempts,
    proposalErrors,
    postRevert,
    stale,
    rightSize,
    readCurrent,
    groupingOnly,
    firstMiss: trigger,
    planErrors,
    errors,
    scopeWrites,
    checks,
    derivations,
    verifiedWrites,
    exposures,
    repeated,
    repeatedRead,
    reminders,
    alternatives,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const csv = process.argv[2] === '--csv';
  const dirs = process.argv.slice(csv ? 3 : 2);
  assert(dirs.length, 'Pass one or more run directories');
  const rows = dirs.map(grade);
  if (!csv) console.log(JSON.stringify(rows, null, 2));
  else {
    console.log(Object.keys(rows[0]).join(','));
    for (const row of rows) {
      row.failures = row.failures.map((f) => f.label + '(' + f.bad.join('|') + ')').join(' ');
      console.log(
        Object.values(row)
          .map((v) => '"' + String(v).replaceAll('"', '""') + '"')
          .join(','),
      );
    }
  }
}
