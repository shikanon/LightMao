import test from 'node:test';
import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { windowsShellEnvironment } from '../apps/agent/windows-shell.ts';
import { checkWindowsFilePermissions, windowsWorkerRoot } from '../apps/agent/windows-file-permissions.ts';
import { systemPermissionIssue, toolFeedback } from '../apps/agent/tool-feedback.ts';

const home = 'D:\\Users\\测试 名字';
const bin = 'C:\\Program Files\\LightMao\\runtime\\search';
const source = {
  PATH: '"%LocalAppData%\\Tools";%SystemRoot%\\System32;.;relative;C:\\Tools;c:\\tools;%PRIVATE_KEY%',
  SysTemRoot: 'C:\\Windows', APPDATA: home + '\\AppData\\Roaming',
  LocalAppData: home + '\\AppData\\Local', PSModulePath: 'C:\\Modules',
  HomeDrive: 'D:', HomePath: '\\Users\\测试 名字', UserProfile: home,
  HTTPS_PROXY: 'http://127.0.0.1:8888', http_proxy: 'proxy.test:8080',
  no_proxy: 'intranet.test,localhost', SSL_CERT_FILE: 'C:\\Corp\\root.pem',
  Node_Extra_CA_Certs: 'C:\\Corp\\node.pem', REQUESTS_CA_BUNDLE: 'C:\\Corp\\py.pem',
  PRIVATE_KEY: 'C:\\secret-canary', ARK_API_KEY: 'secret-canary', NODE_OPTIONS: '--require secret-canary',
  ELECTRON_RUN_AS_NODE: '1', NODE_TLS_REJECT_UNAUTHORIZED: '0', GIT_SSL_NO_VERIFY: '1',
};

test('Windows full shell inherits user paths and network settings without forwarding secrets or TLS overrides', () => {
  const env = windowsShellEnvironment(source, home, true, bin);
  assert.equal(env.USERPROFILE, home);
  assert.equal(env.LOCALAPPDATA, source.LocalAppData);
  assert.equal(env.APPDATA, source.APPDATA);
  assert.equal(env.PSModulePath, source.PSModulePath);
  assert.equal(env.HOMEDRIVE, source.HomeDrive);
  assert.equal(env.HOMEPATH, source.HomePath);
  assert.equal(env.HTTP_PROXY, 'http://' + source.http_proxy);
  assert.equal(env.HTTPS_PROXY, source.HTTPS_PROXY);
  assert.equal(env.NO_PROXY, 'intranet.test,localhost,127.0.0.1,::1,[::1]');
  assert.equal(env.SSL_CERT_FILE, source.SSL_CERT_FILE);
  assert.equal(env.NODE_EXTRA_CA_CERTS, source.Node_Extra_CA_Certs);
  assert.equal(env.REQUESTS_CA_BUNDLE, source.REQUESTS_CA_BUNDLE);
  assert.deepEqual(env.PATH?.split(';'), [
    source.LocalAppData + '\\Tools', 'C:\\Windows\\System32', 'C:\\Tools', 'C:\\Windows',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0', bin, home + '\\.local\\bin', source.APPDATA + '\\npm',
  ]);
  assert.doesNotMatch(JSON.stringify(env), /secret-canary|ELECTRON_RUN_AS_NODE|NODE_TLS_REJECT|GIT_SSL_NO_VERIFY/);
  const restricted = windowsShellEnvironment(source, 'C:\\scratch', false, bin);
  assert.equal(restricted.USERPROFILE, 'C:\\scratch');
  assert.doesNotMatch(JSON.stringify(restricted), /测试|APPDATA|PSModulePath|_PROXY|SSL_CERT_FILE|CA_CERTS|CA_BUNDLE/);
  for (const value of ['http://name:secret-canary@proxy.test', 'http://proxy.test/path?secret-canary',
    'http://proxy.test/secret-canary', 'invalid host', 'file:///private']) {
    const env = windowsShellEnvironment({ HTTPS_PROXY: value }, home, true, bin);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.NODE_USE_ENV_PROXY, undefined);
  }
});

test('Windows paths support comma-containing folders and explicitly authorized volume/share roots only', () => {
  for (const path of ['C:\\Users\\张三, 工作\\项目', '\\\\nas\\team share\\文件', 'D:\\local,work']) {
    assert.equal(windowsWorkerRoot(path, false), true, path);
  }
  for (const root of ['D:\\', '\\\\host\\share', '\\\\nas.local\\share\\']) {
    assert.equal(windowsWorkerRoot(root, false), false, root);
    assert.equal(windowsWorkerRoot(root, true), true, root);
  }
  for (const root of ['D:', 'D:relative', 'local', '*', 'D:\\a\\..\\b', 'D:\\a*', 'C:\\a:b',
    '\\\\?\\C:\\temp', '\\\\.\\pipe\\demo', '\\\\host', 'D:\\a\0dir']) {
    assert.equal(windowsWorkerRoot(root, true), false, root);
  }
});

test('Windows file workers verify actual scopes and continue rejecting wider parent or process grants', () => {
  for (const root of ['D:\\', 'D:\\some, folder', '\\\\host\\share\\']) {
    for (const writable of [true, false]) {
      const grant = (scope: string, path?: string) =>
        path === root && (scope === 'fs.read' || (scope === 'fs.write' && writable));
      checkWindowsFilePermissions(root, writable, { has: grant });
      for (const extra of ['fs.read', 'fs.write', 'child', 'addons', 'worker']) {
        assert.throws(() => checkWindowsFilePermissions(root, writable, {
          has: (scope, path) => grant(scope, path) || scope === extra,
        }), { code: 'FILE_WORKER_SCOPE' });
      }
      assert.throws(() => checkWindowsFilePermissions(root, !writable, { has: grant }), { code: 'FILE_WORKER_SCOPE' });
      if (win32.dirname(root) !== root) {
        assert.throws(() => checkWindowsFilePermissions(root, writable, {
          has: (scope, path) => grant(scope, path) || (scope === 'fs.read' && path === win32.dirname(root)),
        }), { code: 'FILE_WORKER_SCOPE' });
      }
    }
  }
});

test('Windows command feedback distinguishes execution policy, locks, sockets, missing tools and elevation', () => {
  const meta = { status: 'failed', failed: true, shellAccess: 'full' };
  for (const [output, pattern, issue] of [
    ['PSSecurityException: UnauthorizedAccessException', /脚本策略/, undefined],
    ['无法加载文件 a.ps1，因为在此系统上禁止运行脚本。', /脚本策略/, undefined],
    ['CommandNotFoundException: tool', /Get-Command/, undefined],
    ['PermissionError: [WinError 32] The process cannot access the file', /占用/, undefined],
    ['EPERM [WinError 10013] access is denied', /套接字/, undefined],
    ['EACCES [WinError 10048]', /端口已被占用/, undefined],
    ['PermissionError: [WinError 5] Access is denied', /文件占用/, 'command'],
    ['[WinError 740] The requested operation requires elevation', /用户级/, 'elevation'],
    ['请求的操作需要提升。', /用户级/, 'elevation'],
  ] as const) {
    const text = JSON.stringify({ output });
    assert.match(toolFeedback('powershell', text, meta, true)!.hint, pattern);
    assert.equal(systemPermissionIssue('powershell', text, meta, true), issue);
    assert.equal(systemPermissionIssue('powershell', text, meta, false), undefined);
    assert.equal(systemPermissionIssue('powershell', text, { ...meta, outcome: 'unknown' }, true), undefined);
    assert.equal(systemPermissionIssue('powershell', JSON.stringify({ command: output }), meta, true), undefined);
  }
});
