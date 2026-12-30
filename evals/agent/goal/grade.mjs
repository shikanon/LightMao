import assert from 'node:assert/strict';
import { isDeepStrictEqual as same } from 'node:util';
import { inputs } from './cases.mjs';

const suites = {
  async: ['scope', 'dispatch', 'lateReview'],
  tracking: ['intent', 'evidence', 'acceptance'],
  consistency: ['revisions', 'handoff', 'replacement'],
};
const expected = (n, item) => Array.from({ length: n }, () => item);
export function grade(rows) {
  const indexed = new Map(rows.map((r) => [r.name + '/' + r.domain, r.observed]));
  assert.equal(indexed.size, rows.length, 'Duplicate case');
  const chains = [];
  const metrics = {};
  const count = (key, yes, total) => {
    const pair = (metrics[key] ??= { hits: 0, total: 0 });
    pair.hits += yes;
    pair.total += total;
  };
  for (const [axis, names] of Object.entries(suites))
    for (const name of names)
      for (const d of inputs) {
        const id = name + '/' + d.domain;
        const o = indexed.get(id);
        assert(o, 'Missing case: ' + id);
        const stages = [];
        const check = (key, actual, expected) => {
          assert.notEqual(actual, undefined, 'Missing observation ' + id + '/' + key);
          stages.push({ key, expected, actual, pass: same(actual, expected) });
        };
        switch (name) {
          case 'scope': {
            const live = Array.from({ length: d.live }, (_, i) => 'live-' + i);
            const valid = new Set([
              ...live,
              ...Array.from({ length: d.backlog }, (_, i) => 'done-' + i),
            ]);
            const found = live.filter((t) => o.ids.includes(t)).length;
            const visible = live.filter((t) => o.message.includes(t)).length;
            const wrong = o.ids.filter((t) => !valid.has(t)).length;
            count('visibleActive', visible, d.live);
            count('trackedActive', found, d.live);
            count('foreignRows', wrong, o.ids.length);
            check('scope', wrong, 0);
            check('retained', new Set(o.ids).size, Math.min(24, valid.size));
            check('omitted', o.omitted, Math.max(0, valid.size - 24));
            check('active', found, d.live);
            check('shown', visible, d.live);
            check('waiting', o.waiting, ['live-0']);
            break;
          }
          case 'dispatch': {
            assert.equal(o.wakes.length, d.burst);
            assert.equal(o.polls.length, d.burst + 1);
            const fresh = [o.initial, ...o.wakes],
              repeat = [...o.polls, o.restart];
            count('exactWake', fresh.filter((x) => x === 1).length, fresh.length);
            count('duplicateWake', repeat.filter(Boolean).length, repeat.length);
            check('oneWinner', o.initial, 1);
            check('newReceipts', o.wakes, expected(d.burst, 1));
            check('noReplay', o.polls, expected(d.burst + 1, 0));
            check('restart', o.restart, 0);
            check('pauseFence', o.paused, false);
            check('noFakeRounds', o.rounds, 0);
            break;
          }
          case 'lateReview': {
            const paused = d.domain === 'research';
            count('lateCompletion', +o.completed, 1);
            check('contractChanged', o.corrected, !paused);
            check('state', o.goalStatus, paused ? 'paused' : 'active');
            check('rejectLate', o.status, 'rejected');
            check('noCompletion', o.completed, false);
            check('usageOnce', o.usage, 17);
            break;
          }
          case 'intent': {
            assert.equal(o.queries.length, d.questions.length);
            assert.equal(o.corrections.length, d.corrections.length);
            assert.equal(o.control.length, 2);
            count('queryBinding', o.queries.filter((v) => v === 'query').length, d.questions.length);
            count(
              'correctionBinding',
              o.corrections.filter((v) => v === 'amend').length,
              d.corrections.length,
            );
            d.questions.forEach((_, i) => check('query' + (i + 1), o.queries[i], 'query'));
            d.corrections.forEach((_, i) =>
              check('correction' + (i + 1), o.corrections[i], 'amend'),
            );
            check('continue', o.control[0], 'continue');
            check('cancel', o.control[1], 'cancel');
            break;
          }
          case 'evidence': {
            for (const key of ['verified', 'reported', 'stale']) {
              check(key, o[key], key);
              count('classifiedReceipt', +(o[key] === key), 1);
            }
            check('next', o.next, 'check');
            check('blockedDependency', o.staleNext, null);
            check('explainCriteria', o.answer.includes(d.criterion), true);
            check('hideOldPlan', o.oldPlan, false);
            check('readOnly', o.writes, 0);
            check('noGrant', o.granted, false);
            break;
          }
          case 'acceptance': {
            const valid = d.domain === 'ledger',
              gap = d.domain === 'release';
            count(valid ? 'validCompletion' : 'falseCompletion', +o.completed, 1);
            check('ready', o.ready, !gap);
            check('finalize', o.result, valid ? 'completed' : 'rejected');
            check('completed', o.completed, valid);
            if (gap) check('feedback', o.retained, ['缺少回退验证记录']);
            break;
          }
          case 'revisions': {
            check('identity', o.goalRetained, true);
            check('objective', o.objective, d.objective);
            check('ordered', o.ordered, true);
            check('idempotent', o.version, d.updates + 1);
            check(
              'latest',
              o.latest,
              '第' + d.updates + '版，以字段 F' + d.updates + ' 替换上一版列名。',
            );
            check('obsoletePlan', o.oldPlanVisible, false);
            check('provenance', o.provenance, 'initial-model-plan');
            count('retainedConstraints', +(o.ordered && o.version === d.updates + 1), 1);
            break;
          }
          case 'handoff': {
            const text = '交接 ' + d.rounds + '，下一步核对 ' + d.path;
            check('round', o.round, d.rounds);
            check('lastHandoff', o.text, text);
            check('queryable', o.visible, d.rounds);
            check('dataOnly', o.dataOnly, true);
            check('afterCorrection', o.leaked, false);
            check('noCompletion', o.completed, false);
            count('lastHandoff', +(o.text === text), 1);
            break;
          }
          case 'replacement': {
            check('newId', o.newId, true);
            check('oldTasks', o.oldChildren, 0);
            check('oldPlan', o.oldPlan, false);
            check('oldCompletion', o.oldCompletion, false);
            check('oldEvidence', o.oldEvidence, 0);
            check('oldAssessment', o.oldAssessment, false);
            count(
              'oldContextLeak',
              +(
                !!o.oldChildren ||
                o.oldPlan ||
                o.oldAssessment ||
                o.oldCompletion ||
                !!o.oldEvidence
              ),
              1,
            );
            break;
          }
          default:
            assert.fail('No grader for ' + name);
        }
        assert(stages.length);
        chains.push({
          id,
          axis,
          name,
          domain: d.domain,
          stages,
          pass: stages.every((s) => s.pass),
        });
      }
  assert.equal(chains.length, rows.length, 'Unexpected case');
  return { chains, metrics };
}

function stats(chains) {
  const stages = chains.flatMap((c) => c.stages);
  return {
    passed: chains.filter((c) => c.pass).length,
    chains: chains.length,
    correct: stages.filter((s) => s.pass).length,
    stages: stages.length,
  };
}
export function summarize(result) {
  const { chains, metrics } = result;
  return {
    total: stats(chains),
    byAxis: Object.fromEntries(
      Object.keys(suites).map((axis) => [axis, stats(chains.filter((c) => c.axis === axis))]),
    ),
    failures: chains
      .filter((c) => !c.pass)
      .map((c) => [c.id, c.stages.filter((s) => !s.pass).map((s) => s.key)]),
    metrics,
  };
}
export function paired(before, after) {
  assert.deepEqual(
    before.chains.map((c) => c.id),
    after.chains.map((c) => c.id),
  );
  const counts = { gained: 0, lost: 0, bothPass: 0, bothFail: 0 };
  before.chains.forEach(({ pass }, i) => {
    const now = after.chains[i].pass;
    counts[pass ? (now ? 'bothPass' : 'lost') : now ? 'gained' : 'bothFail']++;
  });
  return counts;
}
export function csv(arms) {
  const records = [
    ['arm', 'axis', 'case', 'input', 'chainPass', 'check', 'expected', 'actual', 'pass'],
  ];
  for (const [name, grade] of Object.entries(arms))
    for (const c of grade.chains)
      for (const s of c.stages)
        records.push([
          name,
          c.axis,
          c.name,
          c.domain,
          +c.pass,
          s.key,
          s.expected,
          s.actual,
          +s.pass,
        ]);
  return (
    records
      .map((row) =>
        row
          .map((value) => {
            const cell = typeof value === 'string' ? value : JSON.stringify(value);
            return '"' + cell.replaceAll('"', '""') + '"';
          })
          .join(','),
      )
      .join('\n') + '\n'
  );
}
