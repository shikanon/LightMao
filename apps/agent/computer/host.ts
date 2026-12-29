import { computerPlatform, type ComputerPlatform } from './platform.ts';
import { randomUUID } from 'node:crypto';
import type { ParentPort } from '../desktop-rpc.ts';
import { ComputerError, type Rect } from './target.ts';

export type Approval = { target: string; detail: string } & (
  | { kind: 'open' | 'action' | 'screenshot'; externalWeb?: boolean; permission?: 'accessibility' | 'screen' }
  | { kind: 'download'; native: boolean }
  | { kind: 'handoff'; resume: 'window' | 'browser' | 'unbound' | 'panel' | 'interactive' }
);
export type FileRequest = { mode: 'save'; name: string } | { mode: 'verify' };
// Workbench-only capabilities. No window identifiers, URLs or input commands
// travel from the renderer to the driver.
export interface WindowPreview {
  token: string;
  name: string;
  focus?: () => Promise<void>;
  // Private to the local approval window, never exposed through the workbench preview.
  handoff?: (input: import('./target.ts').HandoffInput) => Promise<{ data: string; origin: string } | undefined>;
  frame: () => Promise<{ png: Buffer } | { data: string } | undefined>;
}
export interface ComputerHost {
  readonly platform?: ComputerPlatform;
  present?(run: string, preview?: WindowPreview): void;
  openWebUrl?(run: string, url: string, signal: AbortSignal): Promise<boolean | {app:string}>;
  chooseFile(run: string, file: FileRequest, signal: AbortSignal): Promise<string | undefined>;
  ask(
    run: string,
    request: Approval,
    signal: AbortSignal,
    stop: () => void,
    fullAccess?: boolean,
  ): Promise<boolean>;
  preview(
    run: string,
    png: Buffer,
    signal: AbortSignal,
    clip?: Rect,
  ): Promise<{ data: string; width: number; height: number }>;
  end(run: string): void;
}

// Only the Electron utility process has this private parent port. There is no
// renderer, HTTP, skill, or model API to answer an approval.
export function desktopComputerHost(port: ParentPort): ComputerHost {
  const pending = new Map<string, (value: unknown) => void>();
  const stops = new Map<string, () => void>();
  const previews = new Map<string, WindowPreview>();
  port.on('message', ({ data }) => {
    const message = data as { computer?: string; run: string; id: string; token: string; input: import("./target.ts").HandoffInput; result: unknown };
    if (message?.computer === 'reply') pending.get(message.id)?.(message.result);
    if (message?.computer === 'stop') stops.get(message.run)?.();
    if (message?.computer === 'frame' || message?.computer === 'focus' || message?.computer === 'handoff-input') {
      const { run, id, token } = message;
      const source = previews.get(run);
      const respond = async () => {
        if (!source || source.token !== token) return;
        if (message.computer === 'focus') {
          if (!source.focus) return;
          await source.focus();
          return { focused: true };
        }
        const frame = message.computer === 'handoff-input'
          ? await source.handoff?.(message.input) : await source.frame();
        if (source === previews.get(run)) return frame;
      };
      void respond()
        .catch(() => undefined)
        .then(result => port.postMessage({ computer: 'preview-result', run, id, result }))
        .catch(() => {});
    }
  });
  function send(
    run: string,
    body:
      | { approval: Approval; fullAccess: boolean }
      | { png: Buffer; clip?: Rect }
      | { file: FileRequest }
      | { openWebUrl: string },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      // A human may need to switch apps, approve a device or finish a login.
      // Only explicit resume may end this wait successfully.
      const interactive =
        'file' in body ||
        ('approval' in body &&
          (body.approval.kind === 'handoff' ||
            ('permission' in body.approval && body.approval.permission)));
      const timer = interactive ? undefined : setTimeout(cancel, 120000);
      function finish() {
        clearTimeout(timer);
        pending.delete(id);
        signal.removeEventListener('abort', cancel);
      }
      function cancel() {
        finish();
        reject(new ComputerError('等待用户确认超时或已取消。'));
      }
      signal.addEventListener('abort', cancel, { once: true });
      pending.set(id, (result) => {
        finish();
        resolve(result);
      });
      port.postMessage({ computer: 'request', run, id, ...body });
    });
  }
  return {
    get platform() { return computerPlatform(); },
    present(run, preview) {
      if (preview) previews.set(run, preview);
      else if (!previews.delete(run)) return;
      port.postMessage({
        computer: 'preview', run,
        target: preview && { token: preview.token, name: preview.name, native: !!preview.focus },
      });
    },
    async openWebUrl(run, url, signal) {
      const reply = await send(run, { openWebUrl: url }, signal);
      if (reply && typeof reply === 'object' && 'app' in reply && typeof reply.app==='string' &&
          /^[\p{L}\p{N}][\p{L}\p{N} ._()\-+]{0,79}$/u.test(reply.app)) return {app:reply.app};
      return reply === true;
    },
    async chooseFile(run, file, signal) {
      const path = await send(run, { file }, signal);
      return typeof path === 'string' && path ? path : undefined;
    },
    async ask(run, approval, signal, stop, fullAccess = false) {
      stops.set(run, stop);
      return (await send(run, { approval, fullAccess }, signal)) === true;
    },
    async preview(run, png, signal, clip) {
      const value = (await send(run, { png, clip }, signal)) as {
        data: string;
        width: number;
        height: number;
      };
      if (!value?.data) throw new ComputerError('窗口截图转换失败。');
      return value;
    },
    end(run) {
      previews.delete(run);
      if (stops.delete(run)) port.postMessage({ computer: 'end', run });
    },
  };
}
