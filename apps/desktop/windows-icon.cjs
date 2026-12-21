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

function updateLink(path, icon, launcher) {
  if (!existsSync(path)) return;
  const link = shell.readShortcutLink(path);
  const managed =
    basename(link.target).toLowerCase() === 'wscript.exe' &&
    link.args?.toLowerCase() === `//nologo "${launcher.toLowerCase()}"`;
  if (!managed && link.appUserModelId !== appId) return;
  if (link.icon !== icon || link.iconIndex !== 0) {
    if (!shell.writeShortcutLink(path, 'update', { target: link.target, icon, iconIndex: 0 }))
      throw new Error('无法更新轻喵快捷方式图标');
  }
  if (managed) return `"${link.target}" ${link.args}`;
}

function syncWindowsIcon(app, win, icon) {
  let relaunchCommand = app.isPackaged
    ? `"${process.execPath}"`
    : `"${process.execPath}" "${join(__dirname, 'main.cjs')}"`;
  // Isolated profiles must never change the user's shortcuts.
  if (
    !process.env.LIGHTMAO_QA_PROFILE &&
    !process.env.LIGHTMAO_USER_DATA_DIR &&
    process.env.LOCALAPPDATA
  ) {
    const launcher = join(process.env.LOCALAPPDATA, 'LightMao', 'Launcher', 'Launch-LightMao.vbs');
    const pinned = join(
      app.getPath('appData'),
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
    );
    for (const path of [
      join(app.getPath('desktop'), '轻喵.lnk'),
      join(pinned, '轻喵.lnk'),
      join(pinned, 'LightMao.lnk'),
    ]) {
      try {
        const command = updateLink(path, icon, launcher);
        if (command && existsSync(launcher)) relaunchCommand = command;
      } catch (error) {
        console.warn('轻喵快捷方式图标更新失败', error.message);
      }
    }
  }
  win.setAppDetails({
    appId,
    appIconPath: icon,
    appIconIndex: 0,
    relaunchCommand,
    relaunchDisplayName: '轻喵',
  });
}

module.exports = { appId, iconPath, syncWindowsIcon, updateLink };
