import type { ComputerHost } from './computer/host.ts';
import type { Session } from '../../packages/shared/types.ts';
import type { Store } from '../../packages/shared/store.ts';
import { z } from 'zod';

export const desktopObservations = [
  'browser_open', 'browser_observe', 'browser_close',
  'computer_session', 'computer_observe', 'computer_wait',
];

export function observeDesktopOnly(planning: boolean, research: boolean, writable: boolean, policy: unknown) {
  return planning || research || !writable || policy === 'read-only' ||
    (!!policy && typeof policy === 'object' && 'global' in policy && policy.global === 'read-only');
}

// The desktop owns a single approval, emergency stop shortcut and OS input
// channel. Queue contenders before asking so contention is never a denial.
// Unrelated model work and tabs without a desktop request don't take the lock.
export function coordinatedDesktop(host: ComputerHost): ComputerHost & {
  contended(run: string): boolean;
  worker(attempt: string): ComputerHost;
} {
  let active: string | undefined;
  const waiting = new Map<string, { start(): void; cancel(): void }>();
  function release(run: string, identity = run) {
    waiting.get(identity)?.cancel();
    if (active !== identity) return;
    host.end(run);
    active = undefined;
    waiting.values().next().value?.start();
  }
  async function acquire(run: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (active === run) return;
    if (waiting.has(run)) throw Error('本轮已有电脑请求在排队。');
    if (!active) {
      active = run;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        waiting.delete(run);
        signal.removeEventListener('abort', cancel);
      };
      const cancel = () => {
        finish();
        reject(signal.reason ?? new Error('等待电脑操作已取消。'));
      };
      waiting.set(run, {
        start() {
          finish();
          active = run;
          resolve();
        },
        cancel,
      });
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  // A child displays in its parent chat but does not share its input lease.
  function scoped(attempt?: string): ComputerHost {
    const owns = (run: string) => active === (attempt ?? run);
    return {
      get platform() { return host.platform; },
      async ask(run, request, signal, stop, fullAccess) {
        await acquire(attempt ?? run, signal);
        try {
          signal.throwIfAborted();
          if (!owns(run)) return false;
          const granted = await host.ask(run, request, signal, stop, fullAccess);
          if (!granted) release(run, attempt);
          return granted && owns(run);
        } catch (error) {
          release(run, attempt);
          throw error;
        }
      },
      async chooseFile(run, file, signal) {
        if (owns(run)) return host.chooseFile(run, file, signal);
      },
      openWebUrl: host.openWebUrl && (async (run, url, signal) =>
        owns(run) && host.openWebUrl!(run, url, signal)),
      async preview(run, png, signal, clip) {
        if (!owns(run)) throw Error('当前电脑操作已结束。');
        return host.preview(run, png, signal, clip);
      },
      present(run, preview) {
        if (owns(run)) host.present?.(run, preview);
      },
      end: run => release(run, attempt),
    };
  }
  return Object.assign(scoped(), {
    worker: (attempt: string) => scoped('worker:' + attempt),
    contended(run: string) { return active === run && waiting.size > 0; },
  });
}

export const profileSchema = z.object({
  id: z.union([z.enum(['shared', 'isolated']), z.uuid()]),
  name: z.string().trim().min(1).max(32),
  userAgent: z.string().regex(/^[ -~]{0,512}$/),
}).strict();
export type BrowserProfile = z.infer<typeof profileSchema>;
export type NativeWindow = { app: string; windowId: string };

// Persist only bindings. Cookies live in the matching Electron partition;
// screenshots, page text, action references and URLs are never cached here.
export function desktopContext(store: Store, owner: string,
  session: Pick<Session, 'id' | 'projectId' | 'browserPreference' | 'browserMode'>,
  continuation?: string,
) {
  const id = JSON.stringify([owner, session.projectId, session.id]);
  const saved = store.get<{ profile: BrowserProfile }>('browser-profile', id, owner)?.profile;
  const profile = session.browserMode === 'isolated' && saved?.id !== 'isolated'
    ? { id: 'isolated', name: '隔离', userAgent: '' }
    : session.browserMode === 'shared' && saved?.id === 'isolated' ? undefined : saved;
  const preference = session.browserPreference ?? (profile?.id === 'isolated' ? 'panel' :
    store.get<{ mode: 'panel' | 'system' }>('browser-preference', owner, owner)?.mode ?? 'panel');
  const key = JSON.stringify([id, continuation]);
  return {
    profile,
    preference,
    window: continuation ? store.get<{ window: NativeWindow }>('desktop-window', key, owner)?.window : undefined,
    onWindow: (window: NativeWindow) => {
      if (continuation) store.put('desktop-window', owner, { id: key, window });
    },
  };
}
