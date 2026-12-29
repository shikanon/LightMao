import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deliveredPage,
  browserPreference,
  browserPreferenceKey,
  projectPreviewRequest,
  webTarget,
} from '../apps/web/src/features/browser-routing.ts';

test('browser configuration defaults to the panel and isolates settings by account and chat', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const settings = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => settings.get(key) } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const shared = browserPreferenceKey('a');
  assert.equal(browserPreference(shared), 'panel');
  settings.set(shared, 'system');
  assert.equal(browserPreference(shared), 'system');
  assert.equal(browserPreference(browserPreferenceKey('a', 'isolated')), 'panel');
  assert.equal(browserPreference(browserPreferenceKey('b')), 'panel');
  settings.set(shared, 'unknown');
  assert.equal(browserPreference(shared), 'panel');
});
test('only completed HTML output automatically opens, preferring the main entry', () => {
  const results = {
    issues: [],
    files: ['README.md', 'docs/test.html', 'index.html'].map((path) => ({ path, captured: true })),
  };
  assert.equal(deliveredPage({ status: 'completed', results }), 'index.html');
  assert.equal(deliveredPage({ status: 'failed', results }), undefined);
  assert.equal(deliveredPage({ status: 'running', results }), undefined);
  assert.equal(deliveredPage({ status: 'completed' }), undefined);
  assert.equal(
    deliveredPage({
      status: 'completed',
      results: { ...results, files: results.files.slice(0, 1) },
    }),
    undefined,
  );
});
test('web links reject other protocols and credentials and external previews preserve file scope', () => {
  for (const bad of [
    'file:///foo.html',
    'javascript:alert(1)',
    'https://user@example.com',
    'http://',
    '//example.com',
  ])
    assert.equal(webTarget(bad), undefined);
  assert.equal(webTarget('https://example.com'), 'https://example.com/');
  const entry = '导航.html';
  assert.deepEqual(projectPreviewRequest(entry, 's', true, 'v'), { entry, sessionId: 's' });
  assert.deepEqual(projectPreviewRequest(entry, 's', false, 'v'), {
    entry,
    resultSessionId: 's',
    resultRunId: 'v',
  });
  assert.deepEqual(projectPreviewRequest(entry, 's', false, null), { entry });
});

test('desktop replies are scoped to one tab and a closed tab cancels pending work', async () => {
  const { panelBrowsers } = await import('../apps/agent/panel-browser.ts');
  const sent: { browser: string; token: string; id: number }[] = [];
  let receive!: (event: { data: unknown }) => void;
  const open = panelBrowsers({
    on: (_event, cb) => {
      receive = cb;
    },
    postMessage: (message) => sent.push(message as (typeof sent)[number]),
  });
  const target = { owner: 'owner', project: 'project', session: 'chat', run: 'run' };
  const first = open(target),
    second = open(target);
  const a = first.browserVisible(),
    b = second.browserVisible();
  assert.notEqual(sent[0].token, sent[1].token);
  receive({ data: { ...sent[1], browser: 'reply', ok: true, result: true } });
  assert.equal(await b, true);
  receive({ data: { browser: 'closed', token: sent[0].token } });
  await assert.rejects(a, { message: /已关闭/, outcome: 'unknown' });
  await first.done;
  second.detach!();
  assert.equal(sent.at(-1)?.browser, 'detach');
  await assert.rejects(second.browserVisible(), {
    message: /已关闭/,
    browserFailure: { reason: 'window-closed', stage: 'rpc-dispatch' },
    outcome: 'not_executed',
  });
  assert.equal(sent.length, 3);
});
