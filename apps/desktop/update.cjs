const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { mkdtemp, rename, unlink, rmdir } = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { join } = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const repo = 'shikanon/LightMao';
const base = 'https://github.com/' + repo + '/releases/';
const stable = /^(0|[1-9]\d{0,7})(\.(0|[1-9]\d{0,7})){2}$/;
const limit = 2 * 1024 ** 3;

function newer(next, current) {
  if (typeof next !== 'string' || !stable.test(next) || !stable.test(current)) return false;
  const a = next.split('.').map(Number),
    b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
function selectAsset(metadata, input, platform, arch) {
  const tag = 'v' + input.version;
  if (
    metadata.tag_name !== tag ||
    metadata.draft ||
    metadata.prerelease ||
    !Array.isArray(metadata.assets)
  )
    throw Error('正式版尚未发布');
  const suffix = {
    win32: /\.(exe|msi|zip)$/i,
    darwin: /\.(dmg|pkg|zip)$/i,
    linux: /\.(deb|rpm|AppImage|zip)$/i,
  }[platform];
  const page = input.url === base + 'tag/' + tag;
  const assets = metadata.assets.filter((a) => {
    if (
      !/^[\w][\w.+-]{0,190}$/.test(a.name) ||
      !suffix?.test(a.name) ||
      a.browser_download_url !== base + 'download/' + tag + '/' + a.name ||
      !Number.isSafeInteger(a.size) ||
      a.size <= 0 ||
      a.size > limit ||
      !/^sha256:[0-9a-f]{64}$/.test(a.digest)
    )
      return false;
    const arm = /(?:arm64|aarch64)/i.test(a.name);
    const intel = /(?:x64|amd64|x86_64)/i.test(a.name);
    if ((arm && arch !== 'arm64') || (intel && arch !== 'x64')) return false;
    if (!page) return a.browser_download_url === input.url;
    if (
      /\.zip$/i.test(a.name) &&
      !a.name.toLowerCase().includes(platform === 'darwin' ? 'mac' : platform.slice(0, 3))
    )
      return false;
    return true;
  });
  if (assets.length !== 1) throw Error('请管理员指定对应平台的安装包直链');
  return assets[0];
}

// A backend can announce a version but cannot provide executable bytes or an arbitrary host.
async function download({ input, platform, arch, current, directory, request, progress }) {
  if (!newer(input.version, current) || input.target !== platform + '-' + arch)
    throw Error('没有可用更新');
  const tag = 'v' + input.version;
  const response = await request('https://api.github.com/repos/' + repo + '/releases/tags/' + tag, {
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error('无法读取正式发布信息');
  const asset = selectAsset(await response.json(), input, platform, arch);
  const source = await request(asset.browser_download_url, {
    credentials: 'omit',
    signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!source.ok || !source.body) throw Error('安装包下载失败');
  const folder = await mkdtemp(join(directory, 'LightMao-'));
  const file = join(folder, asset.name);
  const part = file + '.part';
  const hash = createHash('sha256');
  let received = 0,
    percent = -1;
  try {
    await pipeline(
      async function* () {
        for await (const chunk of source.body) {
          received += chunk.byteLength;
          if (received > asset.size) throw Error('安装包大小异常');
          hash.update(chunk);
          const next = Math.floor((100 * received) / asset.size);
          if (percent !== next) progress({ phase: 'download', percent: (percent = next) });
          yield chunk;
        }
      },
      createWriteStream(part, { flags: 'wx', mode: 0o600 }),
    );
    progress({ phase: 'verify' });
    if (received !== asset.size || 'sha256:' + hash.digest('hex') !== asset.digest)
      throw Error('安装包校验失败');
    await rename(part, file);
    return file;
  } catch (e) {
    await unlink(part).catch(() => {});
    await rmdir(folder).catch(() => {});
    throw e;
  }
}

// Only a packaged Windows client and an MSI signed by the same publisher
// may use the non-interactive installer. Other packages stay in Downloads.
async function signedMsi(app, file) {
  if (!app.isPackaged || process.platform !== 'win32' || !/\.msi$/i.test(file)) return false;
  const check = `$ErrorActionPreference='Stop'
    $app=Get-AuthenticodeSignature -LiteralPath $env:LM_INSTALLED
    $msi=Get-AuthenticodeSignature -LiteralPath $env:LM_UPDATE
    if ($app.Status -ne 'Valid' -or $msi.Status -ne 'Valid' -or
        $app.SignerCertificate.Thumbprint -ne $msi.SignerCertificate.Thumbprint) {exit 1}`;
  try {
    await run(
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', check],
      {
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, LM_INSTALLED: process.execPath, LM_UPDATE: file },
      },
    );
    return true;
  } catch {
    return false;
  }
}

async function registerUpdater({
  app,
  ipcMain,
  net,
  shell,
  trusted,
  win,
  powerMonitor,
  automatic,
  portable,
}) {
  let state = { phase: 'idle' },
    running = false,
    file;
  let checking, latest, checkedAt;
  function progress(next) {
    const version = next.phase === 'idle' ? undefined : next.version ?? state.version;
    state = { ...next, version, latest, checkedAt };
    if (!win.isDestroyed()) win.webContents.send('lightmao:update-progress', state);
  }
  const request = (url, init) => net.fetch(url, init);
  // A manual check can share the in-flight signed manifest without starting a second transfer.
  function getManifest() {
    checking ??= require('./site-updater.cjs')
      .fetchManifest(request)
      .then((result) => {
        latest = result.release.version;
        checkedAt = Date.now();
        progress(state);
        return result;
      })
      .finally(() => { checking = undefined; });
    return checking;
  }
  const target = process.platform + '-' + process.arch;
  const installed = require('../../package.json').version;
  let monitor;
  if (automatic && ['win32-x64', 'darwin-arm64'].includes(target)) {
    let runtime;
    try {
      const marker = require('../../dist/web/runtime.json');
      if (marker.version === installed) runtime = marker.runtime;
    } catch {}
    monitor = require('./site-updater.cjs').createMonitor({
      dir: join(app.getPath('userData'), 'stable-updates'),
      downloads: join(app.getPath('downloads'), 'LightMao'),
      target,
      installed,
      runtime,
      progress,
      request,
      getManifest,
      refresh: () => {
        if (!win.isDestroyed()) win.webContents.reloadIgnoringCache();
      },
    });
    async function finishPackage(downloaded) {
      file = downloaded;
      if (portable) {
        progress({ phase: 'install' });
        try {
          if (await portable.stage(file)) {
            progress({ phase: 'installed' });
            return;
          }
        } catch (error) {
          console.warn('Manual installation required:', error.message);
        }
      }
      progress({ phase: 'ready' });
    }
    try {
      file = await monitor.init();
    } catch (error) {
      console.warn('Update cache:', error.message);
    }
    let timeout, stopped = false;
    function schedule() {
      clearTimeout(timeout);
      if (stopped || win.isDestroyed()) return;
      timeout = setTimeout(() => void tick(), monitor.delay() || (running ? 1000 : 0));
    }
    const tick = async (force = false) => {
      if (stopped || win.isDestroyed()) return;
      if (running || (!force && !monitor.due())) return schedule();
      clearTimeout(timeout);
      running = true;
      const previous = state;
      try {
        const next = await monitor.check(force);
        if (next) {
          await finishPackage(next);
        } else if (monitor.pending()) file = undefined;
        else if (!file && state.phase === 'failed')
          progress({ phase: 'idle' });
      } catch (error) {
        if (file || monitor.pending()) progress(previous);
        else
          progress({ phase: 'failed', message: '官网检查或下载失败，点击重试。' + error.message });
      } finally {
        running = false;
        schedule();
      }
    };
    monitor.retry = () => tick(true);
    if (file) {
      running = true;
      progress({ phase: 'install', version: monitor.prepared() });
      void finishPackage(file).finally(() => {
        running = false;
        void tick();
      });
    } else void tick();
    const wake = () => void tick();
    powerMonitor.on('resume', wake);
    app.once('before-quit', () => {
      stopped = true;
      clearTimeout(timeout);
      powerMonitor.removeListener('resume', wake);
    });
    ipcMain.on('lightmao:renderer-ready', (event, version) => {
      try {
        trusted(event);
      } catch {
        return;
      }
      void portable?.confirm().catch((error) => console.warn('Startup check:', error.message));
      void monitor
        .ready(version)
        .catch((error) => console.warn('Update confirmation:', error.message));
    });
  }
  // Manual checks do not change the automatic schedule or start a download.
  ipcMain.handle('lightmao:update-info', (event) => {
    trusted(event);
    return { installed, current: monitor?.version() || installed, automatic: !!monitor };
  });
  ipcMain.handle('lightmao:update-check', async (event) => {
    trusted(event);
    const { release } = await getManifest();
    if (!running && state.phase === 'failed') progress({ phase: 'idle' });
    return release.version;
  });
  ipcMain.handle('lightmao:update-prepare', async (event) => {
    trusted(event);
    if (!monitor) return shell.openExternal('https://lightmao.tensorbytes.com/');
    if (running || monitor.pending() || file || state.phase === 'installed') return;
    await monitor.retry();
  });
  ipcMain.handle('lightmao:update-state', (event) => {
    trusted(event);
    return state;
  });
  ipcMain.handle('lightmao:update-start', async (event, input) => {
    trusted(event);
    if (running || state.phase === 'installed') return;
    if (monitor?.pending()) return monitor.apply();
    if (monitor && state.phase === 'failed') return monitor.retry();
    if (file) {
      shell.showItemInFolder(file);
      return;
    }
    running = true;
    progress({ phase: 'check', version: input.version });
    try {
      file = await download({
        input,
        platform: process.platform,
        arch: process.arch,
        current: monitor?.version() || installed,
        directory: app.getPath('downloads'),
        request: (url, init) => net.fetch(url, init),
        progress,
      });
      if (!(await signedMsi(app, file))) {
        progress({ phase: 'ready' });
        return;
      }
      progress({ phase: 'install' });
      try {
        await run(
          join(process.env.SystemRoot, 'System32', 'msiexec.exe'),
          ['/i', file, '/quiet', '/norestart', 'MSIRESTARTMANAGERCONTROL=Disable'],
          { windowsHide: true },
        );
      } catch (e) {
        if (e.code !== 3010) {
          progress({ phase: 'ready' });
          return;
        }
      }
      progress({ phase: 'installed' });
    } catch (e) {
      progress({ phase: 'failed', message: e.message });
    } finally {
      running = false;
    }
  });
  return { files: () => monitor?.files() };
}
module.exports = { registerUpdater, download, selectAsset };
