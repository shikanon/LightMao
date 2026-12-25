// A signed release can stage a portable Windows build alongside the running app.
// Never execute a download in-place, elevate, modify Program Files or kill the running agent.
const { Worker } = require('node:worker_threads');
const { createReadStream } = require('node:fs');
const { mkdir, mkdtemp, rename, rm, readFile, writeFile, lstat } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { createHash } = require('node:crypto');
const { readRelease, newer } = require('./site-updater.cjs');

async function hash(path) {
  const h = createHash('sha256');
  for await (const bytes of createReadStream(path)) h.update(bytes);
  return h.digest('hex');
}
async function json(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}
async function save(path, value) {
  await writeFile(path + '.tmp', JSON.stringify(value), { mode: 0o600 });
  await rename(path + '.tmp', path);
}
async function extract(archive, destination) {
  await new Promise((done, reject) => {
    const worker = new Worker(join(__dirname, 'unpack-portable.cjs'), {
      workerData: { archive, destination },
      execArgv: [],
    });
    worker.once('error', reject);
    worker.once('exit', (code) => (code === 0 ? done() : reject(Error('安装包解压失败'))));
  });
}
function portableUpdates(dir, installed, extractZip = extract, publicKey) {
  const active = join(dir, 'windows.json');
  const trial = join(dir, 'windows-starting.json');
  const previous = join(dir, 'windows-previous.json');
  const failed = join(dir, 'windows-rejected.json');
  const base = join(dir, 'windows');
  const parse = (receipt) => readRelease(receipt, publicKey);
  const path = (r) => join(base, r.version, 'LightMao');
  async function checked(root, release) {
    const exe = join(root, 'LightMao.exe');
    if (
      !/^[a-f0-9]{64}$/.test(release.portable || '') ||
      !(await lstat(exe)).isFile() ||
      (await hash(exe)) !== release.portable ||
      (await json(join(root, 'resources/app/package.json')))?.version !== release.version
    )
      throw Error('新版本启动文件不匹配');
    return exe;
  }
  async function stage(file) {
    const receipt = await json(join(dir, 'installer.json'));
    const release = parse(receipt);
    if (
      !release.portable ||
      !newer(release.version, installed) ||
      (await json(failed))?.version === release.version
    )
      return false;
    const old = await json(active);
    if (old && !newer(release.version, parse(old).version)) return false;
    const asset = release.files['win32-x64'];
    await mkdir(base, { recursive: true });
    const tmp = await mkdtemp(join(base, '.staging-'));
    try {
      // Copy to a private directory before rechecking the signed digest.
      const archive = join(tmp, 'update.zip');
      await require('node:fs/promises').copyFile(file, archive);
      if ((await hash(archive)) !== asset.sha256) throw Error('完整包签名校验失败');
      await extractZip(archive, tmp);
      await rm(archive);
      await checked(join(tmp, 'LightMao'), release);
      await rename(tmp, join(base, release.version));
      await save(previous, old);
      await save(active, receipt);
      return true;
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  }
  async function boot(executable) {
    let receipt = await json(active);
    if (!receipt) return;
    let release = parse(receipt);
    if (!newer(release.version, installed)) return;
    if ((await json(trial))?.version === release.version) {
      await save(failed, { version: release.version });
      receipt = await json(previous);
      await save(active, receipt);
      await rm(trial, { force: true });
      if (!receipt) return;
      release = parse(receipt);
      if (!newer(release.version, installed)) return;
    }
    const next = await checked(path(release), release);
    if (resolve(next) === resolve(executable)) return;
    await save(trial, { version: release.version });
    return next;
  }
  async function confirm() {
    const started = await json(trial);
    if (started?.version === installed) await rm(trial, { force: true });
  }
  return { stage, boot, confirm };
}
module.exports = { portableUpdates };
