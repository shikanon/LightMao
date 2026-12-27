const { createHash, verify } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const { mkdir, readFile, rename, rm, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const gunzip = promisify(require('node:zlib').gunzip);
const site = 'https://lightmao.tensorbytes.com';
const key =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAIioN6MxRWAMGC6Buma1l9UpBw2VHxF05LfmbW0AlI/I=\n-----END PUBLIC KEY-----';
const suffixes = {
  'win32-x64': 'win32-x64.zip',
  'darwin-arm64': 'macos-arm64.dmg',
  web: 'web.json.gz',
};
const stable = /^(0|[1-9]\d{0,7})(\.(0|[1-9]\d{0,7})){2}$/;
const checkInterval = 30 * 60_000;
const MB = 1024 * 1024;

function newer(next, current) {
  if (!stable.test(next) || !stable.test(current)) return false;
  const a = next.split('.').map(Number),
    b = current.split('.').map(Number);
  const i = a.findIndex((n, i) => n !== b[i]);
  return i >= 0 && a[i] > b[i];
}
function readRelease(envelope, publicKey = key) {
  const { payload, signature } = envelope;
  if (
    typeof payload !== 'string' ||
    payload.length > 8192 ||
    !verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64'))
  )
    throw Error('更新清单签名无效');
  const release = JSON.parse(payload);
  const { version, files } = release;
  if (release.schema !== 1 || typeof version !== 'string' || !stable.test(version))
    throw Error('版本格式不正确');
  for (const [target, suffix] of Object.entries(suffixes)) {
    const file = files[target];
    if (target === 'web' && !file) continue;
    if (
      file?.name !== 'LightMao-' + version + '-' + suffix ||
      !Number.isSafeInteger(file.size) ||
      file.size <= 0 ||
      file.size > (target === 'web' ? 96 : 2048) * MB ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      (target === 'web' && !/^[0-9a-f]{64}$/.test(file.runtime))
    )
      throw Error('更新包信息不正确');
  }
  return release;
}
async function fetchManifest(request, publicKey = key) {
  const response = await request(site + '/updates/stable.json', {
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw Error('无法检查官网更新');
  const envelope = await response.json();
  return { envelope, release: readRelease(envelope, publicKey) };
}
async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function fetchAsset(request, release, target, dir, progress) {
  const entry = release.files[target];
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, entry.name);
  if (
    (await stat(file).catch(() => null))?.size === entry.size &&
    (await hashFile(file)) === entry.sha256
  )
    return file;
  const part = file + '.part';
  const url = site + '/downloads/v' + release.version + '/' + entry.name;
  const result = await request(url, {
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(60 * 60_000),
  });
  if (result.status !== 200 || !result.body) throw Error('官网暂时无法下载更新');
  const hash = createHash('sha256');
  let total = 0,
    percent = 0;
  await rm(part, { force: true });
  try {
    await pipeline(
      async function* () {
        for await (const chunk of result.body) {
          total += chunk.byteLength;
          if (total > entry.size) throw Error('更新包大小异常');
          hash.update(chunk);
          const next = Math.floor((100 * total) / entry.size);
          if (next !== percent) progress({ phase: 'download', percent: (percent = next) });
          yield chunk;
        }
      },
      createWriteStream(part, { flags: 'wx', mode: 0o600 }),
    );
    progress({ phase: 'verify' });
    if (total !== entry.size || hash.digest('hex') !== entry.sha256) throw Error('更新包校验失败');
    await rename(part, file);
    return file;
  } finally {
    await rm(part, { force: true }).catch(() => {});
  }
}

async function unpack(bytes, release, runtime) {
  const asset = release.files.web;
  if (
    asset.runtime !== runtime ||
    bytes.length !== asset.size ||
    createHash('sha256').update(bytes).digest('hex') !== asset.sha256
  )
    throw Error('界面更新校验失败');
  const raw = await gunzip(bytes, { maxOutputLength: 96 * MB });
  const map = new Map();
  for (const [name, data] of Object.entries(JSON.parse(raw.toString()))) {
    if (
      !/^[a-zA-Z0-9_@./-]+$/.test(name) ||
      typeof data !== 'string' ||
      name.split('/').some((p) => !p || p === '.' || p === '..') ||
      map.size >= 4096
    )
      throw Error('界面资源路径错误');
    map.set(name, Buffer.from(data, 'base64'));
  }
  const marker = JSON.parse(map.get('runtime.json')?.toString() || '{}');
  if (
    !map.get('index.html')?.length ||
    marker.version !== release.version ||
    marker.runtime !== runtime
  )
    throw Error('界面与本机版本不匹配');
  return map;
}
async function readJSON(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
async function atomic(file, data) {
  await writeFile(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
  await rename(file + '.tmp', file);
}

// Invoked only by Electron's main process. The renderer cannot choose URLs, paths or keys.
function createMonitor({
  dir,
  downloads,
  target,
  installed,
  runtime,
  request,
  progress,
  refresh,
  now = Date.now,
  publicKey = key,
  getManifest = () => fetchManifest(request, publicKey),
}) {
  const record = join(dir, 'status.json');
  const current = join(dir, 'active.json');
  const staged = join(dir, 'pending.json');
  const trial = join(dir, 'trial.json');
  let active,
    pending,
    prepared,
    timer,
    previous,
    blocked,
    highest = installed,
    nextAt = 0;
  const parse = (value) => readRelease(value, publicKey);
  const version = () => active?.release.version || installed;
  async function load(envelope) {
    const release = parse(envelope);
    if (!newer(release.version, installed) || !runtime || release.files.web?.runtime !== runtime)
      return;
    const bytes = await readFile(join(dir, release.files.web.name));
    const files = await unpack(bytes, release, runtime);
    return { files, release, envelope };
  }
  async function save() {
    await atomic(record, { installed, highest, blocked });
  }
  async function rollback() {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    blocked = version();
    nextAt = 0;
    active = previous;
    previous = undefined;
    await save();
    await rm(trial, { force: true });
    await rm(staged, { force: true });
    progress({ phase: 'failed', message: '界面更新加载失败，已回退。点击下载完整包。' });
    refresh();
  }
  async function apply(reload = true) {
    if (!pending || timer) return;
    await atomic(trial, { version: pending.release.version });
    previous = active;
    active = pending;
    pending = undefined;
    timer = setTimeout(() => void rollback().catch(() => {}), 30000);
    timer.unref?.();
    progress({ phase: 'install' });
    if (reload) refresh();
  }
  async function ready(rendererVersion) {
    if (!timer || rendererVersion !== version()) return;
    await atomic(current, active.envelope);
    clearTimeout(timer);
    timer = undefined;
    previous = undefined;
    await rm(trial, { force: true });
    await rm(staged, { force: true });
    progress({ phase: 'idle' });
    const { readdir } = require('node:fs/promises');
    for (const name of await readdir(dir)) {
      if (
        /^LightMao-\d+\.\d+\.\d+-web\.json\.gz$/.test(name) &&
        name !== active.release.files.web.name
      )
        await rm(join(dir, name), { force: true }).catch(() => {});
    }
  }
  async function init() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const last = await readJSON(record);
    if (last?.installed === installed) {
      // Each process checks at startup, including upgrades from the old daily schedule.
      blocked = last.blocked;
      if (newer(last.highest, highest)) highest = last.highest;
    }
    active = await load(await readJSON(current)).catch(() => undefined);
    if (newer(version(), highest)) highest = version();
    const interrupted = await readJSON(trial);
    if (interrupted) {
      if (interrupted.version !== version()) {
        blocked = interrupted.version;
        nextAt = 0;
        await save();
      }
      await rm(staged, { force: true });
      await rm(trial, { force: true });
    }
    pending = await load(await readJSON(staged)).catch(() => undefined);
    if (
      pending &&
      newer(pending.release.version, version()) &&
      pending.release.version === highest &&
      pending.release.version !== blocked
    )
      await apply(false);
    else pending = undefined;
    const receipt = await readJSON(join(dir, 'installer.json'));
    if (receipt) {
      const r = parse(receipt);
      const asset = r.files[target];
      const path = join(downloads, asset.name);
      if (
        newer(r.version, version()) &&
        r.version === highest &&
        (await stat(path).catch(() => null))?.size === asset.size &&
        (await hashFile(path)) === asset.sha256
      ) {
        prepared = r.version;
        return path;
      }
    }
  }
  function delay() {
    // Wait for a trial renderer to confirm or roll back before checking again.
    if (timer) return 1000;
    const remaining = nextAt - now();
    return remaining > 0 && remaining <= checkInterval ? remaining : 0;
  }
  async function check(force = false) {
    if (timer || (!force && delay())) return;
    nextAt = now() + checkInterval;
    try {
      const { envelope, release } = await getManifest();
      if (newer(highest, release.version)) {
        // A local build can be newer than the latest public release.
        if (highest !== installed) throw Error('拒绝降级');
        return;
      }
      const { files } = release;
      let file;
      if (newer(release.version, version())) {
        if (pending?.release.version === release.version) return;
        if (prepared === release.version) {
          const asset = files[target];
          const local = await stat(join(downloads, asset.name)).catch(() => null);
          if (local?.size === asset.size) return;
          prepared = undefined;
        }
        highest = release.version;
        progress({ phase: 'download', version: highest, percent: 0 });
        const hot = runtime && files.web?.runtime === runtime && blocked !== release.version;
        if (pending && pending.release.version !== highest) {
          pending = undefined;
          await rm(staged, { force: true });
        }
        if (hot) {
          await fetchAsset(request, release, 'web', dir, progress);
          const loaded = await load(envelope);
          await atomic(staged, envelope);
          pending = loaded;
          progress({ phase: 'hot', version: highest });
        } else {
          file = await fetchAsset(request, release, target, downloads, progress);
          await atomic(join(dir, 'installer.json'), envelope);
          prepared = highest;
        }
      }
      return file;
    } finally {
      await save();
    }
  }
  return {
    init,
    check,
    apply,
    ready,
    rollback,
    version,
    files: () => active?.files,
    pending: () => !!pending,
    prepared: () => prepared,
    delay,
    due: () => delay() === 0,
  };
}
module.exports = { createMonitor, fetchManifest, readRelease, unpack, newer };
