import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { BrowserWindows, BuiltinBrowser } from '../apps/agent/builtin-browser.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

test(
  'visible local demo uses a real scoped worker and releases capabilities on close or cancellation',
  {
    skip: !['darwin', 'win32'].includes(process.platform),
    timeout: 75000,
  },
  async (t) => {
    const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'lm-general-browser-')));
    const root = join(dataDir, 'site');
    await mkdir(root);
    await writeFile(
      join(root, 'index.html'),
      `<title>Visible</title><button onclick="this.textContent='Paused'">Play</button>`,
    );
    const executor = new IsolatedExecutor(dataDir);
    const windows = new BrowserWindows();
    const control = new AbortController();
    const opts = {
      dataDir,
      root,
      executor,
      signal: control.signal,
      authorize: async () => {},
      stop: () => {},
      images: () => true,
      key: 'p:s',
      run: 'r',
      prompt: '在内置浏览器中实际操作给我看',
    };
    let browser = new BuiltinBrowser(windows, opts);
    t.after(async () => {
      await browser.release(false);
      await windows.close();
      await executor.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 4 });
    });
    let call = '';
    const execute = async (name: string, args: Record<string, unknown> = {}) => {
      call += 'a';
      const r = await browser
        .tools()
        .find((t) => t.name === name)!
        .execute(call, args);
      return JSON.parse((r.content[0] as { text: string }).text);
    };
    const message = (name: string) =>
      ({
        role: 'toolResult',
        toolName: name,
        toolCallId: call,
        content: [],
      }) as unknown as AgentMessage;
    assert(!browser.ready('browser_action'));
    assert.equal(await browser.finish(), 'retry');
    assert.match((await execute('browser_open', { url: 'http://localhost:3000' })).error, /path/);
    assert.match((await execute('browser_open', { path: '../index.html' })).error, /相对路径/);
    const opened = await execute('browser_open');
    assert.equal(opened.visible, true, JSON.stringify(opened));
    assert(opened.screenshot);
    assert(browser.ready('browser_action'));
    assert(!JSON.stringify(opened).includes('Play'));
    const live = browser.project([message('browser_open')], true);
    assert.match(JSON.stringify(live), /Play/);
    assert.match(JSON.stringify(live), /image\/jpeg/);
    assert.doesNotMatch(
      JSON.stringify(browser.project([message('browser_open')], false)),
      /image\/jpeg/,
    );
    assert.equal(await browser.finish(), 'retry');
    const clicked = await execute('browser_action', {
      action: 'click',
      ref: 'node-1:click',
      view: opened.view,
    });
    assert(clicked.interacted, JSON.stringify(clicked));
    assert.match(JSON.stringify(browser.project([message('browser_action')], true)), /Paused/);
    assert.equal(await browser.finish(), undefined);
    // A later acceptance check can resume the same turn. Checking visibility
    // must leave the model's current observation usable for the next input.
    const resumed = await execute('browser_action', {
      action: 'click',
      ref: 'node-1:click',
      view: clicked.view,
    });
    assert(resumed.interacted, JSON.stringify(resumed));
    assert.match(
      (await execute('browser_action', { action: 'click', ref: 'node-1:click', view: opened.view }))
        .error,
      /更新/,
    );
    assert(!browser.ready('browser_action'));
    assert((await execute('browser_observe')).visible);
    await browser.release(true);
    browser = new BuiltinBrowser(windows, { ...opts, run: 'r2' });
    assert((await execute('browser_open')).visible);
    assert.match(JSON.stringify(browser.project([message('browser_open')], false)), /Paused/);
    await writeFile(join(root, 'index.html'), '<h1>Replaced</h1>');
    assert((await execute('browser_open')).visible);
    assert.match(JSON.stringify(browser.project([message('browser_open')], false)), /Replaced/);
    assert((await execute('browser_close')).closed);
    assert(!browser.ready('browser_action'));
  },
);
