// Process a verified portable ZIP off the Electron event loop. Windows tar.exe
// skips some UTF-8 filenames when the local code page cannot represent them.
const { workerData } = require('node:worker_threads');
const { Unzip, UnzipInflate } = require('fflate');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { archive, destination } = workerData;
const opened = new Set();
let count = 0,
  size = 0;
const zip = new Unzip((file) => {
  if (++count > 100000) throw Error('安装包文件过多');
  const parts = file.name.replace(/\/$/, '').split('/');
  if (
    parts[0] !== 'LightMao' ||
    parts.some(
      (part) =>
        !part || /[\\:\0]|[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),
    )
  )
    throw Error('安装包文件路径异常');
  const out = join(destination, ...parts);
  if (file.name.endsWith('/')) {
    fs.mkdirSync(out, { recursive: true });
    return;
  }
  fs.mkdirSync(dirname(out), { recursive: true });
  const fd = fs.openSync(out, 'wx');
  opened.add(fd);
  let bytes = 0;
  file.ondata = (error, chunk, final) => {
    if (error) throw error;
    size += chunk.length;
    bytes += chunk.length;
    if (size > 2 * 1024 ** 3) throw Error('安装包展开过大');
    fs.writeFileSync(fd, chunk);
    if (final) {
      if (file.originalSize != null && bytes !== file.originalSize) throw Error('文件长度不匹配');
      fs.closeSync(fd);
      opened.delete(fd);
    }
  };
  file.start();
});
zip.register(UnzipInflate);
const input = fs.openSync(archive, 'r');
try {
  for (;;) {
    const block = new Uint8Array(65536);
    const read = fs.readSync(input, block);
    zip.push(block.subarray(0, read), read === 0);
    if (!read) break;
  }
  if (opened.size || !count) throw Error('安装包不完整');
} finally {
  fs.closeSync(input);
  for (const fd of opened) fs.closeSync(fd);
}
