const { app, BrowserWindow, dialog, ipcMain, session } = require('electron');
const { join, basename, dirname, extname, resolve, isAbsolute } = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { open, mkdtemp, rename, rm, stat } = require('node:fs/promises');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const host = pathToFileURL(join(__dirname, 'preview-export.html')).href;
const sizes = { wide: [1280, 720], tall: [720, 1280], square: [1080, 1080] };
function encoder() {
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  return [process.env.LIGHTMAO_FFMPEG_PATH, resolve(__dirname, '../../dist/runtime/media', name),
    resolve(__dirname, '../../dist/tools', name),
    '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']
    .find(p => p && isAbsolute(p) && existsSync(p));
}

function previewFrame(win, url) {
  const frame = win.webContents.mainFrame.frames.find(f => f.url === url) ??
    require('./browser-panel.cjs').frameForPreview(win, url);
  if (!frame || !/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/[^?#]+\.html$/i.test(url))
    throw Error('请刷新网页预览后再试');
  return frame;
}

async function previewInfo(win, url) {
  const frame = previewFrame(win, url);
  const seconds = await frame.executeJavaScript(`
    (() => {
      const media = document.querySelector('video, audio');
      const time = document.querySelector('#timeAll, [data-duration-seconds], .total-time');
      const text = time?.textContent.trim() || '';
      if (/^(?:\\d+:){1,2}\\d{2}$/.test(text))
        return text.split(':').reduce((t, n) => t * 60 + Number(n), 0);
      return Number(time?.dataset.durationSeconds) || media?.duration || 0;
    })()`).catch(() => 0);
  return { format: encoder() ? 'MP4' : 'WebM',
    seconds: seconds > 0 && seconds <= 600 ? Math.ceil(seconds) : undefined };
}

// Tab capture can skip small changes like a clock or progress bar. Sample the
// offscreen compositor at a fixed cadence and bound writes to one frame at a time.
function frameEncoder(page, binary, video, width, height) {
  let image, child, done, tick, start, frameBytes, sent = 0, failure;
  page.setFrameRate(30);
  page.on('paint', (_, _dirty, next) => { image = next; });
  function pump() {
    try { writeFrame(); } catch (error) { failure = error; }
  }
  function writeFrame() {
    if (!image || failure || child?.stdin.writableNeedDrain) return;
    const due = Math.floor((performance.now() - start) * 0.03) + 1;
    if (sent >= due) return;
    const { width: w, height: h } = image.getSize();
    if (!child) {
      frameBytes = w * h * 4;
      child = spawn(binary, [
        '-nostdin', '-loglevel', 'error', '-f', 'rawvideo', '-pixel_format', 'bgra',
        '-video_size', w + 'x' + h, '-framerate', '30', '-i', 'pipe:0',
        '-vf', 'scale=' + width + ':' + height + ',setsar=1', '-c:v', 'libx264',
        '-threads', '4', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', video,
      ], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
      done = new Promise(resolve => child.once('close', code => resolve(code)));
      child.once('error', error => { failure = error; });
      child.stdin.once('error', error => { failure = error; });
      child.stdin.on('drain', pump);
    }
    if (due - sent > 150) {
      failure = Error('编码速度过慢，请关闭其他占用资源的程序后重试');
      return;
    }
    const bitmap = image.toBitmap();
    if (bitmap.length !== frameBytes) throw Error('录制画面尺寸发生变化，请重新导出');
    child.stdin.write(bitmap);
    sent++;
  }
  return {
    start(reject) {
      start = performance.now();
      tick = setInterval(() => {
        if (failure) reject(failure);
        else pump();
      }, 10);
    },
    async finish() {
      clearInterval(tick);
      if (!child || failure) throw failure || Error('未收到网页画面');
      child.stdin.removeListener('drain', pump);
      child.stdin.end();
      if (await done !== 0) throw Error('视频编码失败，请检查磁盘空间');
    },
    dispose() {
      clearInterval(tick);
      child?.stdin.removeListener('drain', pump);
      if (child && child.exitCode === null) child.kill();
    },
  };
}

async function capture(job, input, dest, progress, binary, video) {
  const { url, layout, seconds, audio } = input;
  const [width, height] = sizes[layout];
  const prefix = url.match(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\//)[0];
  const partition = session.fromPartition('preview-export-' + randomUUID(), { cache: false });
  const source = new BrowserWindow({
    width, height, show: false, frame: false, useContentSize: true, enableLargerThanScreen: true,
    webPreferences: { offscreen: !!binary, session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
  });
  source.setMenu(null);
  const page = source.webContents;
  const frames = binary && frameEncoder(page, binary, video, width, height);
  page.setAudioMuted(true);
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-navigate', e => e.preventDefault());
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      session: partition, preload: join(__dirname, 'preview-export-preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required',
    },
  });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', e => e.preventDefault());
  partition.on('will-download', e => e.preventDefault());
  partition.webRequest.onBeforeRequest((request, done) => {
    const target = request.url;
    done({ cancel: !(target === host || target === 'about:blank' || target.startsWith(prefix) ||
      target.startsWith('data:') || target.startsWith('blob:' + new URL(url).origin + '/')) });
  });
  const allowed = (sender, permission) => sender === wc && permission === 'display-capture';
  partition.setPermissionRequestHandler((sender, permission, done) => done(allowed(sender, permission)));
  partition.setPermissionCheckHandler(allowed);
  let granted = false;
  partition.setDisplayMediaRequestHandler(({ frame }, done) => {
    if (granted || frame !== wc.mainFrame || frame.url !== host || page.getURL() !== url) return done(null);
    granted = true;
    const target = page.mainFrame;
    done({ video: target, ...(audio ? { audio: target, enableLocalEcho: false } : {}) });
  }, { useSystemPicker: false });

  let file, bytes = 0, timer, writing;
  const destroy = () => {
    frames?.dispose();
    if (!win.isDestroyed()) win.destroy();
    if (!source.isDestroyed()) source.destroy();
  };
  job.signal.addEventListener('abort', destroy);
  try {
    file = await open(dest, 'wx', 0o600);
    wc.ipc.handle('preview-export:chunk', async (event, buffer) => {
      if (event.senderFrame !== wc.mainFrame || event.senderFrame.url !== host ||
          !(buffer instanceof ArrayBuffer) || buffer.byteLength > 32 * 1024 ** 2 ||
          (bytes += buffer.byteLength) > 1024 ** 3) throw Error('视频数据过大');
      writing = file.writeFile(new Uint8Array(buffer));
      await writing;
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('录制启动超时，请刷新预览后重试')), 20000);
      wc.once('destroyed', () => reject(Error('录制已结束')));
      wc.once('render-process-gone', () => reject(Error('录制窗口异常退出')));
      page.once('render-process-gone', () => reject(Error('预览页面异常退出')));
      page.once('destroyed', () => reject(Error('预览页面已关闭')));
      wc.ipc.on('preview-export:started', event => {
        if (event.senderFrame !== wc.mainFrame) return;
        clearTimeout(timer);
        timer = setTimeout(() => reject(Error('视频写入超时')), (seconds + 30) * 1000);
        job.stop = () => wc.executeJavaScript('previewExport.stop()').catch(() => {});
        frames?.start(reject);
        progress('recording');
      });
    });
    await Promise.race([timeout, (async () => {
      await win.loadURL(host);
      await source.loadURL(url).catch(() => { throw Error('请刷新网页预览后再试'); });
      const options = JSON.stringify({ width, height, seconds, audio, separateVideo: !!binary });
      await wc.executeJavaScript('previewExport.start(' + options + ')', true);
    })()]);
    if (!bytes && (!binary || audio)) throw Error('未收到录制数据，请重试');
    await frames?.finish();
  } finally {
    clearTimeout(timer);
    job.stop = undefined;
    job.signal.removeEventListener('abort', destroy);
    destroy();
    partition.webRequest.onBeforeRequest(null);
    partition.setDisplayMediaRequestHandler(null);
    partition.setPermissionRequestHandler(null);
    partition.setPermissionCheckHandler(null);
    await writing?.catch(() => {});
    await file?.close();
  }
}

async function exportVideo(job, input, output, binary, progress) {
  const folder = await mkdtemp(join(dirname(output), '.lightmao-video-'));
  const raw = join(folder, 'capture.webm');
  const mp4 = join(folder, 'video.mp4');
  const silent = join(folder, 'frames.mp4');
  try {
    job.signal.throwIfAborted();
    await capture(job, input, raw, progress, binary, silent);
    job.signal.throwIfAborted();
    progress('saving');
    if (binary) {
      await promisify(execFile)(binary, [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
        '-i', silent, ...(input.audio ? ['-f', 'webm', '-i', raw, '-c:a', 'aac', '-b:a', '160k'] : []),
        '-c:v', 'copy', '-movflags', '+faststart', mp4,
      ], { windowsHide: true, timeout: 600000, signal: job.signal }).catch(error => {
        console.error('Video encoder exit', error.code);
        throw Error('MP4 转换失败，请检查 FFmpeg 和剩余磁盘空间');
      });
    }
    const video = binary ? mp4 : raw;
    if (!(await stat(video)).size) throw Error('导出的视频为空');
    job.signal.throwIfAborted();
    await rename(video, output);
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

function registerPreviewExport(win, trusted) {
  let active;
  ipcMain.handle('preview-export:info', (event, url) => {
    trusted(event);
    return previewInfo(win, url);
  });
  ipcMain.handle('preview-export:control', (event, id, action) => {
    trusted(event);
    if (!active || active.id !== id) return;
    if (action === 'cancel') active.abort();
    if (action === 'finish') active.stop?.();
  });
  win.webContents.on('did-start-navigation', (_, _url, inPlace, main) => {
    if (main && !inPlace) active?.abort();
  });
  win.once('closed', () => active?.abort());
  ipcMain.handle('preview-export:save', async (event, input) => {
    trusted(event);
    if (active) throw Error('请先完成当前视频导出');
    const { url, seconds, layout, audio, id } = input;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600 ||
        !Object.hasOwn(sizes, layout) || typeof audio !== 'boolean' || typeof id !== 'string')
      throw Error('请检查视频导出参数');
    previewFrame(win, url);
    const job = new AbortController();
    job.id = id;
    active = job;
    const binary = encoder(), ext = binary ? 'mp4' : 'webm';
    try {
      const name = basename(decodeURIComponent(new URL(url).pathname)).replace(/\.html$/i, '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100);
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: '导出预览视频', defaultPath: join(app.getPath('videos'), (name || '预览') + '.' + ext),
        filters: [{ name: ext.toUpperCase() + ' 视频', extensions: [ext] }],
      });
      if (canceled || !filePath || job.signal.aborted) return null;
      if (extname(filePath).toLowerCase() !== '.' + ext) throw Error('请选择 .' + ext + ' 文件');
      previewFrame(win, url);
      await exportVideo(job, input, filePath, binary, phase =>
        win.webContents.send('preview-export:progress', id, phase));
      return filePath;
    } catch (error) {
      if (job.signal.aborted) return null;
      throw error;
    } finally {
      active = undefined;
    }
  });
}
module.exports = { registerPreviewExport, previewInfo, exportVideo };
