import { portableTarget } from './portable.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import {
  type Target,
  type Action,
  type Dispatch,
  type Snapshot,
  type Rect,
  ChromePageUnavailable,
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
        maxBuffer: 12 * 1024 * 1024,
        signal,
        killSignal: 'SIGKILL',
      },
      (error, out) => {
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          reject(new ComputerError('窗口控件树超出驱动传输容量，请先缩小页面范围或改用浏览器工具。', 'NATIVE_SNAPSHOT_TOO_LARGE'));
        else if (error && (!out || error.killed || signal.aborted))
          reject(new ComputerError('本机驱动中断或超时，请检查系统授权和驱动安装。', String(error.code || 'DRIVER_INTERRUPTED')));
        else done(out);
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}
export class NativeInputRejected extends ComputerError {}

export function driverError(
  command: string,
  error:
    | {
        code?: string;
        disposition?: { delivery?: string; retry?: string };
      }
    | undefined,
) {
  const code = safeLine(String(error?.code || 'FAILED'), 56);
  const hint =
    code === 'POLICY_DENIED'
      ? '后台不支持此动作。重新观察后改用其他后台控件或已授权的接口，无法继续时再请用户接管。'
      : command === 'mouse-click'
        ? '坐标可能被遮挡。请用 computer_observe({}) 重新定位，优先使用对应控件的 ref。'
        : '请重新观察并核对目标控件及系统权限。';
  // A failed read after a successful action says nothing about input delivery.
  if (
    ['press', 'scroll', 'drag', 'set-value', 'click', 'mouse-click'].includes(command) &&
    error?.disposition?.delivery === 'not_delivered' &&
    error.disposition.retry === 'safe'
  )
    return new NativeInputRejected('动作未发送。' + code + ' ' + hint, code);
  return new ComputerError(code + ' ' + hint, code);
}

async function call(home: string, args: string[], signal: AbortSignal, input?: string) {
  const raw = await run(binary, [...args, '--session', 'lightmao'], home, signal, input);
  const res = JSON.parse(raw);
  if (!res.ok) throw driverError(args[0], res.error);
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
  if (process.platform !== 'darwin') return {
    accessibility:'check-on-connect',screenRecording:'check-on-capture',
    guidance: process.platform === 'win32'
      ? 'Windows UI Automation 按进程名定位。支持后台调用、填写及滚动。'
      : '使用 AT-SPI 辅助功能树，按应用或进程名连接。后台操作依赖控件支持。'
  };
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
  if (process.platform === 'linux' || process.platform === 'win32') return portableTarget(app,id,signal);
  const status = await nativePermissions(signal);
  if (status.accessibility !== 'granted') throw new ComputerError(status.guidance!);
  const home = await mkdtemp(join(tmpdir(), 'lightmao-desktop-'));
  let retained = false;
  try {
    const list = await windows(home, app, signal);
    if (!list.length)
      throw new ComputerError('没有找到该应用的可见窗口。请打开应用并检查辅助功能授权。');
    // A tab can detach into another window. Offer fresh candidates without
    // silently binding the old request to a different window.
    if (id ? !list.some((item) => item.id === id) : list.length > 1)
      return {
        ...(list.length > 24 ? { truncated: true } : {}),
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
  children_count?: number;
  truncated?: boolean;
  available_actions?: string[];
  bounds?: { width: number; height: number; x?: number; y?: number };
}
// macOS Chrome exposes the tab strip as radio buttons. Match only the selected
// position, without reading tab names or confusing in-page controls with tabs.
export function chromeTabIndex(tree: Node) {
  let count = 0;
  const selected: number[] = [];
  function visit(node: Node, inStrip: boolean) {
    if (node.role === 'webarea') return;
    if (inStrip && node.role === 'radiobutton') {
      if (node.states?.includes('selected')) selected.push(count);
      count++;
    }
    for (const child of node.children || []) visit(child, inStrip || node.role === 'tablist');
  }
  visit(tree, false);
  return selected.length === 1 ? selected[0] : undefined;
}

// A Chrome window also exposes its omnibox, profile and unrelated tab titles.
// Only project the page subtree. Never fall back to the shell while navigating.
export function chromePage(tree: Node): Node {
  const pages: Node[] = [];
  function visit(node: Node) {
    if (node.role === 'webarea') {
      if (
        !node.states?.includes('offscreen') &&
        node.bounds?.width !== 0 &&
        node.bounds?.height !== 0
      )
        pages.push(node);
      return;
    }
    node.children?.forEach(visit);
  }
  visit(tree);
  if (pages.length !== 1) throw new ChromePageUnavailable(pages.length ? 'ambiguous' : 'loading');
  return pages[0];
}

export function chromeViewport(page: Node, window: Rect): Rect | undefined {
  const b = page.bounds;
  if (!b || b.x === undefined || b.y === undefined) return;
  const x = Math.max(0, Math.ceil(b.x - window.x));
  const y = Math.max(0, Math.ceil(b.y - window.y));
  const width = Math.floor(Math.min(window.width, b.x - window.x + b.width)) - x;
  const height = Math.floor(Math.min(window.height, b.y - window.y + b.height)) - y;
  if (width > 0 && height > 0) return { x, y, width, height };
}
const privateNode = (n: Node) =>
  /password|secure|密码|验证码|passcode|one.time.code/i.test(
    [n.role, n.name, ...(n.states || [])].join(' '),
  );
const offscreen = (n: Node) =>
  n.states?.includes('offscreen') || n.bounds?.width === 0 || n.bounds?.height === 0;

// Chrome often puts a label in a plain group containing a single text node.
function plainText(node?: Node) {
  if (!node || node.ref_id || privateNode(node) || offscreen(node)) return;
  const leaf = node.role === 'group' && node.children?.length === 1 ? node.children[0] : node;
  if (leaf.role === 'statictext' && !leaf.ref_id && !privateNode(leaf) && !offscreen(leaf))
    return leaf;
}

function groupLabel(node: Node) {
  if (
    node.role !== 'group' ||
    node.name ||
    !node.ref_id ||
    !node.available_actions?.includes('Click') ||
    !node.children ||
    node.children.length > 5
  )
    return;
  const parts: string[] = [];
  for (const child of node.children) {
    if (child.role === 'image' && !child.name && !child.ref_id) continue;
    const text = plainText(child)?.name?.trim();
    if (!text) return;
    parts.push(text);
  }
  return parts.join(' ');
}

const treeDepth = 64;

export function nativeTree(tree: Node, scope: string, page = false): Snapshot {
  const limits = new Set<string>();
  // The host bounds the overall response. Preserve entire rows for paging,
  // while approval cards and actionable refs continue to use short labels.
  const rowText = (text: string) => safeLine(text, text.length);
  const lines: string[] = [],
    outside: string[] = [],
    fingerprint: string[] = [],
    refs = new Map<string, string>(),
    focused = new Set<string>();
  const timers = new Set<Node>();
  function visit(n: Node, depth: number, labelled = false) {
    if (depth > treeDepth) {
      limits.add('tree-depth');
      return;
    }
    if (n.truncated || (n.children_count ?? 0) > (n.children?.length ?? 0)) limits.add('driver-tree');
    const secure = privateNode(n);
    const fields = [
      n.role,
      page && n.role === 'webarea' && n.name ? windowTitle('Google Chrome', n.name) : n.name,
      secure ? '[私密字段]' : typeof n.value === 'string' && n.value !== n.name ? n.value : '',
      n.states?.join(' '),
    ];
    const line = rowText([...fields, n.available_actions?.join('/')].filter(Boolean).join(' '));
    const ref = !secure && n.ref_id && /^@s[a-z0-9]+:e\d+$/.test(n.ref_id) ? n.ref_id : '';
    // Only the digits of a labelled, non-interactive countdown may tick between
    // observations. Keep bounds, state, controls and all other page content pinned.
    const tick =
      timers.has(n) &&
      /^(?:\d{1,3}:)?\d{1,2}:[0-5]\d$/.test(n.name || '') &&
      (!n.value || n.value === n.name) &&
      !n.available_actions?.includes('Click');
    fingerprint.push(
      JSON.stringify([
        depth,
        ref.split(':')[1],
        tick ? [n.role, n.states, n.available_actions] : line,
        n.bounds,
      ]),
    );
    // Chrome clips scrolled-out rows at the viewport edge to a one-point
    // rectangle on macOS, sometimes without setting AXOffscreen.
    const clipped =
      page &&
      n.bounds?.height === 1 &&
      tree.bounds?.y !== undefined &&
      (n.bounds.y === tree.bounds.y || n.bounds.y === tree.bounds.y + tree.bounds.height - 1);
    const hidden = page && (offscreen(n) || clipped);
    if (
      hidden &&
      n.role === 'statictext' &&
      !secure &&
      !n.ref_id &&
      (n.states?.includes('offscreen') || clipped) &&
      n.bounds?.width &&
      n.name?.trim()
    )
      outside.push(rowText(n.name.trim()));
    const label = page && !hidden && !secure ? groupLabel(n) : undefined;
    if (!hidden) {
      if (label) fields[1] = label;
      // Approval cards need the control name, not the driver's action list.
      if (ref) refs.set(ref, safeLine(fields.slice(0, 3).filter(Boolean).join(' '), 400));
      if (ref && n.states?.includes('focused')) focused.add(ref);
      if (!labelled && (!page || ref || n.name || n.value || secure)) {
        if (
          page &&
          fields[3] === 'collapsed' &&
          ['statictext', 'group', 'image', 'webarea'].includes(n.role)
        )
          fields[3] = '';
        const row = rowText((page ? fields : [...fields, n.available_actions?.join('/')]).filter(Boolean).join(' '));
        lines.push(' '.repeat(page ? Math.min(depth, 5) : depth) + (ref ? ref + ' ' : '') + row);
      }
    }
    if (!secure && n.children) {
      for (const [index, ch] of n.children.entries()) {
        if (
          page &&
          !n.ref_id &&
          /^(倒计时|剩余时间|countdown|time (?:left|remaining))\s*[:：]?$/i.test(
            plainText(n.children[index - 1])?.name?.trim() || '',
          )
        ) {
          const timer = plainText(ch);
          if (timer) timers.add(timer);
        }
        visit(ch, depth + 1, labelled || !!label);
      }
    }
  }
  visit(tree, 0);
  const text = lines.join('\n');
  return {
    tree: text,
    ...(limits.size > 0 && { truncated: true, sourceTruncationReasons: [...limits] }),
    ...(outside.length ? { offscreenText: outside.join('\n') } : {}),
    refs,
    focused,
    identity: digest(scope + JSON.stringify(fingerprint)),
  };
}

class MacWindow implements Target {
  private tabIndex?: number;
  get download() {
    return this.window.app_name === 'Google Chrome' ? ('native' as const) : undefined;
  }
  get label() {
    const w = this.window;
    return w.app_name + ' · ' + windowTitle(w.app_name, w.title) + ' (' + w.id + ')';
  }
  readonly tracksDispatch = true;
  get windowId() { return this.window.id; }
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
  async focus(signal: AbortSignal) {
    // Never fall back to activating the app: its front window may be unrelated.
    const w = await this.check(signal);
    if (w.app_name === 'Google Chrome') {
      const data = await this.readTree(true, signal);
      if (data.window?.id !== w.id || chromeTabIndex(data.tree) !== this.tabIndex)
        throw stale();
      chromePage(data.tree);
    }
    await call(this.home, ['focus-window', ...this.flags, '--headed'], signal);
  }
  private readTree(chrome: boolean, signal: AbortSignal) {
    return call(
      this.home,
      ['snapshot', ...this.flags, '--compact', '--max-depth', String(treeDepth), ...(chrome ? ['--include-bounds'] : [])],
      signal,
    );
  }
  async snapshot(signal: AbortSignal) {
    const w = await this.check(signal);
    const chrome = w.app_name === 'Google Chrome';
    const data = await this.readTree(chrome, signal);
    if (data.window?.id !== w.id) throw stale();
    if (!chrome) {
      this.window = w;
      return nativeTree(data.tree, identity(w));
    }
    const tab = chromeTabIndex(data.tree);
    if (this.tabIndex !== undefined && tab !== this.tabIndex)
      throw new ChromePageUnavailable('tab-changed');
    const page = chromePage(data.tree);
    const viewport = chromeViewport(page, w.bounds);
    if (!viewport) throw new ChromePageUnavailable('loading');
    this.tabIndex = tab;
    this.window = w;
    return { ...nativeTree(page, identity(w), true), viewport };
  }
  async capture(signal: AbortSignal) {
    const status = await nativePermissions(signal);
    if (status.screenRecording !== 'granted') throw new ComputerError(status.guidance!);
    const w = await this.check(signal);
    if (identity(w) !== identity(this.window)) throw stale();
    // On macOS, w-N is CGWindowID N. Omit shadows so window points map to pixels.
    // A local workbench thumbnail can overlap an agent-requested capture.
    const file = join(this.home, randomUUID() + '.png');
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
  async act(a: Action, signal: AbortSignal, dispatch?: Dispatch) {
    // Only focus(), invoked by the workbench preview, may use --headed.
    if (a.action === 'drag') throw new NativeInputRejected('动作未发送。原生窗口不支持后台拖拽。');
    await this.check(signal);
    const args =
      a.action === 'press'
        ? ['press', a.key!, ...this.flags]
        : a.action === 'scroll'
          ? ['scroll', a.ref!, '--direction', a.direction || 'down']
          : a.action === 'fill'
            ? ['set-value', a.ref!, '--stdin']
            : a.ref
              ? ['click', a.ref]
              : ['mouse-click', '--window-id', this.window.id, '--window-xy', a.x + ',' + a.y];
    signal.throwIfAborted();
    dispatch?.('input');
    await call(this.home, args, signal, a.text);
  }
  async close() {
    await rm(this.home, { recursive: true, force: true });
  }
}
