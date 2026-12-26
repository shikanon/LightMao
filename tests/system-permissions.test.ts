import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { systemPermissionIssue } from '../apps/agent/tool-feedback.ts';

const { macPermissions, windowsPermissions, privacyURL, createExitGuide } = createRequire(
  import.meta.url,
)('../apps/desktop/system-permissions.cjs');

test('only local access failures trigger system permission guidance', () => {
  for (const systemError of ['EACCES', 'EPERM']) {
    const meta = { systemError, failed: true };
    assert.equal(systemPermissionIssue('write_file', '', meta, true), 'files');
    assert.equal(systemPermissionIssue('read_file', '', meta, false), undefined);
    assert.equal(systemPermissionIssue('browser_open', '', meta, true), undefined);
    assert.equal(
      systemPermissionIssue('read_file', '', { ...meta, outcome: 'unknown' }, true),
      undefined,
    );
  }
  for (const text of [
    '项目只读',
    '需要管理员权限',
    '用户拒绝授权',
    'ENOENT: missing',
    'HTTP 403',
  ]) {
    assert.equal(systemPermissionIssue('write_file', text, {}, true), undefined);
  }
});

test('command guidance distinguishes OS diagnostics from unrelated or successful output', () => {
  const failed = { status: 'failed', failed: true };
  const check = (name: string, output: string) =>
    systemPermissionIssue(name, JSON.stringify({ output }), failed, true);
  assert.equal(check('powershell', '请求的操作需要提升。'), 'command');
  assert.equal(check('powershell', 'System.UnauthorizedAccessException'), 'command');
  assert.equal(check('bash', 'bash: /private/test: Permission denied'), 'command');
  assert.equal(check('process_read', 'EPERM: operation not permitted'), 'command');
  assert.equal(check('bash', 'git@example.org: Permission denied (publickey).'), undefined);
  assert.equal(check('powershell', 'HTTP 403 Forbidden'), undefined);
  assert.equal(check('computer_session', 'EACCES'), undefined);
  assert.equal(systemPermissionIssue('powershell', '{"output":"EPERM"}', {}, false), undefined);
  assert.equal(systemPermissionIssue('bash', '{"command":"echo EPERM"}', failed, true), undefined);
  assert.equal(systemPermissionIssue('bash', 'EPERM', failed, true), undefined);
});

test('Windows checks the main and Agent processes independently, ignoring other elevated processes', () => {
  const agent = process.pid + 1;
  const metrics = [
    { pid: agent + 1, integrityLevel: 'high' },
    { pid: process.pid, integrityLevel: 'medium' },
    { pid: agent, integrityLevel: 'low' },
  ];
  const app = { isPackaged: true, getAppMetrics: () => metrics };
  assert.deepEqual(windowsPermissions(app, agent), {
    platform: 'win32',
    main: 'medium',
    agent: 'low',
    installed: true,
  });
  metrics[1].integrityLevel = 'high';
  assert.equal(windowsPermissions(app, agent).main, 'high');
  assert.equal(windowsPermissions(app, agent).agent, 'low');
  metrics[2].integrityLevel = 'high';
  assert.equal(windowsPermissions(app, agent).agent, 'high');
  assert.equal(windowsPermissions(app, undefined).agent, 'unknown');
  assert.equal(windowsPermissions(app, agent + 2).agent, 'unknown');
  assert.equal(windowsPermissions({}, agent).main, 'unknown');
});

test('macOS permissions are checked without prompting and failures stay local to one permission', () => {
  const calls: (boolean | string)[] = [];
  const preferences = {
    isTrustedAccessibilityClient(prompt: boolean) {
      calls.push(prompt);
      return false;
    },
    getMediaAccessStatus(media: string) {
      calls.push(media);
      if (media === 'screen') throw Error('unavailable');
      return 'not-determined';
    },
  };
  assert.deepEqual(macPermissions(preferences), {
    platform: 'darwin',
    accessibility: 'denied',
    screen: 'unknown',
    microphone: 'not-determined',
  });
  assert.deepEqual(calls, [false, 'screen', 'microphone']);
  assert.deepEqual(
    macPermissions({
      isTrustedAccessibilityClient: () => true,
      getMediaAccessStatus: () => 'granted',
    }),
    { platform: 'darwin', accessibility: 'granted', screen: 'granted', microphone: 'granted' },
  );
});

test('only known Apple privacy panes can be opened', () => {
  for (const key of ['screen', 'accessibility', 'microphone', 'files'])
    assert.match(
      privacyURL(key),
      /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_[A-Za-z]+$/,
    );
  for (const invalid of ['__proto__', 'constructor', 'https://example.org/', ['screen'], null])
    assert.throws(() => privacyURL(invalid));
});

test('Windows exit guide respects cancellation and active tasks and locates the app on exit', async () => {
  const calls: string[] = [];
  let response = 0;
  let running = true;
  const guide = createExitGuide({
    app: {
      getPath: (key: string) => {
        assert.equal(key, 'exe');
        return 'LightMao.exe';
      },
      quit: () => calls.push('quit'),
    },
    dialog: { showMessageBox: async () => ({ response }) },
    shell: { showItemInFolder: (file: string) => calls.push(file) },
    busy: () => false,
    prepare: async () => {
      if (running) throw Object.assign(Error('busy'), { status: 409 });
      calls.push('idle');
    },
  });
  assert.equal(await guide(), 'cancel');
  response = 1;
  assert.equal(await guide(), 'busy');
  assert.deepEqual(calls, []);
  running = false;
  assert.deepEqual(await Promise.all([guide(), guide()]), ['quitting', 'busy']);
  assert.deepEqual(calls, ['idle', 'LightMao.exe', 'quit']);
});
