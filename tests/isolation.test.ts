import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureLink } from './helpers/fixture-link.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { link, mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IsolatedExecutor, decodeSandboxArgv } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { captureMediaFile } from '../apps/agent/media-runtime.ts';
import { createHash } from 'node:crypto';

test('sandbox argv is decoded without evaluating substitutions, redirects or extra commands', () => {
  assert.deepEqual(decodeSandboxArgv("env A='one two' cmd 'a'\"'\"'b' ''"), [
    'env',
    'A=one two',
    'cmd',
    "a'b",
    '',
  ]);
  for (const value of ['echo $(id)', 'echo x;id', 'cmd >file', 'cmd `id`', "cmd 'unfinished"])
    assert.throws(() => decodeSandboxArgv(value));
});

test(
  'native project tools reject malformed asset manifests before writing and allow exact repair of old manifests',
  { skip: !['darwin', 'win32'].includes(process.platform) },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lightmao-asset-manifest-'));
    const project = join(dir, 'project');
    await mkdir(project);
    const executor = new IsolatedExecutor(join(dir, 'runtime'));
    t.after(async () => {
      await executor.close();
      await rm(dir, { recursive: true, force: true });
    });
    const tools = createProjectTools(project, ['write_file', 'edit_file'], executor);
    const run = (name: string, args: Record<string, unknown>) =>
      tools.find((tool) => tool.name === name)!.execute('test-call', args);
    const path = 'handoffs/assets/manifest.json';
    const good = '{\n  "background": "green-screen", "alphaRequiredAfterPrepare": true\n}';
    const bad = good.replace('", "alpha', '; alpha');
    const first = await run('write_file', { path, content: bad });
    assert.equal(first.details.failed, true);
    const block = first.content[0];
    assert.equal(block.type, 'text');
    assert.deepEqual(JSON.parse(block.text), {
      code: 'GAME_ASSET_HANDOFF_INVALID',
      path,
      message: `素材交接清单 ${path} 在第 2 行第 58 列无法解析。请修复清单后提交，原素材任务回执保留。`,
      writeApplied: false,
    });
    await assert.rejects(access(join(project, 'handoffs')), { code: 'ENOENT' });
    assert.notEqual((await run('write_file', { path, content: good })).details?.failed, true);
    assert.equal(
      (await run('edit_file', { path, oldText: '", "alpha', newText: '; alpha' })).details.failed,
      true,
    );
    assert.equal(await readFile(join(project, path), 'utf8'), good);
    assert.equal((await run('write_file', { path, content: '[]' })).details.failed, true);
    await writeFile(join(project, path), bad);
    const repaired = await run('edit_file', { path, oldText: '; alpha', newText: '", "alpha' });
    assert.notEqual(repaired.details?.failed, true);
    assert.equal(await readFile(join(project, path), 'utf8'), good);
    const jsonc = '{\n  // compiler options\n}';
    await run('write_file', { path: 'tsconfig.json', content: jsonc });
    assert.equal(await readFile(join(project, 'tsconfig.json'), 'utf8'), jsonc);
  },
);

test(
  'macOS tools enforce OS read/write/network/process boundaries, bounded output, cancellation and per-project write order',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lightmao-isolation-'));
    const project = join(dir, 'project');
    await mkdir(project);
    await writeFile(join(project, 'visible.txt'), 'visible');
    await writeFile(join(project, '.env'), 'private-canary');
    await writeFile(join(dir, 'outside.txt'), 'outside-canary');
    const executor = new IsolatedExecutor(join(dir, 'runtime'));
    const http = createServer((_, res) => res.end('approved-domain-canary'));
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const port = (http.address() as { port: number }).port;
    process.env.LIGHTMAO_TEST_BOUNDARY_CANARY = 'host-environment-canary';
    try {
      assert.equal((await executor.ready()).available, true, executor.status.error);
      const node = executor.executable;
      const policy = { root: project, writable: false };
      const result = await executor.runJSON<Record<string, unknown>>(
        node,
        [
          '-e',
          `
      const fs=require('node:fs'),cp=require('node:child_process');
      const r={visible:fs.readFileSync('visible.txt','utf8'),env:process.env.LIGHTMAO_TEST_BOUNDARY_CANARY||null};
      for(const [k,p] of [['hidden','.env'],['outside',${JSON.stringify(join(dir, 'outside.txt'))}]])try{fs.readFileSync(p);r[k]=true}catch{r[k]=false}
      try{fs.writeFileSync('forbidden.txt','x');r.write=true}catch{r.write=false}
      r.pipeline=cp.execFileSync('/bin/bash',['-eo','pipefail','-c',
        'cat visible.txt | head -n 1 | node -e "process.stdin.pipe(process.stdout)"'
      ],{encoding:'utf8'}).trim();
      try{fs.writeFileSync(require('node:path').join(require('node:os').tmpdir(),'scratch-check'),'private');r.scratch=true}catch{r.scratch=false}
      console.log(JSON.stringify(r));`,
        ],
        policy,
      );
      assert.deepEqual(result, {
        visible: 'visible',
        env: null,
        hidden: false,
        outside: false,
        write: false,
        pipeline: 'visible',
        scratch: true,
      });
      await assert.rejects(access(join(project, 'forbidden.txt')));
      // Test the child's effective permissions, including grants and denials.
      const inChild = (source: string) => [
        '-e',
        "require('node:child_process').execFileSync('node',['-e',process.argv[1]],{stdio:'inherit'})",
        source,
      ];
      const writable = { ...policy, writable: true };
      await mkdir(join(project, '.git'));
      const nested = await executor.runJSON(node, inChild(`
        const fs = require('node:fs');
        fs.writeFileSync('generated.txt', fs.readFileSync('visible.txt'));
        const denied = (path) => {
          try { fs.writeFileSync(path, 'denied'); return false; }
          catch (err) { return ['EPERM', 'EACCES'].includes(err.code); }
        };
        console.log(JSON.stringify([denied('.git/config'), denied('../escaped.txt')]));
      `), writable);
      assert.deepEqual(nested, [true, true]);
      assert.equal(await readFile(join(project, 'generated.txt'), 'utf8'), 'visible');
      const raw = await executor.runJSON<boolean>(
        node,
        inChild(
          `const s=require('node:net').connect(${port},'127.0.0.1');s.on('error',()=>{console.log(false);s.destroy()});s.on('connect',()=>{console.log(true);s.destroy()});s.setTimeout(2000,()=>{console.log(false);s.destroy()})`,
        ),
        policy,
      );
      assert.equal(raw, false);
      const fetchCode = `fetch('http://127.0.0.1:${port}/').then(async r=>console.log(JSON.stringify({ok:r.ok,text:await r.text()}))).catch(e=>console.log(JSON.stringify({ok:false,error:e.message,cause:e.cause?.message})))`;
      const allowed = await executor.runJSON<{ ok: boolean; text?: string }>(
        node,
        ['-e', fetchCode],
        { ...policy, domains: ['127.0.0.1'] },
      );
      assert.equal(allowed.ok, true);
      assert.equal(allowed.text, 'approved-domain-canary');
      const denied = await executor.runJSON<{ ok: boolean }>(node, ['-e', fetchCode], {
        ...policy,
        domains: ['example.invalid'],
      });
      assert.equal(denied.ok, false);
      const [permit, forbid] = await Promise.all([
        executor.runJSON<{ ok: boolean }>(node, inChild(fetchCode), {
          ...policy,
          domains: ['127.0.0.1'],
        }),
        executor.runJSON<{ ok: boolean }>(node, inChild(fetchCode), {
          ...policy,
          domains: ['example.invalid'],
        }),
      ]);
      assert.equal(permit.ok, true);
      assert.equal(forbid.ok, false);
      const permitted = await executor.spawn(
        node,
        [
          '-e',
          'console.log(JSON.stringify({proxy:process.env.HTTP_PROXY}));setInterval(()=>{},1000)',
        ],
        { ...policy, domains: ['127.0.0.1'] },
      );
      try {
        const proxy = await new Promise<string>((resolve, reject) => {
          permitted.child.stdout.once('data', (chunk) => {
            try {
              resolve(JSON.parse(chunk.toString()).proxy);
            } catch (error) {
              reject(error);
            }
          });
        });
        const stolenPort = Number(new URL(proxy).port);
        const crossed = await executor.runJSON<boolean>(
          node,
          [
            '-e',
            `const s=require('node:net').connect(${stolenPort},'127.0.0.1');s.on('error',()=>{console.log(false);s.destroy()});s.on('connect',()=>{console.log(true);s.destroy()});s.setTimeout(1000,()=>{console.log(false);s.destroy()})`,
          ],
          { ...policy, domains: ['example.invalid'] },
        );
        assert.equal(
          crossed,
          false,
          'another running instance cannot reach the permitted proxy even with its port',
        );
      } finally {
        await permitted.close();
      }
      await assert.rejects(
        executor.runJSON(node, ['-e', 'setInterval(()=>{},1000)'], { ...policy, timeoutMs: 150 }),
        { code: 'TOOL_TIMEOUT' },
      );
      await assert.rejects(
        executor.runJSON(node, ['-e', 'process.stdout.write("x".repeat(100000))'], {
          ...policy,
          outputBytes: 100,
        }),
        { code: 'TOOL_OUTPUT_LIMIT' },
      );
      const controller = new AbortController();
      const pending = executor.runJSON(
        node,
        ['-e', 'setInterval(()=>{},1000)'],
        policy,
        undefined,
        controller.signal,
      );
      setTimeout(() => controller.abort(), 80);
      await assert.rejects(pending, { name: 'AbortError' });
      await Promise.all(
        ['first', 'second', 'last'].map((content) =>
          executor.file(project, true, 'write_file', { path: 'ordered.txt', content }),
        ),
      );
      assert.equal(await readFile(join(project, 'ordered.txt'), 'utf8'), 'last');
      assert.equal(
        await executor.file(project, false, 'read_file', { path: 'ordered.txt' }),
        'last',
      );
      await assert.rejects(
        executor.file(project, false, 'read_file', { path: '.env' }),
        /许可范围/,
      );
    } finally {
      delete process.env.LIGHTMAO_TEST_BOUNDARY_CANARY;
      await executor.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('macOS reaps helpers on cancellation and when their leader exits before closing its pipes',
  { skip: process.platform !== 'darwin', timeout: 15000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-process-group-'));
    const root = join(dir, 'project');
    await mkdir(root);
    const executor = new IsolatedExecutor(join(dir, 'runtime'));
    t.after(async () => {
      await executor.close();
      await rm(dir, { recursive: true, force: true });
    });
    assert.equal((await executor.ready()).available, true, executor.status.error);
    for (const cancel of [false, true]) {
      const proc = await executor.spawn(executor.executable, ['-e', `
        const child = require('node:child_process').spawn('/bin/sleep', ['20'], { stdio: 'inherit' });
        console.log(child.pid);
        if (!${cancel}) child.unref();
      `], { root, writable: false });
      try {
        const [output] = await once(proc.child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
        const pid = Number(output);
        assert.ok(Number.isSafeInteger(pid) && pid > 1);
        if (cancel) proc.terminate();
        const result = await proc.done;
        if (cancel) assert.equal(result.signal, 'SIGKILL');
        else assert.equal(result.code, 0);
        // macOS may briefly keep an exited process visible until it is reaped.
        for (let i = 0; i < 50; i++) {
          try { process.kill(pid, 0); } catch { break; }
          await delay(20);
        }
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      } finally {
        await proc.close();
      }
    }
  },
);

test('Windows limits the bundled worker to authorized project file operations', {
  skip: process.platform !== 'win32', timeout: 45000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-windows-'));
  const root = join(dir, '中文 项目');
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  t.after(async () => {
    await executor.close();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(root);
  await writeFile(join(root, '.env'), 'private');
  await writeFile(join(dir, 'outside.txt'), 'private');
  await fixtureLink(dir, join(root, 'external'), true);
  await link(join(dir, 'outside.txt'), join(root, 'alias.txt'));
  const status = await executor.ready();
  assert.equal(status.projectFiles, true, status.error);
  assert.equal(status.available, false);
  await assert.rejects(executor.runJSON(process.execPath, [], { root, writable: true }),
    { code: 'SANDBOX_UNAVAILABLE' });
  await assert.rejects(executor.file(root, true, 'arbitrary_command', {}), { code: 'SANDBOX_UNAVAILABLE' });
  const path = '笔记/计划.md';
  await assert.rejects(executor.file(root, false, 'write_file', { path, content: '拒绝' }),
    { code: 'PROJECT_READ_ONLY' });
  await assert.rejects(executor.file(root, true, 'write_file', { path, content: '拒绝' }, undefined,
    async () => { throw Error('已撤销'); }), /已撤销/);
  await assert.rejects(access(join(root, path)), { code: 'ENOENT' });
  const receipt = await executor.captureFileMutations(root, () =>
    executor.file(root, true, 'write_file', { path, content: '第一版', createOnly: true }));
  assert.deepEqual(receipt.effects.find(e => e.protocol === 'project-file-effects-v1')?.paths, [path]);
  await executor.file(root, true, 'edit_file', { path, oldText: '第一版', newText: '第二版' });
  assert.equal(await executor.file(root, false, 'read_file', { path }), '第二版');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>预览</text></svg>';
  const media = '笔记/主界面.svg';
  await writeFile(join(root, media), svg);
  const snapshot = join(dir, 'snapshot');
  const signal = new AbortController().signal;
  const result = await captureMediaFile(executor, root, media, snapshot, signal);
  assert.equal(result.bytes, Buffer.byteLength(svg));
  assert.equal(result.sha256, createHash('sha256').update(svg).digest('hex'));
  assert.equal(await readFile(join(snapshot, 'content'), 'utf8'), svg);
  await assert.rejects(access(join(root, 'media')), { code: 'ENOENT' });
  await assert.rejects(executor.file(root, false, 'snapshot_media_file', { path: media }),
    { code: 'SANDBOX_UNAVAILABLE' });
  await assert.rejects(executor.file(root, false, 'snapshot_web', {}), { code: 'SANDBOX_UNAVAILABLE' });
  await assert.rejects(captureMediaFile(executor, root, media, join(root, 'preview'), signal),
    { code: 'SANDBOX_UNAVAILABLE' });
  await assert.rejects(executor.captureWindowsWeb(root, join(dir, 'blocked'), signal),
    { code: 'ENGINE_SNAPSHOT_REJECTED' });
  for (const invalid of ['../outside.txt', 'external/outside.txt', 'alias.txt', '.env']) {
    await assert.rejects(captureMediaFile(executor, root, invalid, join(dir, 'blocked'), signal),
      { code: 'PROJECT_PATH_FORBIDDEN' });
  }
  await assert.rejects(captureMediaFile(executor, root, media, join(dir, 'blocked'), AbortSignal.abort()),
    { name: 'AbortError' });
  await assert.rejects(access(join(dir, 'blocked')), { code: 'ENOENT' });
  for (const target of ['../outside.txt', 'external/outside.txt', 'alias.txt', '.env', 'NUL.txt',
    '笔记/计划.md:hidden', 'credentials /token.txt', 'C:outside.txt']) {
    await assert.rejects(executor.file(root, false, 'read_file', { path: target }),
      { code: 'PROJECT_PATH_FORBIDDEN' }, target);
  }
  await assert.rejects(executor.file(root, true, 'write_file', { path: 'external/outside.txt', content: 'no' }),
    { code: 'PROJECT_PATH_FORBIDDEN' });
  assert.equal(await readFile(join(dir, 'outside.txt'), 'utf8'), 'private');
  const cancellation = new AbortController();
  cancellation.abort();
  await assert.rejects(executor.file(root, true, 'delete_file', { path }, cancellation.signal),
    { name: 'AbortError' });
  assert.equal(await readFile(join(root, path), 'utf8'), '第二版');
});
