import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import desktop from '../apps/desktop/proxy.cjs';

const dataDir = await mkdtemp(join(tmpdir(), 'lm-model-cache-ui-'));
const modelId = process.argv.find((arg) => arg.startsWith('--model='))?.slice('--model='.length);
const samples = [
  [768, '模型缓存：命中 768 / 1,000 输入 Token'],
  [0, '模型缓存：未命中（0 / 1,000 输入 Token）'],
  [undefined, '模型缓存：厂商未返回命中用量'],
];
let calls = 0;
const upstream = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (
    !body.stream_options?.include_usage ||
    (modelId && body.model !== modelId) ||
    calls >= samples.length
  ) {
    res.writeHead(400).end();
    return;
  }
  const [cached] = samples[calls++];
  const frame = (delta, finish_reason) =>
    `data: ${JSON.stringify({
      id: 'cache-ui-' + calls,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(frame({ role: 'assistant', content: `回执已返回 ${calls}` }, null));
  res.write(frame({}, 'stop'));
  res.end(
    `data: ${JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 40,
        total_tokens: 1040,
        ...(cached !== undefined && { prompt_tokens_details: { cached_tokens: cached } }),
      },
    })}\n\ndata: [DONE]\n\n`,
  );
});
let api, local, proxy, browser;
try {
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
  api = await createApi({
    dataDir: join(dataDir, 'api'),
    demo: true,
    arkKey: 'model-cache-ui-fixture',
    arkBase: `http://127.0.0.1:${upstream.address().port}`,
  });
  const apiBase = await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: join(dataDir, 'agent'), apiUrl: apiBase });
  const agentBase = await local.app.listen({ host: '127.0.0.1', port: 0 });
  proxy = desktop.createDesktopServer({ webRoot: resolve('dist/web'), apiBase, agentBase });
  await once(proxy.listen(0, '127.0.0.1'), 'listening');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10000);
  await page.goto(`http://127.0.0.1:${proxy.address().port}/`);
  await page.locator('button.new-chat').click();
  if (modelId) {
    await page.getByRole('button', { name: /^选择模型/ }).click();
    const model = page.locator('.model-choice');
    if (await model.isVisible()) await model.click();
    const option = page.getByRole('option').and(page.locator('[value="fixed:' + modelId + '"]'));
    const label = await option.innerText();
    await option.click();
    await page.locator('.model-trigger').getByText(label, { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.model-picker').waitFor({ state: 'hidden' });
  }
  for (const [index, [, label]] of samples.entries()) {
    await page
      .getByRole('textbox', { name: '发送消息', exact: true })
      .fill(`请回复收到 ${index + 1}`);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page
      .locator('.message.assistant')
      .getByText(`回执已返回 ${index + 1}`)
      .waitFor();
    await page.getByRole('button', { name: '停止运行', exact: true }).waitFor({ state: 'hidden' });
    const trace = page.getByRole('region', { name: '执行记录', exact: true }).last();
    await trace.locator('.execution-toggle').click();
    assert.equal(await trace.getByText(label, { exact: true }).isVisible(), false);
    await trace.locator('.trace-notes summary').click();
    await trace.getByText(label, { exact: true }).waitFor();
  }
  assert.equal(calls, 3);
  console.log('Workbench shows a reported hit, an explicit miss, and missing cache usage.');
} finally {
  await browser?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  await api?.app.close();
  upstream.closeAllConnections();
  await new Promise((done) => upstream.close(done));
  await rm(dataDir, { recursive: true, force: true });
}
