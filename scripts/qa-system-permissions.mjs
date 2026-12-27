import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { qaArtifactDirectory } from './verification-output.mjs';
import { desktopEntry, checkHidden } from './qa-desktop-launch.mjs';

const dir = await mkdtemp(join(tmpdir(), 'lightmao-permissions-'));
const output = await qaArtifactDirectory('system-permissions');
console.log(output);
const api = await createMockApi({ dataDir: dir, demo: true });
const signedOut = await createMockApi({ dataDir: join(dir, 'signed-out'), demo: false });
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(key)) delete env[key];
let desktop;
async function launch(login = false) {
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: desktopEntry,
    env: {
      ...env,
      LIGHTMAO_QA_PROFILE: join(dir, login ? 'fresh-profile' : 'profile'),
      LIGHTMAO_API_URL: (login ? signedOut : api).app.listeningOrigin,
      LIGHTMAO_DATA_DIR: login ? join(dir, 'signed-out') : dir,
      LIGHTMAO_USER_DATA_DIR: join(dir, login ? 'fresh-profile' : 'profile'),
    },
  });
  const page = await desktop.firstWindow();
  await checkHidden(desktop);
  page.setDefaultTimeout(12000);
  if (!login) await page.getByRole('navigation', { name: '主导航' }).waitFor();
  return page;
}
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  let page = await launch();
  const dialog = () => page.getByRole('dialog', { name: '系统权限检查' });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const settings = async () => {
    await desktop.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().getMenuItemById('settings').click(),
    );
    await button('检查系统权限').click();
    await dialog().waitFor();
  };
  assert.equal(await dialog().count(), 0);
  await page.screenshot({ path: join(output, 'first.png') });
  await settings();
  await dialog().locator('.os-item').first().waitFor();
  if (process.platform === 'win32') {
    // Check the real, running pair when this suite runs on Windows.
    const status = await page.evaluate(() => window.lightmaoDesktop.systemPermissions.check());
    assert.equal(status.platform, 'win32');
    assert.notEqual(status.main, 'unknown');
    assert.equal(status.agent, status.main);
    assert.equal(await dialog().locator('.os-item').count(), 1);
    assert.equal(await dialog().locator('.os-state').getAttribute('data-state'), status.main);
  }
  if (process.platform === 'darwin') {
    assert.equal(await dialog().locator('.os-item').count(), 4);
    // Record the settings target without changing the host's privacy preferences.
    await desktop.evaluate(({ shell }) => {
      shell.openExternal = async (url) => {
        globalThis.pane = url;
      };
    });
    const approved = dialog()
      .locator('summary')
      .filter({ hasText: /已允许/ });
    if (!(await button('打开辅助功能设置').isVisible())) await approved.click();
    await button('打开辅助功能设置').click();
    assert.match(await desktop.evaluate(() => globalThis.pane), /Privacy_Accessibility$/);
    await desktop.evaluate(({ systemPreferences }) => {
      systemPreferences.isTrustedAccessibilityClient = () => false;
      systemPreferences.getMediaAccessStatus = () => 'denied';
    });
    await button('重新检查').click();
    await dialog().locator('.os-state[data-state=denied]').nth(2).waitFor();
    await page.screenshot({ path: join(output, 'missing-simulated.png') });
    await desktop.evaluate(({ systemPreferences }) => {
      systemPreferences.isTrustedAccessibilityClient = () => true;
      systemPreferences.getMediaAccessStatus = () => 'granted';
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await approved.filter({ hasText: '已允许 3 项' }).waitFor();
    assert.equal(await dialog().locator('.os-state[data-state=manual]').innerText(), '按需授权');
    assert.equal(await button('打开辅助功能设置').isVisible(), false);
    await approved.click();
    await dialog().locator('.os-state[data-state=granted]').nth(2).waitFor();
  }
  await button('完成').click();
  await dialog().waitFor({ state: 'hidden' });
  await desktop.close();
  page = await launch();
  assert.equal(await dialog().count(), 0);
  // Simulate a denied file operation on the live task stream without touching OS permissions.
  const [tool] = createProjectTools(dir, ['list_files'], {
    async file() {
      throw Object.assign(Error('目录不可访问'), { code: 'EACCES' });
    },
  });
  const result = await tool.execute('denied', {});
  assert.equal(result.details.failed, true);
  const detail = new ToolContextArchive(api.store).save(
    { ownerId: 'qa', projectId: 'qa', sessionId: 'qa', runId: 'qa' },
    { id: 'denied', name: tool.name, arguments: {} },
    result,
    true,
    new Date().toISOString(),
  );
  assert.equal(detail.systemPermission, 'files');
  await page.locator('button.new-chat').click();
  await page.evaluate((detail) => {
    const original = window.fetch;
    window.fetch = async (path, init) => {
      const match = String(path).match(/\/local\/runs\/([^/]+)\/stream\?/);
      if (!match) return original(path, init);
      const runId = match[1];
      return new Response(
        new ReadableStream({
          start(controller) {
            let seq = 0;
            window.sendPermissionEvent = (extra) => {
              const receipt = extra ?? detail;
              const data = { name: receipt.name, isError: receipt.isError, detail: receipt };
              const event = {
                runId: extra ? runId + '-' + extra.id : runId,
                seq: ++seq,
                id: runId + ':' + seq,
                type: 'tool.finished',
                at: new Date().toISOString(),
                data,
              };
              controller.enqueue(
                new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'),
              );
            };
          },
        }),
      );
    };
  }, detail);
  await page.getByRole('textbox', { name: '发送消息', exact: true }).fill('查看目录');
  await button('发送消息').click();
  await page.waitForFunction(() => !!window.sendPermissionEvent);
  await page.evaluate(() => window.sendPermissionEvent());
  await dialog()
    .getByText(/任务访问文件或文件夹时被拒绝/)
    .waitFor();
  await dialog().locator('.os-item').first().waitFor();
  await page.screenshot({ path: join(output, 'task-denied.png') });
  await button('返回对话').click();
  await page.evaluate(() => window.sendPermissionEvent());
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.equal(await dialog().count(), 0);
  if (process.platform === 'darwin') {
    await desktop.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('lightmao:system-permissions');
      ipcMain.handle('lightmao:system-permissions', () => ({
        platform: 'win32', main: 'medium', agent: 'medium', installed: true,
      }));
    });
    const cases = [
      ['policy', 'UnauthorizedAccessException PSSecurityException', undefined],
      ['port', 'EPERM [WinError 10013]', undefined],
      ['access', '[WinError 5] Access is denied', 'command'],
      ['elevation', '[WinError 740] The requested operation requires elevation', 'elevation'],
    ];
    for (const [id, outputText, expected] of cases) {
      const receipt = new ToolContextArchive(api.store).save(
        { ownerId: 'qa', projectId: 'qa', sessionId: 'qa', runId: id },
        { id, name: 'powershell', arguments: {} },
        { content: [{ type: 'text', text: JSON.stringify({ output: outputText }) }],
          details: { failed: true, status: 'failed', shellAccess: 'full' } },
        true, new Date().toISOString(),
      );
      assert.equal(receipt.systemPermission, expected);
      await page.evaluate((receipt) => window.sendPermissionEvent(receipt), receipt);
      if (!expected) {
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        assert.equal(await dialog().count(), 0);
        continue;
      }
      await dialog().locator('.os-steps summary').waitFor();
      assert.equal(await button('定位应用并退出…').isVisible(), expected === 'elevation');
      await page.screenshot({ path: join(output, 'windows-' + id + '.png') });
      await button('返回对话').click();
    }
  }
  await settings();
  await button('重新检查').click();
  await dialog().locator('.os-item').first().waitFor();
  await page.screenshot({ path: join(output, 'settings.png') });
  await page.keyboard.press('Escape');
  await dialog().waitFor({ state: 'hidden' });
  if (process.platform === 'darwin') {
    // Exercise Windows presentation on macOS without exiting or issuing UAC requests.
    await desktop.evaluate(({ ipcMain }) => {
      globalThis.levels = { main: 'medium', agent: 'medium' };
      ipcMain.removeHandler('lightmao:system-permissions');
      ipcMain.handle('lightmao:system-permissions', (_, action) =>
        action === 'check' ? { platform: 'win32', ...globalThis.levels, installed: true } : 'busy',
      );
    });
    await button('检查系统权限').click();
    await dialog().locator('.os-steps summary').waitFor();
    assert.equal(await button('定位应用并退出…').isVisible(), false);
    await dialog().locator('.os-steps summary').click();
    await button('定位应用并退出…').waitFor();
    assert.equal(await dialog().locator('.os-item').count(), 1);
    assert.equal(await dialog().locator('.os-state').innerText(), '普通权限');
    assert.equal(await dialog().getByRole('alert').count(), 0);
    await page.screenshot({ path: join(output, 'windows-simulated.png') });
    await button('定位应用并退出…').click();
    await dialog().getByRole('alert').waitFor();
    for (const [agent, state] of [
      ['high', 'high'],
      ['medium', 'mismatch'],
      ['unknown', 'unknown'],
    ]) {
      await desktop.evaluate((_, agent) => {
        globalThis.levels = { main: 'high', agent };
      }, agent);
      await button('重新检查').click();
      await dialog()
        .locator('.os-state[data-state="' + state + '"]')
        .waitFor();
      assert.equal(await dialog().locator('.os-item').count(), 1);
      assert.equal(await button('定位应用并退出…').count(), 0);
      assert.equal(await dialog().getByRole('alert').count(), state === 'high' ? 0 : 1);
      await page.screenshot({ path: join(output, 'windows-simulated-' + state + '.png') });
    }
  } else await button('检查系统权限').click();
  await button('完成').click();
  await dialog().waitFor({ state: 'hidden' });
  await desktop.close();
  await signedOut.app.listen({ host: '127.0.0.1', port: 0 });
  page = await launch(true);
  await button('登录').waitFor();
  assert.equal(await dialog().count(), 0);
  await page.screenshot({ path: join(output, 'before-login.png') });
  console.log('System permissions QA passed');
} finally {
  await desktop?.close();
  await api.app.close();
  await signedOut.app.close();
  await rm(dir, { recursive: true, force: true });
}
