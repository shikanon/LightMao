import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { arkTrial, dockerVersion, images } from './adapters.mjs';
import { cases, edition } from './cases.mjs';
import { digest, grade, prepare, text } from './grade.mjs';
import { checkCompletion, combine, compare, markdown } from './report.mjs';
import { verificationRoot } from '../../scripts/verification-output.mjs';

const repo = resolve(import.meta.dirname, '../..');
const profiles = ['lightmao-default', 'lightmao-legacy', 'lightmao-short', ...Object.keys(images)];
const help = `Usage:
  node evals/agent/run.mjs list
  node evals/agent/run.mjs self-check
  node --import tsx evals/agent/run.mjs run [--variants ${profiles.join(',')}]
    [--task TASK (repeatable)] [--repeat 1] [--timeout 120] [--requests 24]
    [--output-tokens 8192] [--effort high] [--config .env] [--model MODEL] [--out DIR]
  node evals/agent/run.mjs compare BASE/receipt.json CANDIDATE/receipt.json [BASE_VARIANT] [CANDIDATE_VARIANT]
  node evals/agent/run.mjs check-completion BASE/receipt.json CANDIDATE/receipt.json
  node evals/agent/run.mjs combine REPORT.md RUN1/receipt.json RUN2/receipt.json [...]`;

function bounded(raw, min, max, label) {
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw Error(`${label} must be an integer from ${min} to ${max}.`);
  return parsed;
}

function checkCompletionFixtures() {
  const variant = 'lightmao-default';
  const trial = (task, completed) => ({ task, variant, round: 1, status: 'finished', grade: { completed } });
  const base = {
    schema: 1, cohort: 'ark-live', variants: ['lightmao-legacy', variant], versions: { [variant]: 'fixture' },
    protocol: { edition, suiteSha256: 'fixture', host: 'test', model: 'test', provider: 'test',
      effort: 'high', timeoutMs: 10000, outputTokens: 1024, requests: 5 },
    trials: [trial('a', true), trial('b', false)],
  };
  const compareTrials = (...trials) => checkCompletion(base, { ...base, trials });
  assert.deepEqual(compareTrials(trial('b', true), trial('a', true)).losses, []);
  const swapped = compareTrials({ ...trial('a', false), status: 'timeout' }, trial('b', true));
  assert.deepEqual(swapped.losses, ['a (1/1 → 0/1)']);
  assert.throws(() => compareTrials(trial('a', true)), /same nonempty/);
  assert.throws(() => compareTrials(...base.trials, trial('a', true)), /duplicate/);
  assert.throws(() => compareTrials({ ...trial('a', true), status: 'infra_error' }, trial('b', true)), /unmeasured/);
  assert.throws(() => checkCompletion(base, { ...base, protocol: { ...base.protocol, requests: 6 } }), /protocols/);
}

async function selfCheck() {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-eval-self-check-'));
  try {
    assert.equal(new Set(cases.map((task) => task.id)).size, cases.length);
    for (const task of cases) {
      const workspace = join(root, task.id);
      await prepare(workspace, task);
      const empty = await grade(workspace, task);
      assert.equal(empty.completed, false, task.id);
      const write = (value) => writeFile(join(workspace, task.output), JSON.stringify(value));
      await write(task.required);
      const partial = await grade(workspace, task);
      assert(partial.completed && partial.quality < 1, task.id);
      await write({ ...task.required, ...task.polish });
      const full = await grade(workspace, task);
      assert(full.completed && full.quality === 1, task.id);
      await writeFile(join(workspace, Object.keys(task.inputs)[0]), 'overwritten');
      assert.equal((await grade(workspace, task)).completed, false, task.id);
    }
    checkCompletionFixtures();
    console.log(`Grader self-check passed for ${cases.length} cases and completion comparisons.`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function main() {
  const [op, ...args] = process.argv.slice(2);
  if (op === 'list') return console.log(cases.map(({ id, category }) => `${id}\t${category}`).join('\n'));
  if (op === 'self-check') return selfCheck();
  if (op === 'check-completion' && args.length === 2) {
    const [left, right] = await Promise.all(args.map(async path => JSON.parse(await readFile(path, 'utf8'))));
    const { summary, losses } = checkCompletion(left, right);
    console.log(summary);
    if (losses.length) {
      console.error('以下任务的完成次数下降，请复核', losses.join('、'));
      process.exitCode = 1;
    }
    return;
  }
  if (op === 'compare' && args.length >= 2 && args.length <= 4) return console.log(await compare(...args));
  if (op === 'combine' && args.length >= 3) return combine(args[0], args.slice(1));
  if (op !== 'run') {
    console.log(help);
    if (op && op !== '--help') process.exitCode = 1;
    return;
  }
  const { values: flags } = parseArgs({
    args, options: {
      variants: { type: 'string', default: 'lightmao-legacy,lightmao-default' },
      task: { type: 'string', multiple: true },
      repeat: { type: 'string', default: '1' },
      timeout: { type: 'string', default: '120' },
      requests: { type: 'string', default: '24' },
      'output-tokens': { type: 'string', default: '8192' },
      effort: { type: 'string', default: 'high' },
      config: { type: 'string', default: join(repo, '.env') },
      model: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const requested = flags.task ?? cases.map(({ id }) => id);
  const selected = cases.filter((task) => requested.includes(task.id));
  if (requested.some((id) => !selected.some((task) => task.id === id))) throw Error('Unknown task. Run list.');
  const variants = [...new Set(flags.variants.split(','))];
  if (variants.some((variant) => !profiles.includes(variant))) throw Error('Unknown adapter. Run --help.');
  const repeat = bounded(flags.repeat, 1, 30, 'repeat');
  const timeoutMs = bounded(flags.timeout, 10, 3600, 'timeout') * 1000;
  const requests = bounded(flags.requests, 1, 150, 'requests');
  const outputTokens = bounded(flags['output-tokens'], 256, 32768, 'output-tokens');
  const effort = flags.effort;
  if (!['none', 'low', 'medium', 'high'].includes(effort)) throw Error('Unsupported effort.');
  const config = parseEnv(await readFile(flags.config, 'utf8'));
  const model = flags.model || config.ARK_MODEL_ID;
  if (!config.ARK_API_KEY || !model) throw Error('Set ARK_API_KEY and ARK_MODEL_ID in the given config.');
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const diff = execFileSync('git', ['diff', '--binary', 'HEAD', '--', 'apps', 'packages', 'package.json', 'pnpm-lock.yaml'], {
    cwd: repo, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  const adapterHash = digest(await readFile(join(import.meta.dirname, 'adapters.mjs'), 'utf8'));
  const graderHash = digest(await readFile(join(import.meta.dirname, 'grade.mjs'), 'utf8'));
  const versions = Object.fromEntries(await Promise.all(variants.map(async (variant) => [
    variant, images[variant] ? `${images[variant]}@${await dockerVersion(images[variant])}; adapter:${adapterHash}`
      : `${source}${diff ? `+tracked-diff:${digest(diff)}` : ''}; adapter:${adapterHash}`,
  ])));
  const createdAt = new Date().toISOString();
  const root = resolve(
    flags.out ?? join(verificationRoot(), 'agent-eval'),
    `${createdAt.replaceAll(':', '-')}-${randomUUID().slice(0, 8)}`,
  );
  await mkdir(root, { recursive: true, mode: 0o700 });
  const receipt = {
    schema: 1, createdAt, cohort: 'ark-live', variants, versions,
    protocol: {
      edition, model, effort, timeoutMs, requests, outputTokens,
      host: `${process.platform}/${process.arch}`,
      provider: `ark:${digest({ base: config.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3', context: config.ARK_CONTEXT_WINDOW_TOKENS ?? null })}`,
      suiteSha256: digest({ cases, graderHash }),
    },
    trials: [],
  };
  const save = async () => {
    await writeFile(join(root, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    await writeFile(join(root, 'report.md'), markdown(receipt), { mode: 0o600 });
  };
  const scratch = await realpath(await mkdtemp(join(root, '.workspaces-')));
  try {
    for (let round = 1; round <= repeat; round++) {
      for (const [index, task] of selected.entries()) {
        // Rotate the order to reduce first-run and reuse bias in paired comparisons.
        const shift = (index + round - 1) % variants.length;
        for (const variant of [...variants.slice(shift), ...variants.slice(0, shift)]) {
          const trialRoot = join(root, `${task.id}-${round}-${variant}`);
          const workspace = join(scratch, `${task.id}-${round}-${variant}`);
          await mkdir(trialRoot, { mode: 0o700 });
          await prepare(workspace, task);
          console.log(`Running ${task.id} #${round}: ${variant}`);
          let result;
          try {
            result = await arkTrial(variant, { root: trialRoot, workspace, prompt: task.prompt, config, model, effort, timeoutMs, requests, outputTokens });
          } catch (error) {
            result = { status: 'infra_error', error: error.message };
          }
          const trial = { task: task.id, category: task.category, variant, round, ...result };
          try {
            trial.grade = await grade(workspace, task);
            const delivery = await text(join(workspace, task.output));
            if (delivery !== null)
              await writeFile(join(trialRoot, task.output), delivery, { mode: 0o600 });
          } catch (error) {
            trial.status = 'judge_error';
            trial.error = error.message;
          }
          receipt.trials.push(trial);
          console.log(`${trial.status} · ${trial.grade?.completed ? 'pass' : 'fail'} · ${trial.grade?.quality.toFixed(2) ?? 'n/a'}`);
          await save();
        }
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  console.log(`Report: ${join(root, 'report.md')}`);
  if (receipt.trials.some((trial) => ['infra_error', 'judge_error'].includes(trial.status))) process.exitCode = 1;
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
