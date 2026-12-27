import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deliveredPage,
  previewMode,
  projectPreviewRequest,
  webTarget,
  userTask,
} from '../apps/web/src/features/browser-routing.ts';
import type { ChatMessage } from '../packages/shared/types.ts';

test('only an explicit user request overrides the selected default for the current task', () => {
  assert.equal(previewMode('panel', '参考链接'), 'panel');
  assert.equal(previewMode('system', '预览 index.html'), 'system');
  assert.equal(previewMode('system', '使用内置浏览器预览 index.html'), 'panel');
  assert.equal(previewMode('system', '使用 browser use 打开 index.html'), 'panel');
  assert.equal(previewMode('system', '不要用 browser use 打开网页'), 'system');
  assert.equal(previewMode('system', '如何用 browser use 打开网页？'), 'system');
  assert.equal(previewMode('system', '使用 computer use 打开网页'), 'system');
  assert.equal(previewMode('system', '不要使用内置浏览器预览'), 'system');
  assert.equal(previewMode('system', '如何使用内置浏览器预览？'), 'system');
  const messages = [
    { role: 'user', text: '使用内置浏览器打开网页' },
    { role: 'assistant', text: '已完成' },
  ] as ChatMessage[];
  assert.equal(previewMode('system', userTask(messages)!.text), 'panel');
  messages.push({ role: 'user', text: '列出参考资料' } as ChatMessage);
  assert.equal(previewMode('system', userTask(messages)!.text), 'system');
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
  await assert.rejects(a, /已关闭/);
  await first.done;
  second.detach!();
  assert.equal(sent.at(-1)?.browser, 'detach');
  await assert.rejects(second.browserVisible(), /已关闭/);
});
