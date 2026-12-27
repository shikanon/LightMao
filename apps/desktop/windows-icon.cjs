const { strokeMask, catMark } = require('./cat-mark.cjs');
const { nativeImage, shell } = require('electron');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const { logoInks } = require('./skin-logo.mjs');

const appId = 'dev.lightmao.desktop';
const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];

// ICO directory followed by a PNG for each common taskbar and desktop scale.
function encodeIcon(image, ink) {
  const regular = ink ? strokeMask(image, 4) : image;
  const small = ink ? strokeMask(image, 5) : image;
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  const frames = sizes.map((size, index) => {
    const frame = (size <= 32 ? small : regular).resize({
      width: size,
      height: size,
      quality: 'best',
    });
    const png = (ink ? catMark(frame, ink) : frame).toPNG();
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
    return png;
  });
  return Buffer.concat([header, ...frames]);
}

function iconPath(profileDir, assets, logo) {
  const ink = logo.startsWith('cat-') && logoInks[logo.slice(4)];
  const source = logo.startsWith('data:')
    ? Buffer.from(logo.slice(logo.indexOf(',') + 1), 'base64')
    : readFileSync(join(assets, (ink ? 'lightmao-silhouette' : logo) + '.png'));
  // Explorer caches by absolute path. Keep each color stable across launcher slots.
  const key = createHash('sha256')
    .update(ink ? 'ico-v4' : 'ico-v1')
    .update(source)
    .update(ink || '')
    .digest('hex')
    .slice(0, 16);
  const dir = join(profileDir, 'icons');
  const path = join(dir, `lightmao-${key}.ico`);
  if (!existsSync(path)) {
    const image = nativeImage.createFromBuffer(source);
    if (image.isEmpty()) throw new Error('应用图标无法读取');
    const ico = encodeIcon(image, ink);
    mkdirSync(dir, { recursive: true });
    const temp = path + '.' + process.pid + '.tmp';
    writeFileSync(temp, ico);
    renameSync(temp, path);
  }
  return path;
}

function repositoryInfo(app) {
  const { LIGHTMAO_REPOSITORY_REVISION: revision, LOCALAPPDATA, SystemRoot } = process.env;
  if (
    app.isPackaged ||
    process.env.LIGHTMAO_QA_PROFILE ||
    !LOCALAPPDATA ||
    !SystemRoot ||
    !/^[0-9a-f]{40}$/.test(revision || '') ||
    app.getPath('userData').toLowerCase() !== join(app.getPath('appData'), 'LightMao').toLowerCase()
  ) return;
  const launcher = join(LOCALAPPDATA, 'LightMao', 'Launcher', 'Repository.vbs');
  if (!existsSync(launcher)) return;
  const name = '轻喵（仓库版）';
  return {
    appId: appId + '.repository',
    name,
    label: `${name} · v${require('../../package.json').version} · ${revision.slice(0, 8)}`,
    launcher,
    target: join(SystemRoot, 'System32', 'wscript.exe'),
  };
}

function updateLink(path, icon, launcher, repository) {
  if (!existsSync(path)) return;
  const link = shell.readShortcutLink(path);
  const managed =
    basename(link.target).toLowerCase() === 'wscript.exe' &&
    link.args?.toLowerCase() === `//nologo "${launcher.toLowerCase()}"`;
  if (repository) {
    if (!managed || link.target.toLowerCase() !== repository.target.toLowerCase()) return;
  } else if (!managed && link.appUserModelId !== appId) return;
  const details = repository
    ? { appUserModelId: repository.appId, description: repository.label + ' · 启动时检查 main 更新' }
    : {};
  if (
    link.icon !== icon ||
    link.iconIndex !== 0 ||
    Object.entries(details).some(([key, value]) => link[key] !== value)
  ) {
    const options = { target: link.target, icon, iconIndex: 0, ...details };
    if (!shell.writeShortcutLink(path, 'update', options))
      throw new Error('无法更新轻喵快捷方式图标');
  }
  if (managed) return `"${link.target}" ${link.args}`;
}

function syncWindowsIcon(app, win, icon, repository) {
  let relaunchCommand = app.isPackaged
    ? `"${process.execPath}"`
    : `"${process.execPath}" "${join(__dirname, 'main.cjs')}"`;
  // A pinned repository window must follow the launcher across build slots.
  if (repository) relaunchCommand = `"${repository.target}" //NoLogo "${repository.launcher}"`;
  if (
    !process.env.LIGHTMAO_QA_PROFILE &&
    (repository || !process.env.LIGHTMAO_USER_DATA_DIR) &&
    process.env.LOCALAPPDATA
  ) {
    const launcher = repository?.launcher ||
      join(process.env.LOCALAPPDATA, 'LightMao', 'Launcher', 'Launch-LightMao.vbs');
    const pinned = join(
      app.getPath('appData'),
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
    );
    const name = repository?.name || '轻喵';
    for (const path of [
      join(app.getPath('desktop'), name + '.lnk'),
      join(pinned, name + '.lnk'),
      join(pinned, 'LightMao.lnk'),
    ]) {
      try {
        const command = updateLink(path, icon, launcher, repository);
        if (command && existsSync(launcher)) relaunchCommand = command;
      } catch (error) {
        console.warn('轻喵快捷方式图标更新失败', error.message);
      }
    }
  }
  win.setAppDetails({
    appId: repository?.appId || appId,
    appIconPath: icon,
    appIconIndex: 0,
    relaunchCommand,
    relaunchDisplayName: repository?.name || '轻喵',
  });
}

module.exports = { appId, repositoryInfo, iconPath, syncWindowsIcon, updateLink };
