import { randomUUID } from 'node:crypto';
import type { ParentPort } from './desktop-rpc.ts';
import type { BrowserDriver, BrowserInput, BrowserView } from './browser-driver.ts';

export type BrowserSurface = Pick<
  BrowserDriver,
  | 'initBrowser'
  | 'browserObserve'
  | 'browserVisible'
  | 'browserInput'
  | 'screenshot'
  | 'done'
  | 'close'
> & { allowOrigins?: (origins: string[]) => Promise<void>; detach?: () => void; idle?: () => void; reveal?: (handoff?: boolean, run?: string, background?: boolean) => Promise<void> };
export type PanelTarget = {
  owner: string;
  project: string;
  session: string;
  run: string;
  entry?: string;
  browserMode?: 'shared' | 'isolated';
  delegated?: boolean;
  background?: boolean;
  profile?: import('./desktop-runtime.ts').BrowserProfile;
};

// Private utility-process channel. Neither tool input nor the UI chooses a
// renderer id, sends code, or receives an observation from a different view.
export function panelBrowsers(port: ParentPort) {
  type Response = {
    browser: string;
    token: string;
    id: number;
    ok: boolean;
    result: unknown;
    error?: string;
    outcome?: string;
    reason?: string;
    stage?: string;
    filesDispatched?: boolean;
  };
  const views = new Map<string, (value: Response) => void>();
  port.on('message', ({ data }) => {
    const message = data as Response;
    if (message?.browser === 'reply' || message?.browser === 'closed')
      views.get(message.token)?.(message);
  });
  return (target: PanelTarget): BrowserSurface => {
    const token = randomUUID();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let sequence = 0;
    const pending = new Map<number, (message?: Response) => void>();
    function finish() {
      if (!views.delete(token)) return;
      for (const callback of pending.values()) callback();
      resolveDone();
    }
    views.set(token, (message) => {
      if (message.browser === 'closed') finish();
      else pending.get(message.id)?.(message);
    });
    function request<T>(op: string, args: object = {}): Promise<T> {
      if (!views.has(token))
        return Promise.reject(
          Object.assign(Error('网页标签已关闭'), {
            browserFailure: { reason: 'window-closed', stage: 'rpc-dispatch' },
            outcome: 'not_executed',
          }),
        );
      const id = ++sequence;
      return new Promise<T>((resolve, reject) => {
        const input = (args as { input?: BrowserInput }).input;
        const timer = setTimeout(() => pending.get(id)?.(), input?.action === 'upload'
          ? (input.chooserWaitMs ?? 30000) + 20000 : 20_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          pending.delete(id);
          if (message?.ok) resolve(message.result as T);
          else
            reject(
              Object.assign(Error(message?.error ?? '网页标签已关闭或响应超时，请重新观察。'), {
                browserFailure: { reason: message?.reason ?? 'panel-timeout', stage: message?.stage ?? op },
                filesDispatched: message?.filesDispatched,
                outcome: message?.outcome ?? 'unknown',
              }),
            );
        });
        port.postMessage({
          browser: 'command',
          token,
          id,
          op,
          args,
          ...(op === 'init' ? { target } : {}),
        });
      });
    }
    return {
      done,
      initBrowser: (url, options) => request<BrowserView>('init', { url, ...options }),
      reveal: (handoff = false, run, background) => request<void>('reveal', { handoff, run, background }),
      allowOrigins: origins => request<void>('browser_dependencies', { origins }),
      browserObserve: () => request<BrowserView>('browser_observe'),
      browserVisible: () => request<boolean>('browser_observe', { visibilityOnly: true }),
      browserInput: (observationId: string, input: BrowserInput) =>
        request<BrowserView>('browser_input', { observationId, input }),
      screenshot: (observationId) =>
        request<{ base64: string; errors: string[] }>('screenshot', { observationId }),
      idle() {
        if (views.has(token)) port.postMessage({ browser: 'idle', token });
      },
      detach() {
        if (views.has(token)) port.postMessage({ browser: 'detach', token });
        finish();
      },
      async close() {
        if (views.has(token)) port.postMessage({ browser: 'release', token });
        finish();
      },
    };
  };
}
