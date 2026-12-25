import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { macPermissions, windowsPermissions, privacyURL, createExitGuide } = createRequire(
  import.meta.url,
)('../apps/desktop/system-permissions.cjs');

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

test('Windows exit guide respects cancellation and active tasks and rechecks after a clean exit', async () => {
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
    recheck: () => calls.push('recheck'),
  });
  assert.equal(await guide(), 'cancel');
  response = 1;
  assert.equal(await guide(), 'busy');
  assert.deepEqual(calls, []);
  running = false;
  assert.deepEqual(await Promise.all([guide(), guide()]), ['quitting', 'busy']);
  assert.deepEqual(calls, ['idle', 'recheck', 'LightMao.exe', 'quit']);
});
