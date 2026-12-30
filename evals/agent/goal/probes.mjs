// Supplemental paraphrases. Keep them out of the mechanism suite and its pass threshold.
import { goalRequestIntent } from '../../../apps/agent/goal-request-intent.ts';
import { newVerificationRun } from '../../../scripts/verification-output.mjs';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';

const prompts = {
  query: [
    '请问，目前做到哪儿了？',
    '麻烦讲一下还有哪些工作没完成？',
    '现在进展到哪个阶段了？',
    '哪个环节还卡着？',
    '任务还剩下哪些工作？',
    '请问验收标准有哪些？',
    '目前谁在做什么呢？',
    '已经完成多少了？',
    '哪些子任务还在运行？',
    'What’s the current status?',
    'What is blocking progress?',
    'How is the goal progressing?',
  ],
  amend: [
    '目前做到哪儿了？下周的数据也一起补上。',
    '请问，验收标准有哪些？只看新版清单。',
    '哪个环节还卡着？先把文档写完。',
    '这次只处理最后一个分组。',
    '重新计算完成率。',
    'How is the goal progressing? Also update the index.',
  ],
  continue: ['继续原来任务', '恢复目标', 'Resume.'],
  cancel: ['暂停这个目标', '请停止当前运行。', 'Cancel the current task.'],
};
// Supply JSON { [prompt]: { action, quote, topic? } } recorded independently from the model.
const responses = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : {};
function classify(prompt) {
  if (!Object.hasOwn(responses, prompt)) return 'unmeasured';
  try { return goalRequestIntent(prompt, undefined, responses[prompt]).action; }
  catch { return 'invalid'; }
}
const rows = Object.entries(prompts).flatMap(([expected, items]) =>
  items.map((prompt) => ({
    prompt,
    expected,
    actual: classify(prompt),
  })),
);
const out = await newVerificationRun('goal-intent');
const csv =
  [
    ['prompt', 'expected', 'actual', 'pass'],
    ...rows.map((r) => [r.prompt, r.expected, r.actual, r.actual === 'unmeasured' ? '' : +(r.actual === r.expected)]),
  ]
    .map((row) => row.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(','))
    .join('\n') + '\n';
writeFileSync(join(out, 'probes.csv'), csv);
const measured = rows.filter(r => r.actual !== 'unmeasured');
console.log(out, measured.length ? measured.filter(r => r.expected === r.actual).length + '/' + measured.length :
  'No recorded model responses. Only the prompt set was exported.');
for (const r of measured) if (r.expected !== r.actual) console.log(r);
