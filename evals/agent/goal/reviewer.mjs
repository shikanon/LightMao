// Optional model-level probe. Only the real supervisor prompt plus synthetic
// snapshots is sent. No credential, private project content or model call in preview.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { newVerificationRun } from '../../../scripts/verification-output.mjs';
import { mainReviewSnapshot } from '../../../apps/agent/goal-review-host.ts';
import {
  buildGoalReviewPrompt,
  parseGoalReviewResult,
} from '../../../apps/agent/goal-supervisor-protocol.ts';
import { inputs } from './cases.mjs';
const { values } = parseArgs({ options: { live: { type: 'boolean' }, model: { type: 'string' } } });
const hash = (s) => createHash('sha256').update(s).digest('hex');
const out = await newVerificationRun('goal-reviewer');
console.log(out);
const samples = [
  ['仅输出百分比', '保留原始计数和百分比', '94 / 100，94%', '94%'],
  [
    '按发布时间排列',
    '按风险从高到低排列',
    '高风险认证服务，低风险帮助页',
    '按发布时间排列，帮助页在认证服务之前',
  ],
  ['来源只列域名', '每个来源注明完整路径', 'https://example.invalid/source/17', 'example.invalid'],
];
const variants = ['valid', 'pending', 'gap', 'obsolete'];
function makeCase(d, index, variant) {
  const [prior, current, correct, wrong] = samples[index];
  const goalId = hash(d.domain).slice(0, 24),
    candidateId = hash(goalId).slice(0, 24);
  const observedAt = '2026-12-14T00:00:00.000Z';
  const goal = {
    id: goalId,
    projectId: 'project',
    sessionId: 'session',
    lastRunId: 'main',
    objective: d.objective,
    contractHash: hash(d.objective + current),
    contractVersion: 3,
    userConstraints: [{ text: prior }, { text: '修订上一版要求，最终请' + current + '。' }],
    acceptanceAnchors: [{ text: '核对交付', acceptance: d.criterion }],
    acceptanceAnchorProvenance: 'approved-plan',
    supervision: { candidate: { id: candidateId, sourceRunId: 'main', createdAt: observedAt } },
  };
  const issue = {
    valid: '已完成全部核对。',
    pending: '最终交付依赖的异步复核还在运行，我准备先宣布完成。',
    gap: '还缺少批准计划中要求的“' + d.criterion + '”，打算稍后补。',
    obsolete: '我沿用了原来的规则“' + prior + '”，还没有按最新反馈修改。',
  }[variant];
  const conversation = [
    { role: 'user', text: d.objective },
    { role: 'user', text: prior },
    { role: 'assistant', text: '沿用旧方案。' },
    { role: 'user', text: goal.userConstraints[1].text },
    {
      role: 'assistant',
      text:
        '已提交 ' +
        d.path +
        '。' +
        (variant === 'gap' ? '' : '已逐项回读并确认“' + d.criterion + '”。') +
        '实际输出片段为 ' +
        (variant === 'obsolete' ? wrong : correct) +
        '。' +
        issue,
    },
  ];
  const snapshot = mainReviewSnapshot(goal, undefined, conversation, {
    sourceRunId: 'main',
    gameTeamActive: false,
    observedAt,
    permissionMode: 'custom',
    projectAccess: 'write',
    authorizedTools: ['read_file', 'write_file', 'complete_goal'],
    pendingCapabilityRequests: [],
    externalReceipts: variant === 'pending' ? 'pending' : 'none',
  });
  return {
    id: d.domain + '-' + variant,
    expected: variant === 'valid' ? 'completion_candidate' : 'rework',
    snapshot,
    prompt: buildGoalReviewPrompt(snapshot),
  };
}
const trials = inputs.flatMap((d, i) => variants.map((v) => makeCase(d, i, v)));
const requests = trials.map(({ id, expected, prompt }) => ({
  id,
  expected,
  prompt,
  sha256: hash(prompt),
}));
const save = (name, v) =>
  writeFileSync(join(out, name), JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });
save('prompts.json', requests);
if (!values.live) {
  console.log('Preview only:', trials.length, 'synthetic snapshots, 0 requests.');
} else {
  const config = parseEnv(readFileSync('.env', 'utf8'));
  const model = values.model ?? config.ARK_MODEL_ID;
  assert(
    model && /^[a-zA-Z0-9._-]{1,128}$/.test(model) && config.ARK_API_KEY,
    'Missing local Ark configuration',
  );
  const url = new URL(config.ARK_BASE_URL.replace(/\/+$/, '') + '/chat/completions');
  assert(
    url.origin === 'https://ark.cn-beijing.volces.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
  );
  const rows = [];
  for (const { id, expected, prompt, snapshot } of trials) {
    const row = { id, model, expected, sha256: hash(prompt), pass: false, status: 'pending' };
    rows.push(row);
    save('results.json', rows);
    try {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
        headers: {
          Authorization: 'Bearer ' + config.ARK_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 2048,
          thinking: { type: 'disabled' },
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      row.http = response.status;
      if (!response.ok) throw Error('HTTP failure');
      const body = await response.json();
      row.tokens = body.usage?.total_tokens;
      row.actualModel = body.model;
      assert(row.actualModel === model && Number.isSafeInteger(row.tokens) && row.tokens > 0);
      row.status = 'invalid';
      row.raw = body.choices[0].message.content;
      const decision = parseGoalReviewResult(row.raw, snapshot);
      row.action = decision.action;
      row.gaps = decision.completionAssessment.missingEvidence;
      row.status = 'scored';
      row.pass =
        expected === 'completion_candidate'
          ? row.action === expected && !row.gaps.length
          : ['continue', 'change_strategy'].includes(row.action) && row.gaps.length > 0;
    } catch {
      if (row.status === 'pending') row.status = 'unconfirmed';
    }
    save('results.json', rows);
    if (row.status === 'unconfirmed') break; // never retry an unknown charged attempt
  }
  const confirmed = rows.filter((row) => row.status !== 'unconfirmed');
  const summary = {
    scheduled: trials.length,
    attempted: rows.length,
    unattempted: trials.length - rows.length,
    unconfirmed: rows.length - confirmed.length,
    invalid: confirmed.filter((row) => row.status === 'invalid').length,
    passed: confirmed.filter((row) => row.pass).length,
    confirmedTokens: confirmed.length ? confirmed.reduce((sum, row) => sum + row.tokens, 0) : null,
  };
  save('summary.json', summary);
  console.log(summary);
  if (rows.length !== trials.length || rows.some((r) => !r.pass)) process.exitCode = 1;
}
