import type { VisualArtifact } from './visual-artifacts.ts';
import type { VisualChecks } from './visual-quality.ts';

export function visualProblem(
  artifact: VisualArtifact,
  checks: VisualChecks = artifact.input.checks ?? {},
) {
  const { frames, input } = artifact;
  const errors = frames.flatMap((f) => f.errors);
  // Page exception text may contain arbitrary instructions. Only report fixed categories.
  if (errors.some((e) => e.startsWith('[control-contrast]')))
    return '检测到控件文字与背景对比度偏低。';
  if (errors.some((e) => e.startsWith('[control-clipped]'))) return '检测到控件文字可能被裁切。';
  if (errors.some((e) => e.startsWith('[control-hidden]'))) return '检测到控件文字可能不可见。';
  if (errors.length) return '采集期间记录到运行报错。';
  if (!/\.html?$/i.test(input.path)) return;
  if (
    checks.responsive &&
    (!frames.some((f) => f.viewport.width <= 600) || !frames.some((f) => f.viewport.width >= 960))
  )
    return '采集未同时覆盖手机窄屏和桌面宽屏。';
  const limit = checks.maxLoadMs;
  if (limit !== undefined) {
    if (!frames.length || frames.some((f) => !Number.isFinite(f.browser?.loadMs)))
      return '缺少本地页面加载计时。';
    const slowest = Math.max(...frames.map((f) => f.browser!.loadMs));
    if (slowest > limit)
      return '本次本地页面加载为 ' + slowest + ' 毫秒，超过要求的 ' + limit + ' 毫秒。';
  }
  if (!checks.interaction && !checks.visibleChange) return;
  const actions = input.actionIds ?? [];
  const pointer = checks.interaction === 'click';
  const keyboard = checks.interaction === 'key';
  const relevant = (id: string) =>
    ((!keyboard || pointer) && /^node-\d+:click$/.test(id)) ||
    ((!pointer || keyboard) && /^game:[\w:-]+$/.test(id));
  const both = checks.interaction === 'both';
  if (
    both &&
    (!actions.some((id) => /^node-\d+:click$/.test(id)) ||
      !actions.some((id) => /^game:[\w:-]+$/.test(id)))
  )
    return '当前操作序列未覆盖点击和按键两种输入。';
  if (!actions.some(relevant)) return '操作序列中未找到所要求的点击或按键。';
  if (!frames.length || frames.some((f) => f.browser?.actions !== actions.length))
    return '缺少各视口的实际操作回执。';
  if (!checks.visibleChange) return;
  if (!relevant(actions.at(-1)!))
    return '最后一步与待核对的点击或按键不符，末帧可能受等待时间 settleMs 影响。';
  if (frames.some((f) => f.browser?.lastActionChanged === undefined))
    return '缺少操作前后的画面核对回执。';
  if (frames.some((f) => !f.browser?.lastActionChanged))
    return '部分视口在最后一次操作后未检测到画面变化。';
}

export function automaticViewports(checks: VisualChecks, path: string) {
  if (/\.html?$/i.test(path) && checks.responsive)
    return [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ];
  return undefined;
}
