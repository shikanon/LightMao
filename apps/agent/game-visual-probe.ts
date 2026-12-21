import { setTimeout as wait } from 'node:timers/promises';
import { BrowserDriver } from './browser-driver.ts';

export interface ProbeFrame {
  pixels: string;
  state?: Record<string, unknown>;
  errors: string[];
}

const width = 96,
  height = 54;
function sample(frame: ProbeFrame) {
  const bytes = Buffer.from(frame.pixels, 'base64');
  if (bytes.length !== width * height * 4) throw Error('试玩截图尺寸异常');
  const luminance: number[] = [];
  for (let i = 0; i < bytes.length; i += 4)
    luminance.push((bytes[i] + 2 * bytes[i + 1] + bytes[i + 2]) / 4);
  // Ignore the HUD at the edges. A dark scene can still have plenty of detail.
  const center = luminance.filter(
    (_, i) => i % width >= 8 && i % width < 88 && i >= width * 6 && i < width * 48,
  );
  const sorted = [...center].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.floor(p * sorted.length)];
  const darkness = (strip: number[]) => strip.filter((x) => x < 7).length / strip.length;
  const bands = [darkness(luminance.slice(0, width * 18)), darkness(luminance.slice(-width * 18))];
  const x = frame.state?.x,
    z = frame.state?.z;
  return {
    center,
    bands,
    blank: percentile(0.98) < 5 || percentile(0.98) - percentile(0.02) < 2,
    position:
      typeof x === 'number' && typeof z === 'number' && Number.isFinite(x) && Number.isFinite(z)
        ? [x, z]
        : undefined,
  };
}

export function inspectFrames(frames: ProbeFrame[], walking = false, visibleWebGL?: boolean) {
  if (frames.length < 2) throw Error('缺少连续试玩帧');
  const samples = frames.map(sample),
    first = samples[0],
    last = samples.at(-1)!;
  const issues: string[] = [];
  if (frames.some((f) => f.errors.length)) issues.push('浏览器运行错误，检查模块加载和报错行');
  if (samples.slice(-2).every((s) => s.blank))
    issues.push('连续黑屏或纯色空帧，检查渲染循环和相机');
  const positions = samples.map((s) => s.position);
  const changed = first.center.filter((v, i) => Math.abs(v - last.center[i]) >= 5).length;
  if (walking) {
    if (first.bands.some((dark, i) => dark < 0.45 && last.bands[i] > 0.93))
      issues.push('前进后大块视野变黑，疑似几何遮挡或相机穿模，检查层高和近裁剪面');
    if (changed < first.center.length * 0.01)
      issues.push('按住 W 后视野几乎不动，检查按键绑定和相机跟随');
    if (positions.every((p) => p !== undefined)) {
      const previous = positions.at(-2)!,
        end = positions.at(-1)!;
      const initialDistance = Math.hypot(
        positions[1][0] - positions[0][0],
        positions[1][1] - positions[0][1],
      );
      if (
        Math.hypot(end[0] - previous[0], end[1] - previous[1]) <
        Math.max(0.005, initialDistance * 0.15)
      )
        issues.push('持续前进时坐标停滞，检查出生点、台阶、碰撞体和可通行路径');
    }
  }
  return {
    status: issues.length ? ('failed' as const) : ('passed' as const),
    frames: frames.length,
    visibleWebGL,
    changedPercent: Math.round((1000 * changed) / first.center.length) / 10,
    darkBandsPercent: samples.map((s) => s.bands.map((b) => Math.round(100 * b))),
    input: walking ? 'W 2700ms' : 'none',
    positions,
    issues,
    errors: [...new Set(frames.flatMap((f) => f.errors))].slice(0, 3).map((e) => e.slice(0, 250)),
    grantsAcceptance: false,
  };
}
export type ProbeReport = ReturnType<typeof inspectFrames>;

// Only run the movement heuristic during gameplay with an advertised forward key.
// No page-supplied code, URLs or selectors are sent to the worker.
export async function probePreview(
  url: string,
  profile: string,
  signal: AbortSignal,
  electronPath?: string,
) {
  signal.throwIfAborted();
  const driver = new BrowserDriver(profile, electronPath);
  const abort = () => void driver.close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await driver.init(url, false, { width: 960, height: 540 });
    await wait(450, undefined, { signal });
    const observation = await driver.observe();
    const state = observation.gameState;
    const visibleWebGL = observation.runtimeDiagnostics?.browser.canvases.some(
      (canvas) => canvas.visible && ['webgl', 'webgl2'].includes(canvas.contextKind),
    );
    const initial = { ...(await driver.request<ProbeFrame>('probe_frame')), state };
    if (
      !initial.errors.length &&
      state?.phase === 'playing' &&
      state.started !== false &&
      typeof state.x === 'number' &&
      typeof state.z === 'number' &&
      observation.actions.some((a) => a.operation === 'PRESS_KEY' && a.key?.toUpperCase() === 'W')
    ) {
      const walk = await driver.request<ProbeFrame[]>('probe_forward');
      return inspectFrames([initial, ...walk], true, visibleWebGL);
    }
    await wait(sample(initial).blank ? 1200 : 300, undefined, { signal });
    return inspectFrames(
      [initial, await driver.request<ProbeFrame>('probe_frame')],
      false,
      visibleWebGL,
    );
  } finally {
    signal.removeEventListener('abort', abort);
    await driver.close();
  }
}
