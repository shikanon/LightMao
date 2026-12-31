const { createHash, randomUUID } = require('node:crypto');
const {
  existsSync,
  readFileSync,
  mkdirSync,
  openSync,
  closeSync,
  writeFileSync,
  fsyncSync,
  renameSync,
  rmSync,
  fstatSync,
  constants,
} = require('node:fs');
const { join } = require('node:path');

const defaultApiUrl = 'https://api.lightmao.tensorbytes.com';
const defaultLocalUrl = 'http://127.0.0.1:4318';
const legacyUrl = 'https://lightmao.tensorbytes.com';
const loopback = (hostname) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
const maxSettingsBytes = 256 * 1024;

const fail = (status, error) => {
  throw Object.assign(new Error(error), { status });
};
function backendURL(value) {
  if (typeof value !== 'string' || value.length > 2048 || !value.trim())
    fail(400, '请输入环境地址');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    fail(400, '请输入有效的环境地址');
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
    fail(400, '环境地址只能包含协议、主机和端口');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname)))
    fail(400, '远程环境需要 HTTPS。本机地址可以使用 HTTP。');
  return url.origin;
}
const namespace = (url) => createHash('sha256').update(backendURL(url)).digest('hex');
// Only the human-facing address field accepts a bare host. Persist canonical origins.
function environmentURL(value) {
  if (typeof value !== 'string' || !value.trim()) fail(400, '请输入环境地址');
  const address = value.trim();
  if (/^https?:\/\//i.test(address)) return backendURL(address);
  if (/[\s/@?#\\]/.test(address.replace(/\/$/, ''))) fail(400, '请输入有效的环境地址');
  const origin = backendURL('https://' + address);
  return loopback(new URL(origin).hostname) ? backendURL('http://' + address) : origin;
}

function localAddress(value) {
  const url = backendURL(value);
  if (!loopback(new URL(url).hostname)) fail(400, '本地环境请使用 127.0.0.1、localhost 或 [::1]');
  return url;
}

function customEnvironment(name, url) {
  if (typeof name !== 'string' || name.length > 40 || /[\p{Cc}\p{Cf}]/u.test(name))
    fail(400, '请输入 40 个字符以内的环境名称');
  if (['官方环境', '本地环境'].includes(name.trim())) fail(400, '请使用与预设环境不同的名称');
  return { name: name.trim(), url: backendURL(url) };
}

function environments({ localUrl, custom }, activeUrl) {
  const list = [
    { kind: 'official', name: '官方环境', url: defaultApiUrl },
    { kind: 'local', name: '本地环境', url: localUrl },
    ...custom.map(({ name, url }) => ({ kind: 'custom', name: name || new URL(url).host, url })),
  ];
  if (activeUrl && !list.some((item) => item.url === activeUrl))
    list.push({ kind: 'custom', name: new URL(activeUrl).host, url: activeUrl });
  return list;
}

function settingsFor(url, revision, localUrl = defaultLocalUrl, saved = []) {
  const custom = saved.map((item) => customEnvironment(item.name, item.url));
  const urls = new Set([defaultApiUrl, localUrl, ...custom.map((item) => item.url)]);
  if (urls.size !== custom.length + 2) fail(400, '此地址已在环境列表中');
  // Old single-address files have no list. Keep the original origin and its data.
  if (!urls.has(url)) custom.push(customEnvironment(url === legacyUrl ? '原有环境' : '', url));
  return { url, revision, localUrl, custom };
}

class BackendSettings {
  constructor(directory) {
    this.directory = directory;
    this.path = join(directory, 'backend-settings.json');
  }
  read() {
    let fd;
    try {
      fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > maxSettingsBytes)
        fail(500, '后端设置文件无效');
      const value = JSON.parse(readFileSync(fd, 'utf8'));
      if (!Number.isSafeInteger(value.revision) || value.revision < 0)
        fail(500, '后端设置版本无效');
      return settingsFor(
        backendURL(value.url),
        value.revision,
        localAddress(value.localUrl ?? defaultLocalUrl),
        value.custom,
      );
    } catch (error) {
      if (error.code === 'ENOENT') {
        // Earlier installations used an implicit URL and have no settings file.
        const previous = join(this.directory, 'workspaces', namespace(legacyUrl), 'local.sqlite');
        return settingsFor(existsSync(previous) ? legacyUrl : defaultApiUrl, 0);
      }
      throw Object.assign(
        new Error('环境配置无法读取，请检查用户资料目录中的 backend-settings.json'),
        { status: 500 },
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  current(revision) {
    const current = this.read();
    if (!Number.isSafeInteger(revision) || revision !== current.revision)
      fail(409, '环境配置已更改，请重新打开环境列表');
    return current;
  }
  edit(input, activeUrl) {
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some(
        (key) => !['revision', 'action', 'previousUrl', 'name', 'url'].includes(key),
      )
    )
      fail(400, '环境配置参数无效');
    const { revision, previousUrl, action } = input;
    const current = this.current(revision);
    const { url, custom } = current;
    let { localUrl } = current;
    const index = custom.findIndex((item) => item.url === previousUrl);
    const local = previousUrl === localUrl;
    if (previousUrl !== undefined && !local && index < 0) fail(400, '无法修改此环境');
    let selectedUrl = activeUrl;
    if (action === 'remove') {
      if (index < 0 || previousUrl === activeUrl || previousUrl === url)
        fail(400, '只能移除未使用的自定义环境');
      custom.splice(index, 1);
    } else if (action === 'save') {
      selectedUrl = environmentURL(input.url);
      if (
        previousUrl &&
        (previousUrl === activeUrl || previousUrl === url) &&
        previousUrl !== selectedUrl
      )
        fail(400, '请先切换到其他环境，再修改此地址');
      if (local) localUrl = localAddress(selectedUrl);
      else {
        const item = customEnvironment(input.name, selectedUrl);
        if (index < 0) custom.push(item);
        else custom[index] = item;
      }
    } else fail(400, '环境配置操作无效');
    this.write(settingsFor(url, revision + 1, localUrl, custom));
    return selectedUrl;
  }
  save(url, revision) {
    const normalized = backendURL(url),
      current = this.current(revision);
    if (normalized === current.url) return { ...current, changed: false };
    const next = settingsFor(normalized, revision + 1, current.localUrl, current.custom);
    this.write(next);
    return { ...next, changed: true };
  }
  write(next) {
    if (!Number.isSafeInteger(next.revision)) fail(500, '环境配置版本无效');
    const data = JSON.stringify(next) + '\n';
    if (Buffer.byteLength(data) > maxSettingsBytes)
      fail(400, '环境列表已满，请先移除不再使用的环境');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const path = this.path + '.' + randomUUID() + '.tmp';
    let fd;
    try {
      fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      writeFileSync(fd, data);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(path, this.path);
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(path, { force: true });
    }
  }
}
async function probeBackend(value, localOnly = false) {
  const origin = environmentURL(value),
    url = localOnly ? localAddress(origin) : origin,
    start = Date.now();
  let response;
  try {
    response = await fetch(url + '/api/health', {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    if (error.cause?.code === 'ERR_TLS_CERT_ALTNAME_INVALID')
      fail(502, '服务证书与环境地址不匹配，请核对地址或联系管理员。');
    if (loopback(new URL(url).hostname))
      fail(502, '无法连接本机服务，请确认服务已启动并检查端口。');
    fail(502, '无法连接此环境，请检查地址、网络和 HTTPS 证书。');
  }
  if (!response.ok) {
    await response.body?.cancel();
    fail(502, '连接检查未通过，请确认服务地址是否正确。');
  }
  const reader = response.body?.getReader();
  if (!reader) fail(502, '服务没有返回连接信息');
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 32768) fail(502, '服务返回的连接信息过长');
      parts.push(Buffer.from(part.value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    fail(502, '此地址未提供 LightMao 服务');
  }
  if (
    !data ||
    data.service !== 'LightMao API' ||
    data.ok !== true ||
    (data.protocolVersion !== undefined && data.protocolVersion !== 1)
  )
    fail(502, '此服务与当前版本的 LightMao 不兼容');
  if (loopback(new URL(url).hostname) && data.demoAllowed)
    fail(502, '请先关闭本机服务的免密演示登录。');
  return {
    url,
    service: 'LightMao API',
    protocolVersion: data.protocolVersion || 1,
    durationMs: Date.now() - start,
  };
}
module.exports = {
  defaultApiUrl,
  defaultLocalUrl,
  legacyUrl,
  BackendSettings,
  backendURL,
  environments,
  namespace,
  probeBackend,
};
