import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile, mkdir, rm, realpath, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createGeneralVerificationTool,
  type ProjectVerification,
} from '../apps/agent/general-verification.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';

const native = { skip: process.platform !== 'darwin', timeout: 90_000 };
async function setup(prompt = '请运行 npm test 和 npm run build') {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'verify-project-')));
  const root = join(base, 'work');
  await mkdir(root);
  const executor = new IsolatedExecutor(base);
  const write = (path: string, text: string) => writeFile(join(root, path), text);
  const tool = createGeneralVerificationTool({
    root,
    executor,
    authorize: async () => {},
    prompt,
    commands: () => ['npm test', 'npm run build'],
  });
  const check = async (
    kind: 'static' | 'test' | 'build',
    expectedSourceSha256?: string,
    signal?: AbortSignal,
  ): Promise<ProjectVerification> => {
    const response = await tool.execute('tool-id', { check: kind, expectedSourceSha256 }, signal);
    const result = response.details.verification;
    assert.equal(result.grantsAcceptance, false);
    assert.equal(response.isError, result.status !== 'passed');
    return result;
  };
  return {
    root,
    write,
    check,
    base,
    executor,
    close: async () => {
      await executor.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

test(
  'static syntax validation reports bounded issues without evaluating project code',
  native,
  async () => {
    const { write, check, base, close } = await setup();
    try {
      await write('source.ts', 'const x: number = ;');
      await write('app.css', 'body {');
      await write('index.html', '<script type="module">const x = ;</script>');
      await write('a.json', '{');
      await write('illegal.js', 'const cost:number=3;');
      await write('app.js', 'throw Error("canary-content");');
      const result = await check('static');
      assert.equal(result.status, 'failed', JSON.stringify(result));
      assert.equal(result.failures, 5);
      assert.equal(result.checked, 6);
      assert.equal(result.diagnostics?.find((d) => d.path === 'illegal.js')?.code, 'TS8010');
      assert.equal(result.diagnostics?.find((d) => d.path === 'index.html')?.line, 1);
      assert.doesNotMatch(JSON.stringify(result), /canary-content/);
      assert(!(await readdir(base)).some((n) => n.startsWith('verification-')));
    } finally {
      await close();
    }
  },
);

test(
  'actual Node tests, exit status and isolated build are bound to one source version',
  native,
  async () => {
    const { root, write, check, close } = await setup();
    try {
      await write(
        'package.json',
        JSON.stringify({ scripts: { test: 'node --test', build: 'node build.cjs' } }),
      );
      await write(
        'build.cjs',
        `require('node:fs').writeFileSync('source.js', 'changed');console.log('NEVER_PUBLISH');`,
      );
      await write('source.js', 'module.exports=42;');
      await write('.env', 'hidden');
      await write('private-key.json', '{}');
      await write(
        'math.test.cjs',
        `
      const t=require('node:test'), assert=require('node:assert/strict'),fs=require('node:fs');
      t('boundaries',()=>{
        assert.equal(require('./source.js'),42);
        assert.equal(fs.existsSync('.env'),false);
        assert.equal(fs.existsSync('private-key.json'),false);
        assert.equal(process.env.SECRET_CANARY,undefined);
        assert.throws(()=>fs.readFileSync(${JSON.stringify(join(root, 'source.js'))}));
        assert.throws(()=>fs.writeFileSync(${JSON.stringify(join(root, 'source.js'))},'bad'));
        const child=require('node:child_process').execFileSync('node',['-e',
          "const fs=require('node:fs');require('node:assert').throws(()=>fs.readFileSync(process.argv[1]));console.log(require('./source.js'))",
          ${JSON.stringify(join(root, 'source.js'))}
        ],{encoding:'utf8'});
        assert.equal(child.trim(),'42');
      });`,
      );
      process.env.SECRET_CANARY = 'test-sentinel';
      const result = await check('static');
      assert.equal(result.status, 'passed', JSON.stringify(result));
      assert.equal((await check('test')).status, 'stale');
      const testResult = await check('test', result.sourceSha256);
      assert.equal(testResult.status, 'passed', JSON.stringify(testResult));
      const built = await check('build', result.sourceSha256);
      assert.equal(built.status, 'passed', JSON.stringify(built));
      assert.doesNotMatch(JSON.stringify(built), /NEVER_PUBLISH/);
      assert.equal(await readFile(join(root, 'source.js'), 'utf8'), 'module.exports=42;');
      await write('source.js', 'module.exports=41;');
      assert.equal((await check('test', result.sourceSha256)).status, 'stale');
      const changed = await check('static');
      const failed = await check('test', changed.sourceSha256);
      assert.equal(failed.status, 'failed', JSON.stringify(failed));
      assert.equal(failed.resultCode, 'ERR_ASSERTION');
      await rm(join(root, 'math.test.cjs'));
      const empty = await check('test', (await check('static')).sourceSha256);
      assert.equal(empty.status, 'unavailable', JSON.stringify(empty));
    } finally {
      delete process.env.SECRET_CANARY;
      await close();
    }
  },
);

test(
  'chained package scripts require a successful predecessor on the current source version',
  native,
  async () => {
    const { write, check, close } = await setup('运行 npm test && npm run build');
    try {
      await write(
        'package.json',
        JSON.stringify({ scripts: { test: 'node run.js', build: 'node build.js' } }),
      );
      await write('run.js', 'process.exitCode=1;');
      await write('build.js', 'process.exitCode=0;');
      const first = (await check('static')).sourceSha256;
      const early = await check('build', first);
      assert.equal(early.status, 'stale');
      assert.equal(early.exitCode, undefined);
      assert.equal((await check('test', first)).status, 'failed');
      assert.equal((await check('build', first)).status, 'stale');
      await write('run.js', 'process.exitCode=0;');
      const next = (await check('static')).sourceSha256;
      assert.equal((await check('test', next)).status, 'passed');
      assert.equal((await check('build', next)).status, 'passed');
      await write('run.js', 'process.exitCode=2;');
      assert.equal((await check('build', (await check('static')).sourceSha256)).status, 'stale');
    } finally {
      await close();
    }
  },
);

test(
  'isolated TypeScript compiler catches type errors while syntax stays valid',
  native,
  async () => {
    const { write, check, close } = await setup();
    try {
      await write('package.json', JSON.stringify({ scripts: { build: 'tsc --noEmit' } }));
      await write('tsconfig.json', '{"compilerOptions":{"strict":true},"include":["app.ts"]}');
      await write('app.ts', 'const age:number = "text";');
      const invalid = await check('build', (await check('static')).sourceSha256);
      assert.equal(invalid.status, 'failed', JSON.stringify(invalid));
      assert.equal(invalid.resultCode, 'TS2322', JSON.stringify(invalid));
      assert.equal(invalid.diagnostics?.[0].path, 'app.ts');
      assert.equal(invalid.diagnostics?.[0].line, 1);
      await write('app.ts', 'const age:number = 1;');
      const valid = await check('build', (await check('static')).sourceSha256);
      assert.equal(valid.status, 'passed', JSON.stringify(valid));
    } finally {
      await close();
    }
  },
);

test(
  'unsupported scripts, likely credentials and unbounded output never yield a successful receipt',
  native,
  async () => {
    const { write, check, base, close } = await setup();
    try {
      await write(
        'package.json',
        JSON.stringify({ scripts: { test: 'node run.js && node run.js', build: 'node run.js' } }),
      );
      await write('run.js', 'process.stdout.write("x".repeat(300*1024));');
      const script = (await check('static')).sourceSha256;
      assert.equal((await check('test', script)).status, 'unavailable');
      const over = await check('build', script);
      assert.equal(over.status, 'unavailable');
      assert.match(over.reason, /输出限额/);
      await write('settings.json', JSON.stringify({ password: 'fake-fixture-demo' }));
      const guarded = await check('build', (await check('static')).sourceSha256);
      assert.equal(guarded.status, 'unavailable');
      assert.match(guarded.reason, /敏感值/);
      assert.doesNotMatch(JSON.stringify(guarded), /fake-fixture-demo/);
      await write('settings.json', '{}');
      await write('config.js', 'const refreshToken = `fake-fixture-demo`;');
      const embedded = await check('build', (await check('static')).sourceSha256);
      assert.equal(embedded.status, 'unavailable');
      assert.match(embedded.reason, /敏感值/);
      await write('config.js', '');
      await write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
      await write('good.test.js', "require('node:test')('good',()=>{});");
      await write('auth.test.js', "throw Error('omitted');");
      const incomplete = await check('test', (await check('static')).sourceSha256);
      assert.equal(incomplete.status, 'unavailable');
      assert.match(incomplete.reason, /部分测试文件已排除/);
      assert(!(await readdir(base)).some((n) => n.startsWith('verification-')));
    } finally {
      await close();
    }
  },
);

test(
  'isolated results are discarded on authorization revocation and changed live files',
  native,
  async () => {
    const { write, executor, base, root, close } = await setup();
    try {
      await write('a.js', 'const a=42');
      for (const failure of ['revoked', 'changed']) {
        let checks = 0;
        const tool = createGeneralVerificationTool({
          executor,
          root,
          prompt: '核对项目语法',
          authorize: async () => {
            if (++checks !== 3) return;
            if (failure === 'revoked') throw Error('authorization revoked');
            await write('a.js', 'const a=0');
          },
        });
        const result = await tool.execute('verify', { check: 'static' });
        assert.equal(
          result.details.verification.status,
          failure === 'revoked' ? 'unavailable' : 'stale',
        );
        assert.equal(result.details.verification.diagnostics, undefined);
        assert(!(await readdir(base)).some((n) => n.startsWith('verification-')));
      }
    } finally {
      await close();
    }
  },
);

test(
  'automatic syntax checks stay focused on edited sources, manual checks retain the full scope',
  native,
  async () => {
    const { write, executor, root, close } = await setup();
    try {
      await write('unrelated.js', 'const x=;');
      await write('modified.js', 'const x=1;');
      const modified = ['modified.js'];
      const tool = createGeneralVerificationTool({
        root,
        executor,
        prompt: '修复脚本',
        authorize: async () => {},
        modifiedPaths: () => modified,
      });
      const run = async (id: string) =>
        (await tool.execute(id, { check: 'static' })).details.verification;
      const scoped = await run('local-syntax-check');
      assert.equal(scoped.status, 'passed');
      assert.equal(scoped.checked, 1);
      assert.equal(scoped.excluded, 1);
      const all = await run('manual-call');
      assert.equal(all.status, 'failed');
      assert.equal(all.checked, 2);
      assert.equal(all.sourceSha256, scoped.sourceSha256);
      modified.push('missing.js');
      assert.equal((await run('local-syntax-check')).status, 'stale');
    } finally {
      await close();
    }
  },
);

test(
  'an amended objective cannot reuse a previous command grant at script dispatch',
  native,
  async () => {
    const { write, executor, root, close } = await setup();
    try {
      await write('package.json', JSON.stringify({ scripts: { test: 'node run.js' } }));
      await write('run.js', 'throw Error("should not run");');
      let prompt = '运行 npm test';
      let calls = 0;
      const tool = createGeneralVerificationTool({
        root,
        executor,
        prompt: () => prompt,
        commands: () => prompt === '运行 npm test' ? ['npm test'] : [],
        authorize: async () => {
          if (++calls === 5) prompt = '不要运行 npm test';
        },
      });
      const checked = await tool.execute('inspect', { check: 'static' });
      const expectedSourceSha256 = checked.details.verification.sourceSha256;
      const result = await tool.execute('test', { check: 'test', expectedSourceSha256 });
      assert.equal(calls, 5);
      assert.equal(result.details.verification.status, 'unavailable');
      assert.equal(result.details.verification.exitCode, undefined);
      const again = await tool.execute('test', { check: 'test', expectedSourceSha256 });
      assert.match(again.details.verification.reason, /明确要求/);
    } finally {
      await close();
    }
  },
);
