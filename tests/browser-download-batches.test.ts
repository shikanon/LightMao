import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Download, Page } from 'playwright-core';
import { BrowserPage } from '../apps/agent/computer/browser.ts';
import { DownloadBatches } from '../apps/desktop/browser-downloads.mjs';

const site = 'https://export.example';
const signal = new AbortController().signal;
function fixture() {
  const clicks: string[] = [];
  const cancelled: string[] = [];
  const page = Object.assign(new EventEmitter(), {
    url: () => site,
    isClosed: () => false,
    locator(selector: string) {
      const ref = selector.split('=')[1];
      return {
        count: async () => 1,
        evaluate: async () => ({ href: site + '/' + ref, name: ref + '.csv' }),
        click: async () => { clicks.push(ref); },
      };
    },
  });
  const target = new BrowserPage(page as unknown as Page, site, async () => {}, true);
  const arrive = (ref: string) => {
    const download = {
      url: () => site + '/' + ref,
      suggestedFilename: () => ref + '.csv',
      cancel: async () => { cancelled.push(ref); },
      delete: async () => { cancelled.push(ref); },
    } as Download;
    page.emit('download', download);
    return download;
  };
  return { target, clicks, cancelled, arrive };
}

test('a bounded observation wait never expires or cancels a delayed batch', async t => {
  let now = 1;
  t.mock.method(Date, 'now', () => now);
  const { target, clicks, cancelled, arrive } = fixture();
  await assert.rejects(target.download('e1', signal, undefined, {
    expectedDownloads: 2, downloadWaitMs: 0,
  }), { code: 'DOWNLOAD_PENDING' });
  const batch = target.downloadStatus()!.batch;
  const first = arrive('e1');
  assert.equal(await target.takeDownload(signal, 0), first);
  assert.equal(target.downloadStatus()?.missing, 1);
  now += 121_000;
  await assert.rejects(target.download('e1', signal, undefined, { downloadWaitMs: 0 }),
    { code: 'DOWNLOAD_PENDING' });
  assert.deepEqual(clicks, ['e1']);
  assert.equal(target.downloading, true);
  await target.act({ action: 'click', ref: 'e3' }, signal);
  const requested = target.takeDownload(signal, 50);
  const last = arrive('second');
  assert.equal(await requested, last);
  assert.equal(target.downloadIdentity(last)?.batch, batch);
  assert.deepEqual(target.downloadStatus(), { batch, expected: 2, missing: 0, queued: 0 });
  assert.deepEqual(cancelled, []);
});

test('simultaneous exports are identified by link even when their files arrive in reverse order', async () => {
  const { target, arrive, cancelled } = fixture();
  for (const ref of ['e1','e2']) {
    await assert.rejects(target.download(ref, signal, undefined, { downloadWaitMs: 0 }),
      { code: 'DOWNLOAD_PENDING' });
  }
  const [first, second] = target.downloadBatches();
  const b = arrive('e2');
  assert.equal(target.downloadIdentity(b)?.batch, second.batch);
  assert.equal(await target.takeDownload(signal, 0), b);
  assert.deepEqual(target.downloadBatches().map(job => job.missing), [1, 0]);
  const a = arrive('e1');
  assert.equal(await target.takeDownload(signal, 0), a);
  assert.equal(target.downloadIdentity(a)?.batch, first.batch);
  assert.deepEqual(target.downloadBatches().map(job => job.missing), [0, 0]);
  assert.deepEqual(cancelled, []);
});

test('panel correlates redirects and popups while ambiguous files remain unassigned', t => {
  let now = 1;
  t.mock.method(Date, 'now', () => now);
  const batches = new DownloadBatches();
  const page = {}, popup = {}, other = {};
  const parent = batches.start(page, 2, { href: site + '/request' });
  const otherJob = batches.start(other, 1);
  now += 121_000;
  assert.equal(batches.receive(popup, [site + '/request', site + '/redirect'], 'a', page).batch, parent);
  const child = batches.start(popup, 1, { href: site + '/second', name: 'b.csv' });
  assert.equal(batches.receive(popup, [site + '/cdn'], 'b.csv', page).batch, child);
  assert.equal(batches.receive(other, [], 'c').batch, otherJob);
  const additional = batches.start(page, 1);
  const result = batches.receive(page, [], 'unnamed');
  assert.deepEqual(result.candidateBatches, [parent, additional]);
  assert.deepEqual(batches.status().map(job => job.missing), [1, 0, 0, 1]);
  assert(batches.status().every(job => !job.expired));
  assert(!JSON.stringify(batches.status()).includes(site));
});
