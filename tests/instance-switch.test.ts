import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { claimInstance } = createRequire(import.meta.url)('../apps/desktop/instance-switch.cjs');

for (const [name, incoming, consent, expected] of [
  ['same version focuses', '0.2.2', true, ['focus']],
  ['older launcher focuses', '0.2.1', true, ['focus']],
  ['cancel keeps tasks running', '0.2.3', false, ['focus', 'prompt']],
  [
    'confirmed switch waits for shutdown',
    '0.2.3',
    true,
    ['focus', 'prompt', 'quit', 'unlock', 'relaunch'],
  ],
  ['legacy launcher offers manual exit', 'legacy', true, ['focus', 'manual', 'relaunch']],
  ['legacy cancel does not relaunch', 'legacy', false, ['focus', 'manual']],
] as const) {
  test(name, { timeout: 5000 }, async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'lm-instance-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    const events: string[] = [];
    const dialog = {
      async showMessageBox(options: { type: string; cancelId: number; defaultId: number }) {
        assert.equal(options.defaultId, options.cancelId);
        events.push(options.type === 'question' ? 'prompt' : 'manual');
        return { response: consent ? 0 : options.cancelId };
      },
    };
    const common = {
      isPackaged: true,
      getPath: () => profile,
      setPath: () => {},
      whenReady: async () => {},
    };
    const owner = Object.assign(new EventEmitter(), common, {
      requestSingleInstanceLock: () => true,
      quit() {
        events.push('quit');
        setImmediate(() => owner.emit('will-quit'));
      },
      releaseSingleInstanceLock: () => events.push('unlock'),
    });
    const openWindow = () => events.push('focus');
    if (incoming === 'legacy') owner.on('second-instance', openWindow);
    else assert(claimInstance({ app: owner, dialog, version: '0.2.2', openWindow }));
    const launcher = Object.assign(new EventEmitter(), common, {
      requestSingleInstanceLock(data: unknown) {
        owner.emit('second-instance', {}, [], '', data);
        return false;
      },
      quit: () => launcher.emit('closed'),
      relaunch: () => events.push('relaunch'),
    });
    const closed = once(launcher, 'closed');
    assert.equal(
      claimInstance({
        app: launcher,
        dialog,
        version: incoming === 'legacy' ? '0.2.3' : incoming,
        openWindow,
        legacyTimeout: 500,
      }),
      false,
    );
    await closed;
    assert.deepEqual(events, expected);
  });
}
