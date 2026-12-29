// Called by qa-browser-panel.mjs --upload. Only a loopback fixture receives files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

async function digest(stream) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

export function uploadFixture() {
  const hits = [], received = [], history = new Map();
  return {
    async serve(req, res) {
      if (req.url === '/download') {
        return res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename=qa-download.txt',
        }).end('downloaded');
      }
      if (req.url === '/result') return res.end('<html><body>popup arrived</body></html>');
      if (req.url === '/bytes' && req.method === 'POST') {
        received.push(await digest(req));
        return res.end('ok');
      }
      if (!req.url.startsWith('/select')) return res.writeHead(404).end();
      hits.push(req.url);
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`
        <title>视频上传测试</title><h1>选择视频</h1>
        <button onclick="add()">添加附件</button>
        <input id="video" hidden type="file" accept="video/*">
        <a href="/result" target="_blank">查看结果</a>
        <a href="/download" download>下载文件</a>
        <button>无选择框</button>
        <output></output>
        <script>
          function add(){
            const field = document.createElement('input');
            field.type = 'file';
            field.hidden = true;
            document.body.append(field);
            field.click();
          }
          document.addEventListener('change', async event => {
            const file = event.target.files[0];
            event.target.value = '';
            const response = await fetch('/bytes', {method:'POST', body:file});
            if (response.ok) document.querySelector('output').textContent = '已收到 ' + file.size;
          });
        </script>`);
    },
    checkModelInput(body) {
      const last = body.messages.findLast(m => m.role === 'tool');
      if (!last) return;
      const call = body.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === last.tool_call_id);
      if (!call?.function?.name.startsWith('browser_')) return;
      const text = typeof last.content === 'string' ? last.content : last.content.map(c => c.text).join('');
      history.set(call.id, { args: JSON.parse(call.function.arguments), text });
    },
    async run({ desktop, page, root, send, visible, port }) {
      const downloads = await mkdtemp(join(root, 'downloads-'));
      await desktop.evaluate(({ app }, path) => app.setPath('downloads', path), downloads);
      await writeFile(join(downloads, 'qa-download.txt'), 'keep');
      const name = '上传测试 65 MiB.mp4', video = join(root, name);
      execFileSync(resolve('dist/runtime/media', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
        ['-v','error','-f','lavfi','-i','color=size=64x64:duration=1','-an','-c:v','mpeg4',video]);
      // Extend a playable MP4 with a valid ISO BMFF free-space box.
      const file = await open(video, 'r+');
      try {
        const length = 65 * 1024 * 1024;
        const box = Buffer.from('0000free');
        box.writeUInt32BE(length - (await file.stat()).size);
        await file.write(box, 0, 8, (await file.stat()).size);
        await file.truncate(length);
      } finally { await file.close(); }
      const expected = await digest(createReadStream(video));
      await writeFile(join(root, 'files.html'), `<!doctype html><meta charset="utf-8">
        <input type="file" multiple onchange="document.querySelector('output').textContent = '已选 ' + this.files.length">
        <output></output>`);
      // With a live login check the 30-request API window can roll over
      // before the last fixture. Keep the real rate limiter in the loop.
      page.setDefaultTimeout(90000);
      const scenario = async (label, ...steps) => {
        const end = '检查完成' + label + '。';
        await send('请在内置浏览器检查本地测试页面 ' + label, ...steps, end);
        await page.getByText(end, { exact: true }).first().waitFor();
        const result = [...history.values()].at(-1);
        console.log(label, result?.text.slice(0, 240));
        return result;
      };
      const url = 'http://profile.test:' + port + '/select';
      const chooserReleased = () => desktop.evaluate(() => {
        const view = host.contentView.children.find(v => v.webContents && v.getVisible());
        return view && !view.webContents.debugger.isAttached();
      });
      const remote = n => ({ name: 'browser_open', args: { url: url + n } });
      const choose = (ref, path) => ({
        name: 'browser_action', args: { action: 'upload', view: 'v1', path, ref, waitMs: 400 },
      });
      const local = await scenario('预览', { name: 'browser_open', args: { path: 'index.html' } },
        { name: 'browser_action', args: { action: 'click', ref: 'node-1:click', view: 'v1' } });
      assert.match(local.text, /已出发/);
      assert.match(local.text, /64 MiB/);
      assert([...history.values()].some(h => h.args.path === 'index.html'));
      const many = await scenario('本地多选', { name: 'browser_open', args: { path: 'files.html' } },
        { name: 'browser_action', args: { action: 'upload', view: 'v1', ref: 'node-1:upload',
          paths: [name, 'index.html'] } });
      assert.match(many.text, /"count":2,"verified":true/);
      assert.deepEqual(many.args.paths, [name, 'index.html']);
      await visible('已选 2');
      console.log('PASS multiple files in local HTML preview');
      for (const [n, ref, source] of [[1, 'node-1:upload', name], [2, 'node-2:click', video]]) {
        const result = await scenario('选视频' + n, remote(n), choose(ref, source));
        assert.match(result.text, /"verified":true/);
        assert.equal(result.args.path, source);
        const opened = [...history.values()].find(h => h.args.url === url + n);
        assert.match(opened.text, /"operation":"UPLOAD"/);
        await visible('已收到 ' + expected.bytes);
        assert(await chooserReleased());
        assert.deepEqual(received[n - 1], expected);
      }
      const repeat = await scenario('连续打开', remote(3), remote(4));
      assert.equal(repeat.args.url, url + 4);
      assert.deepEqual(hits, ['/select1','/select2','/select3','/select4']);
      assert.equal(received.length, 2);
      console.log('PASS local preview, live addresses, both upload controls, MP4 bytes and digest', expected);
      const click = ref => ({ name: 'browser_action', args: { action: 'click', view: 'v1', ref, waitMs: 500 } });
      const link = await scenario('新窗口链接', remote(5), click('node-3:click'));
      assert.match(link.text, /popup arrived/);
      const saved = await scenario('网页下载', remote(6), click('node-4:click'));
      assert.match(saved.text, /"state":"completed"/);
      assert.equal(await readFile(join(downloads, 'qa-download (1).txt'), 'utf8'), 'downloaded');
      assert.equal(await readFile(join(downloads, 'qa-download.txt'), 'utf8'), 'keep');
      console.log('PASS popup in same tab and download without overwriting');
      const wrong = await scenario('未触发选文件', remote(8), choose('node-5:click', name));
      assert.match(wrong.text, /未检测到文件选择框/);
      assert.equal(received.length, 2);
      assert(await chooserReleased());
      console.log('PASS no extra upload and file chooser released after failure');
      if (process.argv.includes('--douyin-login')) {
        // Fresh Electron user data only. Never select a file on a live site.
        const entry = 'https://creator.douyin.com/creator-micro/content/upload';
        const result = await scenario('抖音登录入口', { name: 'browser_open', args: { url: entry } });
        assert.equal(result.args.url, entry);
        await visible('登录', 18000);
        const origin = await desktop.evaluate(() => {
          const view = host.contentView.children.find(v => v.webContents && v.getVisible());
          return new URL(view.webContents.getURL()).origin;
        });
        assert.equal(origin, new URL(entry).origin);
        console.log('PASS public Douyin creator login page, no credentials or files sent');
      }
      await desktop.evaluate(() => host.hide());
      const background = await scenario('隐藏主窗口', remote(7), choose('node-1:upload', name));
      assert.match(background.text, /"background":true/);
      assert.match(background.text, /"verified":true/);
      assert.deepEqual(received[2], expected);
      assert.equal(await desktop.evaluate(() => host.isVisible()), false);
      console.log('PASS uploading with the main window hidden, without raising it');
    },
  };
}
