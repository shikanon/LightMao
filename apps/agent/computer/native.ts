import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import {
  type Target,
  type Action,
  type Snapshot,
  ComputerError,
  safeLine,
  stale,
  digest,
} from './target.ts';

const windowSchema = z.object({
  id: z.string().regex(/^w-[0-9]+$/),
  app_name: z.string(),
  pid: z.number().int().positive(),
  process_instance: z.string().min(1),
  title: z.string(),
  minimized: z.boolean(),
  visible: z.boolean(),
  bounds: z.object({
    width: z.number().positive(),
    height: z.number().positive(),
    x: z.number(),
    y: z.number(),
  }),
});
type WindowInfo = z.infer<typeof windowSchema>;
const identity = (w: WindowInfo) =>
  JSON.stringify([w.app_name, w.id, w.pid, w.process_instance, w.title, w.bounds]);
const binary = resolve(
  import.meta.dirname,
  import.meta.dirname.endsWith('/computer') ? '../../../dist/runtime' : '../runtime',
  'computer-use/agent-desktop',
);

function run(file: string, args: string[], home: string, signal: AbortSignal, stdin?: string) {
  signal.throwIfAborted();
  return new Promise<string>((done, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd: home,
        env: {
          HOME: home,
          TMPDIR: home,
          PATH: '/usr/bin:/bin',
          LANG: 'en_US.UTF-8',
          AGENT_DESKTOP_HOME: home,
        },
        timeout: 12000,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        killSignal: 'SIGKILL',
      },
      (error, out) => {
        if (error && (!out || error.killed || signal.aborted))
          reject(new ComputerError('本机驱动中断或超时，请检查系统授权。'));
        else done(out);
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}
async function call(home: string, args: string[], signal: AbortSignal, input?: string) {
  const raw = await run(binary, [...args, '--session', 'lightmao'], home, signal, input);
  const res = JSON.parse(raw);
  if (!res.ok) {
    const code = safeLine(String(res.error?.code || 'FAILED'), 56);
    throw new ComputerError(
      code +
        (code === 'POLICY_DENIED'
          ? ' 后台方式不支持此动作，需用户同意前台操作。'
          : ' 请核对目标窗口及系统权限。'),
    );
  }
  return res.data;
}

export function permissionStatus(accessibility: string, screenRecording: string) {
  const guidance = [
    accessibility === 'granted' ? '' : '读取或操作原生窗口需要「无障碍」（辅助功能）。',
    screenRecording === 'granted' ? '' : '仅在需要原生窗口截图时开启「录屏与系统录音」。',
  ].join('');
  return {
    accessibility,
    screenRecording,
    ...(guidance && {
      guidance:
        guidance + '请由用户在「系统设置 → 隐私与安全」核对 LightMao，按系统提示重启后复查。',
    }),
  };
}
export async function nativePermissions(signal: AbortSignal) {
  const home = await mkdtemp(join(tmpdir(), 'lightmao-status-'));
  try {
    const result = await call(home, ['permissions'], signal);
    return permissionStatus(result.accessibility.state, result.screen_recording.state);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function windows(home: string, app: string, signal: AbortSignal) {
  const list = await call(home, ['list-windows', '--app', app], signal);
  const found: WindowInfo[] = [];
  for (const item of list) {
    const parsed = windowSchema.safeParse(item);
    if (
      parsed.success &&
      parsed.data.visible &&
      !parsed.data.minimized &&
      parsed.data.app_name.toLowerCase() === app.toLowerCase()
    )
      found.push(parsed.data);
  }
  return found;
}

export function windowTitle(app: string, title: string) {
  // Chrome may display a truncated media URL, including query parameters, as the title.
  return app === 'Google Chrome' && /https?:\/\/|[a-z0-9.-]+\.[a-z]{2,}\/|[?&][^ ]*=/i.test(title)
    ? '网页（地址已隐藏）'
    : safeLine(title);
}
export async function nativeTarget(app: string, id: string | undefined, signal: AbortSignal) {
  const status = await nativePermissions(signal);
  if (status.accessibility !== 'granted') throw new ComputerError(status.guidance!);
  const home = await mkdtemp(join(tmpdir(), 'lightmao-desktop-'));
  let retained = false;
  try {
    const list = await windows(home, app, signal);
    if (!list.length)
      throw new ComputerError('没有找到该应用的可见窗口。请打开应用并检查辅助功能授权。');
    if (!id && list.length > 1)
      return {
        windows: list
          .slice(0, 24)
          .map((w) => ({ windowId: w.id, title: windowTitle(w.app_name, w.title) })),
      };
    const w = id ? list.find((item) => item.id === id) : list[0];
    if (!w) throw stale();
    const target: Target = new MacWindow(home, w);
    retained = true;
    return { target };
  } finally {
    if (!retained) await rm(home, { recursive: true, force: true });
  }
}

interface Node {
  role: string;
  name?: string;
  value?: unknown;
  ref_id?: string;
  states?: string[];
  children?: Node[];
  available_actions?: string[];
  bounds?: { width: number; height: number };
}
// A Chrome window also exposes its omnibox, profile and unrelated tab titles.
// Only project the page subtree. Never fall back to the shell while navigating.
export function chromePage(tree: Node): Node {
  const pages: Node[] = [];
  function visit(node: Node) {
    if (node.role === 'webarea') pages.push(node);
    else node.children?.forEach(visit);
  }
  visit(tree);
  if (pages.length !== 1) throw new ComputerError('请让 Chrome 窗口只显示一个网页并等待加载。');
  return pages[0];
}
export function nativeTree(tree: Node, scope: string, page = false): Snapshot {
  const lines: string[] = [],
    fingerprint: string[] = [],
    refs = new Map<string, string>(),
    focused = new Set<string>();
  function visit(n: Node, depth: number) {
    if (depth > 32) return;
    const secure = /password|secure|密码|验证码|passcode|one.time.code/i.test(
      [n.role, n.name, ...(n.states || [])].join(' '),
    );
    const fields = [
      n.role,
      page && n.role === 'webarea' && n.name ? windowTitle('Google Chrome', n.name) : n.name,
      secure ? '[私密字段]' : typeof n.value === 'string' && n.value !== n.name ? n.value : '',
      n.states?.join(' '),
    ];
    const line = safeLine(
      [...fields, n.available_actions?.join('/')].filter(Boolean).join(' '),
      400,
    );
    const ref = !secure && n.ref_id && /^@s[a-z0-9]+:e\d+$/.test(n.ref_id) ? n.ref_id : '';
    // Retain the full stale-view check even for hidden and abbreviated rows.
    fingerprint.push(JSON.stringify([depth, ref.split(':')[1], line, n.bounds]));
    const hidden =
      page && (n.states?.includes('offscreen') || n.bounds?.width === 0 || n.bounds?.height === 0);
    if (!hidden) {
      // Approval cards need the control name, not the driver's action list.
      if (ref) refs.set(ref, safeLine(fields.slice(0, 3).filter(Boolean).join(' '), 400));
      if (ref && n.states?.includes('focused')) focused.add(ref);
      if (!page || ref || n.name || n.value || secure) {
        const row = page ? safeLine(fields.filter(Boolean).join(' '), 400) : line;
        lines.push(' '.repeat(page ? Math.min(depth, 5) : depth) + (ref ? ref + ' ' : '') + row);
      }
    }
    if (!secure) for (const ch of n.children || []) visit(ch, depth + 1);
  }
  visit(tree, 0);
  const text = lines.join('\n');
  return {
    tree: text,
    refs,
    focused,
    identity: digest(scope + JSON.stringify(fingerprint)),
  };
}

class MacWindow implements Target {
  get download() {
    return this.window.app_name === 'Google Chrome' ? ('native' as const) : undefined;
  }
  get label() {
    const w = this.window;
    return w.app_name + ' · ' + windowTitle(w.app_name, w.title) + ' (' + w.id + ')';
  }
  private flags: string[];
  constructor(
    private home: string,
    private window: WindowInfo,
  ) {
    this.flags = ['--app', window.app_name, '--window-id', window.id];
  }
  async check(signal: AbortSignal) {
    const w = (await windows(this.home, this.window.app_name, signal)).find(
      (w) => w.id === this.window.id,
    );
    if (!w || w.pid !== this.window.pid || w.process_instance !== this.window.process_instance)
      throw stale();
    return w;
  }
  async snapshot(signal: AbortSignal) {
    const w = await this.check(signal);
    const chrome = w.app_name === 'Google Chrome';
    const data = await call(
      this.home,
      [
        'snapshot',
        ...this.flags,
        '--compact',
        ...(chrome ? ['--max-depth', '32', '--include-bounds'] : []),
      ],
      signal,
    );
    if (data.window?.id !== w.id) throw stale();
    this.window = w;
    return nativeTree(chrome ? chromePage(data.tree) : data.tree, identity(w), chrome);
  }
  async capture(signal: AbortSignal) {
    const status = await nativePermissions(signal);
    if (status.screenRecording !== 'granted') throw new ComputerError(status.guidance!);
    const w = await this.check(signal);
    // On macOS, w-N is CGWindowID N. Omit shadows so window points map to pixels.
    const file = join(this.home, 'window.png');
    try {
      await run(
        '/usr/sbin/screencapture',
        ['-x', '-o', '-l' + w.id.slice(2), file],
        this.home,
        signal,
      );
      const png = await readFile(file);
      if (identity(w) !== identity(await this.check(signal)) || png.length > 24 * 1024 * 1024)
        throw stale();
      return { png, width: w.bounds.width, height: w.bounds.height };
    } finally {
      await rm(file, { force: true });
    }
  }
  async act(a: Action, signal: AbortSignal) {
    await this.check(signal);
    const args =
      a.action === 'press'
        ? ['press', a.key!, ...this.flags]
        : a.action === 'scroll'
          ? ['scroll', a.ref!, '--direction', a.direction || 'down']
          : a.action === 'drag'
            ? ['drag', '--from', a.ref!, '--to', a.toRef!]
            : a.action === 'fill'
              ? ['set-value', a.ref!, '--stdin']
              : a.ref
                ? ['click', a.ref]
                : ['mouse-click', '--window-id', this.window.id, '--window-xy', a.x + ',' + a.y];
    if (a.foreground) args.push('--headed');
    await call(this.home, args, signal, a.text);
  }
  async close() {
    await rm(this.home, { recursive: true, force: true });
  }
}
