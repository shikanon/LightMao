import type { RunEvent, ToolDetail } from '../../../../packages/shared/types';
import { shellCommandNames, shellProcessNames } from '../../../../packages/shared/shell-tools';
import { changedFileTools } from './trace-file';

export const toolLabels: Record<string, string> = {
  bash: '运行 Bash',
  powershell: '运行 PowerShell',
  process_list: '查看进程列表',
  process_read: '读取进程输出',
  process_write: '发送进程输入',
  process_stop: '停止进程',
  compile: '编译项目',
  build: '构建项目',
  test: '运行测试',
  browser_open: '打开内置浏览器',
  browser_observe: '查看内置浏览器',
  browser_action: '操作内置浏览器',
  browser_close: '关闭内置浏览器',
  computer_session: '管理电脑会话',
  computer_action: '操作窗口',
  computer_wait: '等待页面变化',
  computer_observe: '查看窗口',
  request_user_choice: '请求用户选择',
  search_project: '搜索项目',
  search_tool_result: '搜索执行结果',
  search_archive: '搜索历史记录',
  read_web_guidance: '阅读开发指南',
  search_web_guidance: '搜索开发指南',
  inspect_module_links: '检查模块引用',
  inspect_godot_integration: '检查 Godot 入口',
  inspect_reference_frame: '查看参考画面',
  inspect_playtest_capture: '查看试玩截图',
  analyze_attachment: '分析附件',
  run_godot: '在 Godot 中验证工程',
  read_engine_log: '读取引擎日志',
  list_files: '读取项目目录',
  read_file: '读取项目文件',
  inspect_project: '检查游戏项目',
  edit_file: '精确编辑文件',
  write_file: '写入项目文件',
  apply_patch: '应用文件补丁',
  delete_file: '删除项目文件',
  asset_inventory: '整理素材清单',
  read_tool_result: '回读执行详情',
  resolve_operation: '核对操作结果',
  report_draft: '修订待核验报告',
  session_files: '管理会话文件',
  read_skill_resource: '按需读取技能资源',
  update_plan: '更新实施计划',
  discover_capabilities: '发现可用能力',
  request_capability: '请求启用能力',
  complete_goal: '核对目标证据',
  generate_audio: '创建音频生成任务',
  generate_image: '创建图片生成任务',
  generate_video: '创建视频生成任务',
  wait_media_job: '等待同一媒体任务',
  get_media_job: '读取媒体任务状态',
  import_generated_asset: '导入生成素材',
  start_game_preview: '启动可玩预览',
  run_browser_playtest: '自动试玩浏览器游戏',
  run_godot_playtest: '自动试玩Godot原生游戏',
  read_playtest_log: '读取试玩轨迹',
  read_session_history: '回读会话原文',
  load_capabilities: '按需加载已授权能力',
  plan_subagents: '规划子 Agent 分工',
  delegate_subagent: '分派独立子 Agent',
  get_subagent_result: '读取待核验汇报',
  verify_subagent_result: '核对实时状态与文件版本',
  apply_subagent_changes: '合并已核验副本',
  cancel_subagent: '撤销子任务并回收租约',
  advance_subagent_window: '滚动下一组任务',
  read_subagent_log: '回读子任务详情',
  list_monitor_sources: '读取项目监控源',
  capture_visual_output: '采集实际作品画面',
  inspect_visual_frame: '检查作品画面',
  review_visual_output: '视觉评审',
  create_visual_experiment: '创建视觉候选版本',
  compare_visual_candidates: '对比候选画面',
  promote_visual_candidate: '应用候选版本',
  read_visual_reviews: '回顾视觉评审与偏好',
  request_visual_preference: '请求确认视觉偏好',
  capture_ground_truth: '独立采集实时截图',
  rollback_shared_changes: '恢复记录的配置并释放锁',
};

export type TraceStep = {
  start: RunEvent;
  end?: RunEvent;
  ambiguous?: boolean;
};
type Category = 'command' | 'process' | 'computer' | 'read' | 'history' | 'change' | 'image' | 'tool';
export type TraceGroup = { kind: 'group'; id: string; category: Category; steps: TraceStep[] };
type TimelineItem = TraceGroup | { kind: 'progress' | 'instruction'; id: string; text: string };

function categoryOf(name: string): Category {
  if (name === 'search_archive' || name === 'read_session_history') return 'history';
  if (shellCommandNames.includes(name)) return 'command';
  if (shellProcessNames.includes(name)) return 'process';
  if (['browser_open','browser_observe','browser_action','browser_close','computer_session', 'computer_wait', 'computer_observe', 'computer_action'].includes(name))
    return 'computer';
  if (['read_file', 'list_files', 'search_project'].includes(name)) return 'read';
  if (changedFileTools.has(name)) return 'change';
  if (
    ['inspect_visual_frame', 'inspect_reference_frame', 'inspect_playtest_capture'].includes(name)
  )
    return 'image';
  return 'tool';
}

// Group by start order. Parallel completions and model usage never move a step
// across a public progress message or an intervention from the user.
export function traceTimeline(events: RunEvent[]) {
  const items: TimelineItem[] = [];
  const calls = new Map<unknown, TraceStep>();
  for (const event of events) {
    const { type, id, data } = event;
    if (type === 'progress.message' && typeof data.text === 'string' && data.text.trim()) {
      items.push({ kind: 'progress', id, text: data.text.trim() });
    } else if (type === 'instruction.queued' || type === 'instruction.applied') {
      items.push({
        kind: 'instruction',
        id,
        text: type === 'instruction.queued' ? '已收到补充指令' : '已将补充指令加入上下文',
      });
    } else if (type === 'tool.started') {
      // A reused provider id must never attach one operation's undo to another,
      // even when the calls are in different groups.
      const previous = calls.get(data.toolCallId);
      if (previous) previous.ambiguous = true;
      const step: TraceStep = { start: event, ambiguous: !!previous };
      calls.set(data.toolCallId, step);
      const category = categoryOf(String(data.name));
      const last = items.at(-1);
      if (
        last?.kind === 'group' &&
        last.category === category &&
        (category !== 'tool' || last.steps[0].start.data.name === data.name)
      ) {
        last.steps.push(step);
      } else {
        items.push({ kind: 'group', id, category, steps: [step] });
      }
    } else if (type === 'tool.finished') {
      const step = calls.get(data.toolCallId);
      if (step && (!data.name || data.name === step.start.data.name)) step.end = event;
    }
  }
  return items;
}

const actions: Record<string, string> = {
  status: '检查操作权限',
  close: '断开窗口连接',
  handoff: '请求你接手操作',
  click: '点击控件',
  fill: '填写内容',
  scroll: '滚动页面',
  press: '按键',
  drag: '拖动控件',
  download: '下载文件',
  upload: '选择文件上传',
  reload: '刷新页面',
  back: '返回上一页',
  forward: '前往下一页',
};

// Project only displayable fields. In particular, never echo the target URL,
// input, query, window contents, or raw tool output into a computer summary.
export function stepTitle({ start }: TraceStep) {
  const name = String(start.data.name);
  const args = (start.data.args ?? {}) as Record<string, unknown>;
  const label = Object.hasOwn(toolLabels, name)
    ? toolLabels[name]
    : String(start.data.label || '调用工具');
  if (categoryOf(name) === 'command') {
    // Leave assignments, arguments and shell scripts in the original archive.
    const command = args.command;
    const program =
      typeof command === 'string' &&
      command.trim().match(/^[a-zA-Z][a-zA-Z0-9_.+-]{0,39}(?=\s|$)/)?.[0];
    return program ? '运行 ' + program : label;
  }
  if (name === 'browser_open') return args.url ? '在内置浏览器打开网站' : '在内置浏览器预览项目';
  if (name === 'browser_action' && Object.hasOwn(actions, String(args.action)))
    return '内置浏览器 · ' + actions[String(args.action)];
  if (name === 'computer_session' || name === 'computer_action') {
    if (args.action === 'open') {
      if (args.url) return '在独立浏览器中打开网页';
      return typeof args.app === 'string' ? '连接 ' + args.app : '连接应用窗口';
    }
    const action = String(args.action);
    return Object.hasOwn(actions, action) ? actions[action] : label;
  }
  if (name === 'computer_observe' && args.screenshot) return '请求窗口截图';
  if (categoryOf(name) === 'read' || changedFileTools.has(name) || name === 'read_skill_resource') {
    const path = args.path;
    if (typeof path === 'string' && path && path !== '.') return label + ' · ' + path;
  }
  return label;
}

export function stepState({ start, end }: TraceStep, running: boolean) {
  if (!end) return running ? 'active' : 'unknown';
  const detail = end.data.detail as ToolDetail | undefined;
  if (detail?.state === 'unknown') return 'unknown';
  if (end.data.isError || detail?.isError || detail?.state === 'failed') return 'failed';
  if (categoryOf(String(start.data.name)) === 'computer' && detail?.summary) {
    // Short computer receipts are stored as JSON. Older/plain-text receipts
    // carry no reliable information about the observed window.
    try {
      const receipt = JSON.parse(detail.summary);
      if (receipt?.requiresObservation === true) return 'unknown';
      if (start.data.name === 'computer_wait' && receipt?.match === false) return 'missed';
      if (receipt?.screenshotSkipped) return 'skipped';
    } catch {
      // Keep the original receipt available in the detail view.
    }
  }
  return 'done';
}

export const stateLabels = {
  active: '进行中',
  failed: '失败',
  missed: '未等到目标',
  unknown: '结果未确认',
  skipped: '已跳过截图',
  done: '',
};

// Count calls, not distinct files or successful writes. A file may have
// been read in pages, an edit may have failed, and a patch may span files.
export function groupTitle({ category, steps }: TraceGroup) {
  const first = stepTitle(steps[0]);
  if (category === 'command') return '运行 ' + steps.length + ' 条命令';
  if (steps.length === 1) return first;
  if (category === 'image') return '查看画面 ' + steps.length + ' 次';
  if (category === 'tool') return first + ' ' + steps.length + ' 次';
  if (category === 'computer') {
    const actions = [...new Set(steps.map(stepTitle))];
    const preview = actions.slice(0, 4).join('、');
    return '电脑操作 ' + steps.length + ' 次 · ' + preview + (actions.length > 4 ? '等' : '');
  }
  const names = new Map<string, number>();
  for (const step of steps) {
    const label = toolLabels[String(step.start.data.name)];
    names.set(label, (names.get(label) || 0) + 1);
  }
  return [...names].map(([label, n]) => (n === 1 ? label : label + ' ' + n + ' 次')).join('、');
}
