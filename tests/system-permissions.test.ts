import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { systemPermissionIssue, toolFeedback } from '../apps/agent/tool-feedback.ts';

test('failed file operations distinguish path scope, worker restrictions, OS access and missing files', () => {
  const hint = (code: string, fileScope = 'full', outcome = 'failed') =>
    toolFeedback('read_file', 'error', { code, outcome, fileScope, failed: true }, true)!.hint;
  assert.match(hint('PROJECT_PATH_FORBIDDEN', 'project'), /相对路径/);
  assert.match(hint('PROJECT_PATH_FORBIDDEN', 'subtask'), /主 Agent/);
  assert.match(hint('PROJECT_PATH_FORBIDDEN'), /已有全部权限/);
  assert.match(hint('WINDOWS_DRIVE_RELATIVE'), /D:\//);
  assert.match(hint('EPERM'), /操作系统/);
  assert.match(hint('ERR_ACCESS_DENIED'), /执行环境/);
  assert.match(hint('ENOENT'), /list_files/);
  assert.match(hint('FILE_AUTH_CHANGED'), /当前授权/);
  assert.doesNotMatch(hint('EPERM', 'full', 'unknown'), /操作系统/);
  const untrusted = JSON.stringify({ code: 'EPERM', fileScope: 'full', failed: true });
  assert.equal(toolFeedback('read_file', untrusted, {}, false), undefined);
  assert.doesNotMatch(toolFeedback('read_file', untrusted, {}, true)!.hint, /操作系统/);
});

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
  assert.equal(check('bash', 'bash: /private/test: Permission denied'), undefined);
  assert.equal(check('process_read', 'EPERM: operation not permitted'), process.platform === 'win32' ? 'command' : undefined);
  assert.equal(check('bash', 'git@example.org: Permission denied (publickey).'), undefined);
  assert.equal(check('powershell', 'HTTP 403 Forbidden'), undefined);
  assert.equal(check('computer_session', 'EACCES'), undefined);
  assert.equal(systemPermissionIssue('powershell', '{"output":"EPERM"}', {}, false), undefined);
  assert.equal(systemPermissionIssue('bash', '{"command":"echo EPERM"}', failed, true), undefined);
  assert.equal(systemPermissionIssue('bash', 'EPERM', failed, true), undefined);
});

test('macOS execution errors stay actionable for the model without suggesting folder authorization',
  { skip: process.platform !== 'darwin' }, () => {
  const meta = { status: 'failed', failed: true, shellAccess: 'full', exit_code: 1 };
  const receipt = JSON.stringify({
    output: 'frame 450/900\n/bin/bash: /bin/ps: Operation not permitted\n0\n',
    exit_code: 1,
  });
  for (const name of ['bash', 'process_read', 'process_write']) {
    assert.equal(systemPermissionIssue(name, receipt, meta, true), undefined);
    assert.equal(systemPermissionIssue(name, '{}', { ...meta, code: 'EPERM' }, true), undefined);
    const feedback = toolFeedback(name, receipt, meta, true)!;
    assert.equal(feedback.task, 'failed');
    assert.match(feedback.hint, /程序执行.*process_list.*process_read/);
    assert.doesNotMatch(feedback.hint, /目录|系统设置|文件夹/);
  }
  assert.equal(systemPermissionIssue('read_file', '', { systemError: 'EPERM', failed: true }, true), 'files');
});

test('missing executables take precedence over unrelated permission warnings in shell receipts', () => {
  const meta = { status: 'failed', failed: true, shellAccess: 'full', exit_code: 127 };
  const output = [
    'sandbox_extension_issue_file failed for /usr/bin: 1 (Operation not permitted)',
    'EPERM: operation not permitted',
    '/bin/bash: line 4: ffprobe: command not found',
  ].join('\n');
  for (const tool of ['bash', 'process_read']) {
    const text = JSON.stringify({ output, exit_code: 127 });
    const feedback = toolFeedback(tool, text, meta, true);
    assert.equal(feedback?.task, 'failed');
    assert.match(feedback!.hint, /ffprobe.*command -v.*PATH/);
    assert.doesNotMatch(feedback!.hint, /权限|网络|端口/);
    assert.equal(systemPermissionIssue(tool, text, meta, true), undefined);
  }
  const denied = JSON.stringify({ output: '/path/input: Operation not permitted' });
  const hint = toolFeedback('bash', denied, { ...meta, exit_code: 1 }, true)!.hint;
  assert.match(hint, /访问权限/);
  assert.doesNotMatch(hint, /网络|端口|代理/);
});

test('shell diagnostics distinguish network policy, OS errors and conflicts without granting access', () => {
  const output = JSON.stringify({ status: 'failed', stage: 'loopback_bind', code: 'EPERM' });
  const receipt = JSON.stringify({ output });
  const failed = { status: 'failed', failed: true };
  const hint = (shellAccess: string, log = output) => toolFeedback('bash', JSON.stringify({ output: log }),
    { ...failed, shellAccess }, true)!.hint;
  assert.match(hint('full'), /已用全部权限/);
  assert.match(hint('sandbox'), /限制外连/);
  assert.match(hint('native', 'WinError 10013'), /系统用户终端/);
  assert.match(hint('full', 'EADDRINUSE'), /端口已被占用/);
  assert.match(hint('full', 'curl: (60) SSL certificate problem'), /保留证书验证/);
  if (process.platform === 'darwin') {
    const missingIssuer = 'curl: (60) SSL certificate problem: unable to get local issuer certificate';
    assert.match(hint('full', missingIssuer), /CURL_SSL_BACKEND=secure-transport/);
    assert.doesNotMatch(hint('sandbox', missingIssuer), /CURL_SSL_BACKEND/);
  }
  assert.doesNotMatch(hint('native', 'Permission denied (publickey).'), /系统用户终端/);
  assert.equal(systemPermissionIssue('bash', receipt, failed, true), undefined);
  assert.equal(systemPermissionIssue('bash', receipt, { ...failed, code: 'EACCES' }, true), undefined);
  assert.equal(toolFeedback('bash', receipt, { shellAccess: 'full' }, false), undefined);
  assert.doesNotMatch(toolFeedback('bash', receipt, { ...failed, shellAccess: 'full', outcome: 'unknown' }, true)!.hint, /已用全部权限/);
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
