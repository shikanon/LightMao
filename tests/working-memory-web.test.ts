import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BrowserWindows, BuiltinBrowser } from '../apps/agent/builtin-browser.ts';
import { ComputerSession } from '../apps/agent/computer/tools.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createWebGuidanceTools } from '../apps/agent/web-guidance-tools.ts';
import { invalidatesBrowser, webObservation } from '../apps/agent/working-memory-web.ts';

const result = (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const source = {
  protocol: 'lightmao-modern-web-guidance-v1',
  manifestSha256: 'a'.repeat(64),
  mode: 'official-offline-cli',
  grantsPermissions: false,
};

test('guide searches bind the exact question, answer and release without exposing research content', () => {
  const query = 'sensitive question';
  const guides = [{ id: 'responsive-design', description: 'sensitive answer' }];
  const args = { query };
  const search = (patch = {}) =>
    webObservation({
      name: 'search_web_guidance',
      args,
      result: result({ source, query, guides, ...patch }),
    });
  const base = search();
  assert.equal(base?.kind, 'web');
  assert(!JSON.stringify(base).includes('sensitive'));
  assert.deepEqual(base, search());
  assert.notEqual(base?.version, search({ guides: [] })?.version);
  assert.notEqual(
    base?.version,
    search({ source: { ...source, manifestSha256: 'b'.repeat(64) } })?.version,
  );
  assert.equal(search({ query: 'different' }), undefined);
  assert.equal(search({ guides: [null] }), undefined);
  assert.equal(search({ source: { ...source, grantsPermissions: true } }), undefined);
});

test('raw guidance pages exclude refusals, mismatched hashes and misleading offsets', () => {
  const id = 'accessibility',
    sha256 = 'c'.repeat(64);
  const args = { id, offset: 4, limit: 2, expectedSha256: sha256 };
  const page = (patch = {}) =>
    webObservation({
      name: 'read_web_guidance',
      args,
      result: result({
        source,
        id,
        offset: 4,
        text: '😃',
        totalChars: 10,
        nextOffset: 6,
        sha256,
        ...patch,
      }),
    });
  assert.deepEqual(page()?.range, [4, 6, 10]);
  for (const patch of [
    { id: 'other' },
    { refused: true },
    { sha256: 'b'.repeat(64) },
    { text: 'a' },
    { nextOffset: 5 },
    { offset: 0 },
    { totalChars: 5 },
    { source: null },
  ])
    assert.equal(page(patch), undefined);
});

test('actions, waits, receipt-only views and private observations missing requested screenshots are never reusable', () => {
  const observation = {
    name: 'browser_observe',
    args: {},
    privateViewDigest: 'c'.repeat(64),
    result: result({ view: 'v4', visible: true, controls: 1, screenshot: false }),
  };
  for (const name of [
    'browser_open',
    'browser_action',
    'browser_close',
    'computer_session',
    'computer_action',
    'computer_wait',
  ]) {
    assert(invalidatesBrowser(name));
    assert.equal(webObservation({ ...observation, name }), undefined);
  }
  assert.equal(webObservation({ ...observation, args: { waitMs: 100 } }), undefined);
  assert.equal(webObservation({ ...observation, args: { screenshot: true } }), undefined);
  assert.equal(webObservation({ ...observation, privateViewDigest: undefined }), undefined);
  assert.equal(
    webObservation({
      ...observation,
      result: { ...observation.result, details: { failed: true } },
    }),
    undefined,
  );
  assert.equal(
    webObservation({ ...observation, result: result({ requiresObservation: true }) }),
    undefined,
  );
  assert.equal(webObservation(observation)?.kind, 'browser');
});

test('computer observation uses a transient content fingerprint, expires on close and respects changed pixels', async (t) => {
  let png = 'private pixels';
  const session = new ComputerSession({
    run: 'test',
    signal: new AbortController().signal,
    modelCanSee: () => true,
    validate: async () => {},
    stop: () => {},
    host: {
      platform: { nativeWindows: false, browsers: ['chrome'] },
      ask: async () => true,
      chooseFile: async () => undefined,
      preview: async () => ({ data: 'preview', width: 100, height: 100 }),
      end: () => {},
    },
    web: async () => ({
      label: 'private site',
      snapshot: async () => ({ tree: 'private tree', identity: 'unique', refs: new Map() }),
      act: async () => {},
      close: async () => {},
      capture: async () => ({ png: Buffer.from(png), width: 100, height: 100 }),
    }),
  });
  t.after(() => session.close());
  const tools = session.tools();
  await tools
    .find((t) => t.name === 'computer_session')!
    .execute('open', { action: 'open', url: 'https://example.org' });
  const name = 'computer_observe',
    args = { screenshot: true };
  const observe = async (id: string) => {
    const result = await tools.find((t) => t.name === name)!.execute(id, args);
    const privateViewDigest = session.workingMemoryVersion(id);
    assert(privateViewDigest);
    assert(!JSON.stringify(result).includes(privateViewDigest));
    const observation = webObservation({ name, args, result, privateViewDigest });
    assert(observation);
    assert(!JSON.stringify([result, observation]).includes('private'));
    return observation;
  };
  const first = await observe('first');
  assert.deepEqual(first, await observe('second'));
  assert.equal(session.workingMemoryVersion('first'), undefined);
  png = 'other';
  assert.notEqual(first.version, (await observe('third')).version);
  await session.close();
  assert.equal(session.workingMemoryVersion('third'), undefined);
});

test(
  'real built-in observations detect an equal-sized text change despite rotating view IDs',
  {
    skip: !['darwin', 'win32'].includes(process.platform),
    timeout: 60000,
  },
  async (t) => {
    const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'lm-working-memory-web-')));
    const root = join(dataDir, 'site');
    await mkdir(root);
    await writeFile(
      join(root, 'index.html'),
      '<title>Private</title><button onclick="this.textContent=\'Stop\'">Play</button>',
    );
    const executor = new IsolatedExecutor(dataDir),
      windows = new BrowserWindows();
    const browser = new BuiltinBrowser(windows, {
      root,
      dataDir,
      executor,
      key: 'test',
      run: 'test',
      prompt: '在内置浏览器中打开',
      signal: new AbortController().signal,
      authorize: async () => {},
      stop: () => {},
      images: () => false,
    });
    t.after(async () => {
      await browser.release(false);
      await windows.close();
      await executor.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 4 });
    });
    const call = (name: string, id: string, args: Record<string, unknown> = {}) =>
      browser
        .tools()
        .find((tool) => tool.name === name)!
        .execute(id, args);
    await call('browser_open', 'open');
    const name = 'browser_observe';
    const observe = async (id: string) => {
      const result = await call(name, id);
      const privateViewDigest = browser.workingMemoryVersion(id);
      assert(privateViewDigest);
      const observation = webObservation({ name, args: {}, result, privateViewDigest });
      assert(observation);
      assert(!/Private|Play|Stop/.test(JSON.stringify([result, observation])));
      const part = result.content[0];
      assert.equal(part.type, 'text');
      return { observation, view: JSON.parse(part.text).view };
    };
    const first = await observe('first'),
      next = await observe('next');
    assert.notEqual(first.view, next.view);
    assert.deepEqual(first.observation, next.observation);
    assert.equal(browser.workingMemoryVersion('first'), undefined);
    await call('browser_action', 'click', {
      view: next.view,
      action: 'click',
      ref: 'node-1:click',
    });
    const changed = await observe('changed');
    assert.notEqual(changed.observation.version, first.observation.version);
    await call('browser_close', 'close');
    assert.equal(browser.workingMemoryVersion('changed'), undefined);
  },
);

test(
  'native pinned guidance produces versioned search and paged observations',
  {
    skip: process.platform !== 'darwin',
    timeout: 30000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-working-memory-guide-'));
    const executor = new IsolatedExecutor(dir);
    t.after(async () => {
      await executor.close();
      await rm(dir, { recursive: true, force: true });
    });
    const tools = createWebGuidanceTools({
      executor,
      allowed: ['search_web_guidance', 'read_web_guidance'],
      authorize: async () => {},
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await tools.find((t) => t.name === name)!.execute('call', args);
      return webObservation({ name, args, result });
    };
    assert.equal(
      (await call('search_web_guidance', { query: 'resize canvas pixels' }))?.kind,
      'web',
    );
    const id = 'accessibility';
    const first = await call('read_web_guidance', { id });
    const next = await call('read_web_guidance', { id, offset: 2400 });
    assert(first?.range && next?.range);
    assert.deepEqual(first.range.slice(0, 2), [0, 2400]);
    assert.deepEqual(next.range.slice(0, 2), [2400, 4800]);
    assert.equal(first.key, next.key);
    assert.equal(first.version, next.version);
    assert.equal(
      await call('read_web_guidance', { id: 'interactive-content-in-3d-scenes' }),
      undefined,
    );
  },
);
