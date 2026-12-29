const { BrowserError } = require('./builtin-browser.cjs');

// An unfocused WebContentsView can silently drop sendInputEvent. Emulate
// document focus for this one action only, without raising any native window.
// The chooser shares this session so an upload click never double-attaches.
async function withInputSession(contents, background, run) {
  const client = contents.debugger;
  if (client.isAttached()) throw new BrowserError('当前网页正在调试，请先断开调试器再操作。');
  client.attach('1.3');
  try {
    if (background) await client.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    return await run();
  } finally {
    if (!contents.isDestroyed?.() && background && client.isAttached())
      await client.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    if (!contents.isDestroyed?.() && client.isAttached()) client.detach();
  }
}

// Electron's WebContentsView does not implement Chromium's native directory
// enumeration callback. Supply a browser-backed FileList instead. File contents
// are never serialized into JS or IPC. The page gets relative names only.
async function selectFolder(client, backendNodeId, folder, check, request) {
  const { join, dirname, relative, sep } = require('node:path');
  const { opendir } = require('node:fs/promises');
  const pending = [folder], files = [];
  while (pending.length) {
    check();
    const path = pending.pop();
    for await (const entry of await opendir(path)) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile()) files.push(file);
      else throw new BrowserError('目录包含链接或特殊文件。未选择目录。');
    }
  }
  if (!files.length) throw new BrowserError('目录为空。未发送。');
  check();
  const names = files.map(file => relative(dirname(folder), file).split(sep).join('/'));
  const objectGroup = 'lightmao-directory';
  try {
    const { object } = await client.sendCommand('DOM.resolveNode', { backendNodeId, objectGroup });
    const temporary = await client.sendCommand('Runtime.callFunctionOn', {
      objectId: object.objectId, objectGroup,
      functionDeclaration: function () {
        const input = this.ownerDocument.createElement('input');
        input.type = 'file';
        input.multiple = true;
        return input;
      }.toString(),
    });
    check();
    if (temporary.exceptionDetails || !temporary.result?.objectId)
      throw new BrowserError('无法为此页面准备目录，请使用独立网页的目录上传。');
    request._acted = true;
    request._filesDispatched = true;
    await client.sendCommand('DOM.setFileInputFiles', { objectId: temporary.result.objectId, files });
    check();
    const selected = await client.sendCommand('Runtime.callFunctionOn', {
      objectId: object.objectId, objectGroup, returnByValue: true,
      arguments: [{ objectId: temporary.result.objectId }, { value: names }],
      functionDeclaration: function (input, names) {
        if (!this.isConnected || this.disabled || !this.webkitdirectory || input.files.length !== names.length)
          return false;
        const items = Array.from(input.files);
        if (items.some((file, i) => file.name !== names[i].split('/').pop())) return false;
        items.forEach((file, i) => Object.defineProperty(file, 'webkitRelativePath', { value: names[i] }));
        this.files = input.files;
        const ok = this.files.length === items.length &&
          Array.from(this.files).every((file, i) => file.webkitRelativePath === names[i]);
        if (!ok) return false;
        this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }.toString(),
    });
    return { count: names.length, verified: !selected.exceptionDetails && selected.result.value === true,
      mode: 'directory-list' };
  } finally {
    if (client.isAttached()) await client.sendCommand('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {});
  }
}

// Bind one chooser to the current tab and document. No file bytes, paths or
// debugger methods pass through the web page or the workbench renderer.
async function selectFiles(contents, request, trigger, current, framePath = []) {
  const { files, origin } = request.input;
  const client = contents.debugger;
  const { promise, resolve } = Promise.withResolvers();
  let timer, activation, frame, triggered = false;
  const directory = request.input.directory === true;
  const chooser = (_event, method, params) => {
    if (triggered && method === 'Page.fileChooserOpened' && params.frameId === frame) resolve(params);
  };
  const cancel = () => resolve(undefined);
  try {
    await client.sendCommand('Page.enable');
    let tree = (await client.sendCommand('Page.getFrameTree')).frameTree;
    for (const index of framePath) tree = tree?.childFrames?.[index];
    if (!tree) throw new BrowserError('上传所在框架已改变，请重新观察控件。');
    frame = tree.frame.id;
    client.on('message', chooser);
    client.once('detach', cancel);
    await client.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
    const check = () => {
      if (!current() || new URL(contents.getURL()).origin !== origin)
        throw new BrowserError('页面已改变，未选择文件。请重新观察上传控件。');
    };
    check();
    timer = setTimeout(cancel, request.input.chooserWaitMs ?? 30000);
    triggered = true;
    await trigger();
    // Chromium expires transient activation in ~5 s. Keep the requested
    // chooser eligible while a site prepares its input, without replaying
    // any click. Never continue on a different document.
    if (request._acted) activation = setInterval(() => {
      if (!current() || contents.isDestroyed()) return cancel();
      void client.sendCommand('Runtime.evaluate', { expression: 'void 0', userGesture: true }).catch(cancel);
    }, 2500);
    const target = await promise;
    if (!target?.backendNodeId)
      throw new BrowserError('未检测到文件选择框，未发送文件。请重新观察并选取 UPLOAD 控件或直接打开选文件的按钮。');
    const { node } = await client.sendCommand('DOM.describeNode', { backendNodeId: target.backendNodeId });
    const attributes = (node.attributes || []).filter((_, i) => !(i % 2));
    if (directory !== attributes.includes('webkitdirectory'))
      throw new BrowserError('目录控件需要 directory，普通文件控件需要 path 或 paths。未发送文件。');
    if (files.length > 1 && target.mode !== 'selectMultiple')
      throw new BrowserError('该控件只支持单个文件。请一次选择一个文件。');
    check();
    clearInterval(activation);
    if (directory) return await selectFolder(client, target.backendNodeId, files[0], check, request);
    request._acted = true;
    request._filesDispatched = true;
    await client.sendCommand('DOM.setFileInputFiles', { backendNodeId: target.backendNodeId, files });
  } finally {
    clearTimeout(timer);
    clearInterval(activation);
    client.off('message', chooser);
    client.off('detach', cancel);
    if (client.isAttached())
      await client.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }
}
module.exports = { selectFiles, withInputSession };
