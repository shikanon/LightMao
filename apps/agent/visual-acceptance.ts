import type { VisualArtifact } from './visual-artifacts.ts';
import { responsiveGoal, interactionGoal } from './visual-quality.ts';

// A change in pixels is necessary for an explicitly visible transition. It
// never proves the requested state: focus, animations and clocks can also change.
function expectsVisibleChange(prompt: string) {
  return prompt.split(/[。！？；.!?;\n]/u).some((sentence) => {
    const start = sentence.search(
      /点击|点按|可点|交互|按键|键盘|按钮|click|interaction|key press|keyboard/iu,
    );
    if (start < 0) return false;
    const effect = sentence.slice(start);
    if (
      /不(?:应|要|会|需)?(?:有)?(?:变化|改变|切换|显示|弹出)|(?:保持|画面|页面).{0,6}不变|no (?:visible |visual )?change|unchanged/iu.test(
        effect,
      )
    )
      return false;
    return /显示|出现|弹出|打开|展开|收起|隐藏|关闭|消失|切换|跳转|可见变化|画面变化|更新(?:画面|页面|内容|数字)|\b(?:show|display|appear|reveal|expand|collapse|open|close|hide|switch|toggle|navigate|visible change)s?\b/iu.test(
      effect,
    );
  });
}

// Only explicit, local load limits can be compared with Electron's loadURL.
// That timer is neither a page's LCP nor a remote user's network latency.
function localLoadLimit(prompt: string) {
  if (/无需|不必|不要求|举例|例如|示例|example|not required/iu.test(prompt)) return;
  const matches = [
    ...prompt.matchAll(
      /(?:本地(?:页面|网页|预览)?加载(?:时间|耗时)?|local (?:page )?load(?: time)?)\s*(?:不超过|最多|至多|上限(?:为)?|<=|≤|at most|no more than)\s*(\d+(?:\.\d+)?)\s*(毫秒|秒|ms\b|s\b|seconds?\b)/giu,
    ),
  ];
  if (matches.length !== 1) return;
  const ms = Number(matches[0][1]) * (/^(?:毫秒|ms)$/i.test(matches[0][2]) ? 1 : 1000);
  return ms > 0 && Number.isFinite(ms) ? ms : undefined;
}

export function visualProblem(artifact: VisualArtifact, prompt: string) {
  const { frames, input } = artifact;
  const errors = frames.flatMap((f) => f.errors);
  // Page exception text may contain arbitrary instructions. Only report fixed categories.
  if (errors.some((e) => e.startsWith('[control-contrast]')))
    return '控件文字与背景颜色过于接近，请修复对比度并按相同视口复测。';
  if (errors.some((e) => e.startsWith('[control-clipped]')))
    return '控件文字被裁切，请检查尺寸与布局并复测。';
  if (errors.some((e) => e.startsWith('[control-hidden]')))
    return '控件文字不可见，请检查透明度和可见性并复测。';
  if (errors.length) return '发现运行报错，请检查并修复。';
  if (!/\.html?$/i.test(input.path)) return;
  if (
    responsiveGoal(prompt) &&
    (!frames.some((f) => f.viewport.width <= 600) || !frames.some((f) => f.viewport.width >= 960))
  )
    return '需要在手机窄屏和桌面宽屏视口同时核对。';
  const limit = localLoadLimit(prompt);
  if (limit !== undefined) {
    if (!frames.length || frames.some((f) => !Number.isFinite(f.browser?.loadMs)))
      return '缺少本地页面加载计时，请重新采集。';
    const slowest = Math.max(...frames.map((f) => f.browser!.loadMs));
    if (slowest > limit)
      return (
        '本次本地页面加载为 ' + slowest + ' 毫秒，超过要求的 ' + limit + ' 毫秒，请优化并复测。'
      );
  }
  if (!interactionGoal(prompt)) return;
  const actions = input.actionIds ?? [];
  const pointer = /点击|点按|click/iu.test(prompt);
  const keyboard = /按键|键盘|key press|keyboard/iu.test(prompt);
  const relevant = (id: string) =>
    ((!keyboard || pointer) && /^node-\d+:click$/.test(id)) ||
    ((!pointer || keyboard) && /^game:[\w:-]+$/.test(id));
  const both =
    /(?:点击|click)\s*(?:和|与|、|及|and)\s*(?:按键|键盘|key press|keyboard)|(?:按键|键盘|key press|keyboard)\s*(?:和|与|、|及|and)\s*(?:点击|click)/iu.test(
      prompt,
    );
  if (
    both &&
    (!actions.some((id) => /^node-\d+:click$/.test(id)) ||
      !actions.some((id) => /^game:[\w:-]+$/.test(id)))
  )
    return '需要分别验证点击和按键，当前操作序列没有覆盖两种输入。';
  if (!actions.some(relevant))
    return '需要用已观察到的控件 actionIds 实际点击或按键，并核对操作后的状态。';
  if (!frames.length || frames.some((f) => f.browser?.actions !== actions.length))
    return '缺少各视口的实际操作回执，请按相同条件重新采集。';
  if (!expectsVisibleChange(prompt)) return;
  if (!relevant(actions.at(-1)!))
    return '请以待验证的点击或按键结束输入序列，使用 settleMs 等待画面稳定后核对。';
  if (frames.some((f) => f.browser?.lastActionChanged === undefined))
    return '缺少操作前后的画面核对回执，请重新采集。';
  if (frames.some((f) => !f.browser?.lastActionChanged))
    return '部分视口在最后一次操作后未检测到画面变化，请核对目标控件、等待时间及事件处理后复测。';
}

export function automaticViewports(prompt: string, path: string) {
  if (/\.html?$/i.test(path) && responsiveGoal(prompt))
    return [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ];
  return undefined;
}
