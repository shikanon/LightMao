// Run with a verified private HTML fixture. No sign-in, model requests or production writes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { newVerificationRun } from '../../../scripts/verification-output.mjs';

if (!process.argv[2]) throw Error('请提供复原的《逐光》HTML 文件路径');
const html = await readFile(process.argv[2]);
const sha256 = createHash('sha256').update(html).digest('hex');
assert.equal(sha256, '7b6b460325a02cffb7fa7646f49c5d0297be07f1fc1be7da700416eb8a2c56c3',
  '文件版本不符。请勿用当前项目的同名文件替代历史版本');
const dir = await newVerificationRun('lumen-replay');
const browser = await chromium.launch({ headless: true,
  ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
const report = { sha256, browser: browser.version(), results: [] };
const url = 'https://lumen.invalid/index.html';
try {
  for (const [width, height, touch] of [[1440, 900, false], [390, 844, true]]) {
    const run = { width, height, touch, steps: [], errors: [], passed: false };
    report.results.push(run);
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch,
      isMobile: touch, serviceWorkers: 'block' });
    page.setDefaultTimeout(4500);
    page.on('pageerror', err => run.errors.push(err.message));
    await page.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
      : route.abort());
    // Observe the player's unique glow transform without changing inputs, clock or simulation.
    await page.addInitScript(() => {
      const ctx = CanvasRenderingContext2D.prototype, draw = ctx.createRadialGradient;
      ctx.createRadialGradient = function (...args) {
        if (args.join(',') === '0,0,0,0,0,90') {
          const m = this.getTransform();
          window.lumenPosition = [m.e / m.a, m.f / m.d];
        }
        return draw.apply(this, args);
      };
    });
    const press = async selector => {
      const button = page.locator(selector);
      if (touch) await button.tap();
      else await button.click();
    };
    const mode = status => page.locator('#stage[data-mode="' + status + '"]').waitFor();
    const clock = () => page.locator('#timeValue').innerText();
    const shot = step => page.screenshot({ path: join(dir, width + '-' + step + '.png') });
    try {
      await page.goto(url);
      await mode('ready');
      run.overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(run.overflow <= 1, '页面横向溢出');
      await shot('ready');
      await press('[data-action=start]');
      await mode('playing');
      await page.waitForFunction(() => Math.abs(window.lumenPosition?.[0] - 480) < 2);
      run.steps.push('start');
      await press('[data-pad-dir=right]');
      await page.waitForFunction(() => window.lumenPosition[0] > 490);
      await press('[data-pad-dir=up]');
      await page.waitForFunction(() => window.lumenPosition[1] < 290);
      run.position = await page.evaluate(() => window.lumenPosition);
      run.steps.push('right', 'up');
      await press('#touchPulseBtn');
      await page.locator('#touchPulseBtn[aria-disabled=true]').waitFor();
      run.steps.push('pulse');
      await shot('pulse');
      await press('#pauseBtn');
      await mode('paused');
      const time = await clock();
      await page.waitForTimeout(1200);
      assert.equal(await clock(), time);
      run.steps.push('pause');
      await shot('paused');
      await press('[data-action=resume]');
      await mode('playing');
      await page.waitForFunction(t => document.querySelector('#timeValue').innerText !== t, time);
      run.steps.push('resume');
      await press('#pauseBtn');
      await mode('paused');
      await press('[data-action=restart]');
      await mode('playing');
      assert.equal(await clock(), '00:45');
      assert.equal(await page.locator('#touchPulseBtn').getAttribute('aria-disabled'), 'false');
      run.steps.push('restart');
      await shot('restart');
      assert.deepEqual(run.errors, []);
      run.passed = true;
    } catch (error) {
      run.errors.push(error.message);
      await shot('failure').catch(() => {});
      process.exitCode = 1;
    } finally { await page.close(); }
  }
} finally {
  await browser.close();
  await writeFile(join(dir, 'replay.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(dir, JSON.stringify(report));
}
