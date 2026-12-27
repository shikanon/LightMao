const { readFile, lstat, open, realpath } = require('node:fs/promises');
const { homedir } = require('node:os');
const { join, extname, isAbsolute, resolve, dirname, basename } = require('node:path');

function registerDesktopActions({ ipcMain, dialog, shell, clipboard, win, origin, agentRequest, dataDir }) {
  let selecting = false;
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  function trusted(event) {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin
    )
      throw new Error('Untrusted native action caller');
  }
  function validate(input, keys) {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some((k) => !keys.includes(k)) ||
      typeof input.token !== 'string' ||
      !/^[a-zA-Z0-9_-]{16,512}$/.test(input.token)
    )
      throw new Error('Invalid native action request');
  }
  function validateProjectPath(input) {
    validate(input, ['token', 'projectId', 'path', 'sessionId']);
    if (input.sessionId !== undefined &&
        (typeof input.sessionId !== 'string' || !uuid.test(input.sessionId)))
      throw new Error('Invalid session');
  }
  async function request(path, token, body) {
    const key = await readFile(join(dataDir, 'desktop-control.key'));
    if (key.length !== 32) throw new Error('Desktop control is unavailable');
    const response = await agentRequest(path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Lightmao-Desktop-Key': key.toString('hex'),
      },
      body: new Response(JSON.stringify(body)).body,
      signal: AbortSignal.timeout(15000),
    });
    const value = await response.json();
    return response.ok
      ? { ok: true, value }
      : { ok: false, status: response.status, error: value.error, code: value.code };
  }
  ipcMain.handle('lightmao:select-project-directory', async (event, input) => {
    trusted(event);
    if (selecting) return { ok: false, status: 409, error: '请先完成已经打开的文件夹选择窗口' };
    selecting = true;
    try {
      validate(input, ['token', 'access', 'projectId', 'createPath']);
      if (
        !['read', 'write'].includes(input.access) ||
        (input.projectId !== undefined && (typeof input.projectId !== 'string' || !uuid.test(input.projectId) ||
          input.createPath !== undefined))
      )
        throw new Error('Invalid project authorization');
      const session = await request('/local/native/session', input.token, { projectId: input.projectId });
      if (!session.ok) return session;
      if (input.projectId) {
        // Existing projects can renew access only to the directory recorded by the Agent.
        const directory = session.value.directory;
        if (!directory || !isAbsolute(directory))
          return { ok: false, status: 409, error: '无法确认项目绑定的目录，请更新本地 Agent 后重试' };
        const write = input.access === 'write';
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          message: write ? '允许 Agent 读写此项目目录？' : '允许 Agent 只读此项目目录？',
          detail: directory,
          buttons: [write ? '允许读写' : '允许只读', '取消'],
          defaultId: 1,
          cancelId: 1,
        });
        if (response !== 0) return { ok: true, value: null };
        return await request('/local/project-grants', input.token, {
          directory, access: input.access, projectId: input.projectId,
        });
      }
      // A typed path comes from the renderer, so obtain explicit native consent
      // for the resolved destination before granting access or creating anything.
      if (input.createPath !== undefined) {
        const path = input.createPath;
        if (input.access !== 'write' ||
            typeof path !== 'string' || path.length > 4096 || /[\p{Cc}\p{Bidi_Control}]/u.test(path) ||
            !(isAbsolute(path) || path.startsWith('~/')))
          return { ok: false, status: 400, error: '请输入项目目录的绝对路径，或选择文件夹' };
        const target = path.startsWith('~/') ? join(homedir(), path.slice(2)) : resolve(path);
        let directory;
        try {
          directory = await realpath(target);
        } catch (error) {
          const parent = error.code === 'ENOENT' && await realpath(dirname(target)).catch(() => null);
          if (!parent) return { ok: false, status: 400, error: '请确认上级文件夹存在且可访问' };
          directory = join(parent, basename(target));
        }
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          message: '允许 Agent 读写此项目目录？',
          detail: directory + '\n\n如果文件夹不存在，将在此位置创建。',
          buttons: ['允许读写', '取消'],
          defaultId: 1,
          cancelId: 1,
        });
        if (response !== 0) return { ok: true, value: null };
        return await request('/local/project-grants', input.token, {
          directory, access: 'write', prepareDirectory: true,
        });
      }
      const selection = await dialog.showOpenDialog(win, {
        title: input.access === 'write' ? '允许 Agent 读写此项目' : '允许 Agent 只读此项目',
        buttonLabel: input.access === 'write' ? '选择并允许读写' : '选择并允许只读',
        properties: process.platform === 'darwin' && input.access === 'write'
          ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
      });
      if (selection.canceled || !selection.filePaths.length) return { ok: true, value: null };
      return await request('/local/project-grants', input.token, {
        directory: selection.filePaths[0],
        access: input.access,
      });
    } catch {
      return { ok: false, status: 400, error: '目录选择未完成，请确认本地 Agent 在线后重试' };
    } finally {
      selecting = false;
    }
  });
  ipcMain.handle('lightmao:select-mcp-file', async (event, input) => {
    trusted(event);
    if (selecting) return { ok: false, status: 409, error: '请先完成已经打开的选择窗口' };
    selecting = true;
    try {
      validate(input, ['token', 'projectId']);
      if (!uuid.test(input.projectId)) throw new Error('Invalid project');
      const session = await request('/local/native/session', input.token, {});
      if (!session.ok) return session;
      const selection = await dialog.showOpenDialog(win, {
        title: '导入自包含的 MCP 插件文件',
        buttonLabel: '选择插件文件',
        properties: ['openFile'],
        filters: [{ name: 'Bundled JavaScript MCP server', extensions: ['cjs', 'mjs'] }],
      });
      if (selection.canceled || !selection.filePaths.length) return { ok: true, value: null };
      return await request('/local/mcp-file-grants', input.token, {
        projectId: input.projectId,
        path: selection.filePaths[0],
      });
    } catch {
      return { ok: false, status: 400, error: '插件选择未完成，请确认本地 Agent 在线后重试' };
    } finally {
      selecting = false;
    }
  });
  ipcMain.handle('lightmao:select-skill-directory', async (event, input) => {
    trusted(event);
    if (selecting) return { ok: false, status: 409, error: '请先完成已经打开的选择窗口' };
    selecting = true;
    try {
      validate(input, ['token', 'replaceId']);
      if (
        input.replaceId !== undefined &&
        (typeof input.replaceId !== 'string' || !/^local:[a-f0-9-]{36}$/.test(input.replaceId))
      )
        throw new Error('Invalid skill target');
      const session = await request('/local/native/session', input.token, {});
      if (!session.ok) return session;
      const selection = await dialog.showOpenDialog(win, {
        title: '导入本机 SKILL.md 技能包',
        buttonLabel: '预览技能包',
        properties: ['openDirectory'],
      });
      if (selection.canceled || !selection.filePaths.length) return { ok: true, value: null };
      return await request('/local/skill-directory-grants', input.token, {
        path: selection.filePaths[0],
        replaceId: input.replaceId,
      });
    } catch {
      return { ok: false, status: 400, error: '技能目录选择未完成，请确认本地 Agent 在线后重试' };
    } finally {
      selecting = false;
    }
  });
  async function projectPathAction(event, input, action) {
    trusted(event);
    try {
      validateProjectPath(input);
      if (
        typeof input.projectId !== 'string' || !uuid.test(input.projectId) ||
        (action === 'copy' && !input.path) ||
        (input.path !== undefined && (typeof input.path !== 'string' || input.path.length > 4096))
      )
        throw new Error('Invalid project path');
      const target = await request(
        `/local/projects/${input.projectId}/native-target`,
        input.token,
        { path: input.path, sessionId: input.sessionId },
      );
      if (!target.ok) return target;
      if (action === 'copy') clipboard.writeText(target.value.path);
      else shell.showItemInFolder(target.value.path);
      return { ok: true, value: null };
    } catch {
      return { ok: false, status: 400, error: '无法定位文件，请确认项目目录可用' };
    }
  }
  ipcMain.handle('lightmao:reveal-project-path', (event, input) => projectPathAction(event, input, 'reveal'));
  ipcMain.handle('lightmao:copy-project-path', (event, input) => projectPathAction(event, input, 'copy'));
  // Native, read-only preview for root Markdown files on Windows. The agent
  // resolves the authorized path. Never accept an absolute path from the page.
  if (process.platform === 'win32') ipcMain.handle('lightmao:preview-markdown', async (event, input) => {
    trusted(event);
    try {
      validateProjectPath(input);
      if (typeof input.projectId !== 'string' || !uuid.test(input.projectId) || typeof input.path !== 'string' ||
          !/^[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*\.(md|markdown)$/i.test(input.path) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(input.path))
        return { ok: false, status: 400, error: '请选择项目根目录的 Markdown 文件' };
      const resolveTarget = () => request(
        `/local/projects/${input.projectId}/native-target`, input.token, { path: input.path, sessionId: input.sessionId },
      );
      const target = await resolveTarget();
      if (!target.ok) return target;
      const path = target.value.path;
      const before = await lstat(path, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n)
        return { ok: false, status: 403, error: '仅支持普通文档' };
      if (before.size > 2097152n)
        return { ok: false, status: 413, error: 'Markdown 预览最大 2 MiB' };
      const file = await open(path, 'r');
      try {
        const unchanged = (stat) => stat.isFile() && stat.nlink === 1n &&
          stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size &&
          stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
        if (!unchanged(await file.stat({ bigint: true }))) throw Error('File changed');
        const bytes = Buffer.alloc(Number(before.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw Error('Short read');
          offset += bytesRead;
        }
        const current = await resolveTarget();
        if (!current.ok) return current;
        if (current.value.path !== path || !unchanged(await lstat(path, { bigint: true })))
          throw Error('Document changed');
        return { ok: true, value: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
      } finally {
        await file.close();
      }
    } catch {
      return { ok: false, status: 400, error: '无法读取文档，请确认文件为 UTF-8 格式并重试' };
    }
  });
  ipcMain.handle('lightmao:open-project-document', async (event, input) => {
    trusted(event);
    try {
      validateProjectPath(input);
      if (
        !uuid.test(input.projectId) ||
        typeof input.path !== 'string' ||
        input.path.length > 4096 ||
        !['.txt', '.md', '.markdown', '.json', '.csv'].includes(extname(input.path).toLowerCase())
      )
        return {
          ok: false,
          status: 400,
          error: '仅支持打开项目中的普通文本文档；代码可在工作台预览或文件管理器中定位',
        };
      const target = await request(
        `/local/projects/${input.projectId}/native-target`,
        input.token,
        { path: input.path, sessionId: input.sessionId },
      );
      if (!target.ok) return target;
      if (!(await lstat(target.value.path)).isFile())
        return { ok: false, status: 400, error: '请选择普通文本文档' };
      const error = await shell.openPath(target.value.path);
      return error
        ? { ok: false, status: 400, error: '默认应用未能打开文档，请在文件管理器中查看' }
        : { ok: true, value: null };
    } catch {
      return { ok: false, status: 400, error: '无法打开文档，请确认项目目录可用' };
    }
  });
}
module.exports = { registerDesktopActions };
