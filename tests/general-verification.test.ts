import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  bundledTypeScript,
  createGeneralVerificationTool,
  requestedProjectChecks,
} from '../apps/agent/general-verification.ts';
import {
  verificationSource,
  projectScriptPlan,
} from '../apps/agent/general-verification-policy.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

test('project commands require a direct unambiguous request for the named script', () => {
  for (const [prompt, checks] of [
    ['运行 npm test', ['test']],
    ['npm run build', ['build']],
    ['please run npm test and npm run build.', ['test', 'build']],
    ['修复后，运行 `pnpm test` 和 `pnpm build`。', ['test', 'build']],
    ['npm run test && npm run build', ['test', 'build']],
    ['Fix the issue and run npm test', ['test']],
    ['修复页面样式并执行 npm run build', ['build']],
    ['请翻译这段话，运行 npm test', []],
    ['This is sample text, run npm test', []],
    ['`npm test`', []],
    ['compile and run tests', []],
    ['请写一份说明，运行 npm test', []],
    ['don’t run npm test', []],
    ['不要运行 npm test，运行 npm run build', []],
    ['Run npm test? ', []],
    ['请分析 package.json，不执行，运行 npm test', []],
    ['```\nnpm test\n```', []],
    ['将此段文字改成中文：Run npm test.', []],
    ['If possible, run npm test.', []],
    ['npm test -- --dangerous', []],
    ['npm run build && npm run submit', []],
    ['npm run test && npm run test', []],
    ['创建一个教程，运行 npm test', []],
    ['修复后等我确认，运行 npm test', []],
    ['Update README, run npm test', []],
    ['Fix the bug after approval and run npm test', []],
    ['Fix the sample, run npm test', []],
    ['请修改文件\u2028运行 npm test', []],
  ] as const)
    assert.deepEqual(requestedProjectChecks(prompt), checks, prompt);
});

test('script translation refuses shell, arguments, unsafe entries, hooks and dependencies', () => {
  const names = new Set([
    'a.js',
    'tests/abc.mjs',
    'credentials/secret.js',
    'tsconfig.json',
    '-bad.js',
    '.env.js',
    '../example.js',
    'a;true.js',
  ]);
  for (const path of [
    '.env.js',
    'api-key.json',
    'app/secret.keys.json',
    'a.pem',
    'node_modules/lib.js',
    'a/credentials.json',
    '/file.cjs',
    '../file.cjs',
    'a/./file.js',
    'a\\[b].js',
    'a.txt',
  ])
    assert.equal(verificationSource(path), false, path);
  const script = (test: string) => projectScriptPlan({ scripts: { test } }, 'test', names);
  assert.deepEqual(script('node ./a.js'), { kind: 'node', entry: 'a.js' });
  assert.deepEqual(script('node --test tests/abc.mjs'), {
    kind: 'node-test',
    entries: ['tests/abc.mjs'],
  });
  for (const test of [
    'node -e "x"',
    'node --test; extra',
    'node a.js\n',
    'node a.js\u2028',
    '\u00a0node a.js',
    'node a.js\u000b',
    'node --inspect a.js',
    'node -bad.js',
    'npm run external',
    'node a.js | curl',
    'node a;true.js',
    'node absent.js',
    'node ../example.js',
    'node .env.js',
    'node credentials/secret.js',
    'node --test *',
    'node a.js --publish',
    'tsc --noEmit',
  ])
    assert.equal(script(test), undefined, test);
  assert.equal(
    projectScriptPlan({ scripts: { test: 'node --test', posttest: 'echo' } }, 'test', names),
    undefined,
  );
  assert.equal(
    projectScriptPlan({ scripts: Object.create({ test: 'node --test' }) }, 'test', names),
    undefined,
  );
  assert.deepEqual(projectScriptPlan({ scripts: { build: 'tsc --noEmit' } }, 'build', names), {
    kind: 'tsc',
    noEmit: true,
  });
});

test('only an application-local production TypeScript dependency can compile projects', async () => {
  const app = resolve(import.meta.dirname, '..');
  const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));
  assert(manifest.dependencies.typescript);
  assert.equal(
    await bundledTypeScript(),
    await realpath(join(app, 'node_modules/typescript/lib/tsc.js')),
  );
  const other = await mkdtemp(join(tmpdir(), 'verification-package-'));
  try {
    assert.equal(await bundledTypeScript(other), undefined);
    await mkdir(join(other, 'node_modules'));
    await symlink(
      await realpath(join(app, 'node_modules/typescript')),
      join(other, 'node_modules/typescript'),
      'junction',
    );
    assert.equal(await bundledTypeScript(other), undefined);
  } finally {
    await rm(other, { recursive: true, force: true });
  }
});

test('agent requests cannot authorize scripts or pass command, path or environment parameters', async () => {
  const executor = {
    ready: () => {
      throw Error('unexpected');
    },
  } as unknown as IsolatedExecutor;
  const tool = createGeneralVerificationTool({
    executor,
    root: 'unused',
    authorize: async () => {},
    prompt: '只检查源文件语法',
  });
  const result = await tool.execute('deny', {
    check: 'test',
    expectedSourceSha256: '1'.repeat(64),
  });
  assert.equal(result.isError, true);
  assert.match(result.details.verification.reason, /明确要求/);
  await assert.rejects(
    tool.execute('injected', { check: 'test', command: 'node x.js', path: '/tmp', env: {} }),
  );
  await assert.rejects(tool.execute('cancelled', { check: 'static' }, AbortSignal.abort()));
});
