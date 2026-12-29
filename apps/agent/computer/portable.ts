import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import { linuxDriver, windowsDriver } from './portable-driver.ts';
import { type Target, type Snapshot, ComputerError, stale, digest, safeLine } from './target.ts';

const windowInfo = z.object({
  id: z.string().regex(/^w-\d+$/),
  title: z.string(),
  key: z.string(),
});
const row = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  ops: z.array(z.string()),
});
type Row = z.infer<typeof row>;
type Driver = (request: Record<string, unknown>, signal: AbortSignal) => Promise<any>;

export const portableCall: Driver = async (request, signal) => {
  const win = process.platform === 'win32';
  const binary = win
    ? join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
    : '/usr/bin/python3';
  const args = win
    ? ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', windowsDriver]
    : ['-I', '-c', linuxDriver];
  const raw = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      { windowsHide: true, signal, timeout: 18000, maxBuffer: 24 * 1024 * 1024 },
      (error, out) => {
        if (error)
          reject(
            new ComputerError(
              win
                ? '无法访问 Windows UI Automation。请检查目标应用的权限及窗口状态。'
                : '无法访问 Linux 辅助功能。请检查 AT-SPI、python3-pyatspi 和桌面会话。预览和切换需要 X11、Wnck、ImageMagick 和 wmctrl。',
              'NATIVE_DRIVER',
            ),
          );
        else resolve(out);
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(request));
  });
  const result = JSON.parse(raw);
  if (result.error === 'stale') throw stale();
  if (result.error)
    throw new ComputerError('窗口操作未确认，请重新观察原窗口。', 'NATIVE_UNCONFIRMED');
  return result;
};

export async function portableTarget(
  app: string,
  id: string | undefined,
  signal: AbortSignal,
  driver: Driver = portableCall,
): Promise<
  | { target: Target; windows?: never; truncated?: never }
  | { windows: { windowId: string; title: string }[]; truncated?: boolean; target?: never }
> {
  const list = z.array(windowInfo).parse((await driver({ op: 'list', app }, signal)).windows);
  if (!list.length) throw new ComputerError('没有匹配的可见窗口。请核对应用或进程名称。');
  const win = id ? list.find((w) => w.id === id) : list.length === 1 ? list[0] : undefined;
  if (!win)
    return {
      truncated: false,
      windows: list.map((w) => ({ windowId: w.id, title: safeLine(w.title) })),
    };
  let disposed = false;
  let rows = new Map<string, Row>();
  let title = win.title;
  async function request(op: string, signal: AbortSignal, extra?: Record<string, unknown>) {
    if (disposed) throw stale();
    signal.throwIfAborted();
    return driver({ app, id: win!.id, key: win!.key, op, ...extra }, signal);
  }
  const target: Target = {
    windowId: win.id,
    label: app + ' · ' + safeLine(title),
    tracksDispatch: true,
    async snapshot(signal): Promise<Snapshot> {
      const data = z
        .object({ title: z.string(), rows: z.array(row) })
        .parse(await request('snapshot', signal));
      title = data.title;
      const identity = digest(JSON.stringify([win.key, data]));
      const current = new Map<string, Row>(),
        refs = new Map<string, string>();
      const tree = data.rows
        .map((item, i) => {
          const ref = '@s' + identity.slice(0, 12) + ':e' + i;
          const line = [safeLine(item.role), safeLine(item.name, 8192), item.ops.join('/')]
            .join(' ')
            .trim();
          if (!item.ops.length) return line;
          current.set(ref, item);
          refs.set(ref, line);
          return ref + ' ' + line;
        })
        .join('\n');
      rows = current;
      return { tree, refs, identity };
    },
    async act(input, signal, dispatch) {
      const item = input.ref && rows.get(input.ref);
      if (!item || !item.ops.includes(input.action))
        throw new ComputerError('未发送。请使用当前控件支持的后台动作。', 'NOT_SUPPORTED');
      rows.clear();
      dispatch?.('input');
      const result = await request('act', signal, {
        item,
        title,
        action: input.action,
        text: input.text,
        direction: input.direction,
      });
      if (result.done !== true) throw new ComputerError('操作结果未知，请先检查原窗口。');
    },
    async capture(signal) {
      const png = Buffer.from(z.string().parse((await request('capture', signal)).png), 'base64');
      if (png.length < 24 || png.toString('ascii', 1, 4) !== 'PNG')
        throw new ComputerError('未获取目标窗口截图。');
      return { png, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    },
    async focus(signal) {
      if (!(await request('focus', signal)).done) throw stale();
    },
    async close() {
      disposed = true;
      rows.clear();
    },
  };
  return { target };
}
