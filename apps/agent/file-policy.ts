import { shellMutationNames } from '../../packages/shared/shell-tools.ts';
import { lstat, realpath, readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { patchPaths } from './project-patch.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';

/** Restrictions only. The plugin, project, task and stage must all independently authorize a write. */
type ScopedPolicy = { readonly protectedPaths: readonly string[]; readonly shell: boolean };
export type FilePolicy = ScopedPolicy | 'normal' | 'read-only' | 'create-only' | 'edit-only' | 'no-delete';

// Intersection never turns a project-wide prohibition into a narrower exception.
function intersect(a: FilePolicy, b: FilePolicy): FilePolicy {
  if (a === 'normal' || a === b) return b;
  if (b === 'normal') return a;
  if (a === 'no-delete') return b;
  if (b === 'no-delete') return a;
  return 'read-only';
}

const noWrites =
  /(?:不(?:要|用|需要|必|再)?|禁止|不得|不许|不能|别|无需)\s*(?:直接)?(?:写入|写(?:任何|新|项目|本地|磁盘|文件|代码|盘)|落盘|写(?=$|[\s,。;:!?、]))|\b(?:do not|don't|never)\s+write\b|\bwithout\s+writing\b/iu;
const preserve =
  /(?:不(?:要|再|用|需要|必)?|禁止|不得|不许|不能|别|无需)\s*(?:直接)?(?:修改|改写|改动|编辑|覆盖|更改|改(?:原|文件|项目|代码|工程|任何))|\b(?:do not|don't|never)\s+(?:edit|modify|change|overwrite|touch)\b|\bwithout\s+(?:editing|modifying|changing|overwriting)\b/iu;
const noCreation =
  /(?:不(?:要|再|用|需要|必)?|禁止|不得|不许|不能|(?<!分)别|无需)\s*(?:创建|新建|新增文件)|\b(?:do not|don't|never) create\b|\bwithout creating\b/iu;
const noDeletion =
  /(?:不(?:要|再|用|需要|必)?|禁止|不得|不许|不能|别|无需)\s*(?:删除|移除|删文件)|\b(?:do not|don't|never) (?:delete|remove)\b|\bwithout (?:deleting|removing)\b/iu;
const newFile =
  /创建|新建|另存|另写|另建|新增文件|导出|保存到|写入(?:另|新)|\b(?:create|save as|export|write a new)\b/iu;

function instructionPolicy(text: string): FilePolicy {
  // Preserve "read-only review" but do not confuse a UI feature with turn-level authority.
  const intent = text
    .normalize('NFKC')
    .replaceAll('’', "'")
    .replace(
      /(?:只读|\bread[ -]?only\b)\s*(?:视图|控件|面板|表格|属性|输入框|字段|查看器|view\b|field\b|input\b)/giu,
      '',
    );
  if (
    noWrites.test(intent) ||
    /(?:^|[\s,。;:!?、]|请|本轮|这轮|这次|此次|本次|保持|仅限|务必|项目|工程|先|暂时)(?:只读(?:取)?|仅阅读|仅分析|只分析|仅查看|仅审查|仅评审|只看不改|只看不写)|\bread[ -]?only\b/iu.test(
      intent,
    )
  )
    return 'read-only';
  if (preserve.test(intent) || /保留(?:现有|原始|原)文件/u.test(intent))
    return !noCreation.test(intent) && newFile.test(intent) ? 'create-only' : 'read-only';
  if (noCreation.test(intent)) return 'edit-only';
  if (noDeletion.test(intent)) return 'no-delete';
  return 'normal';
}

/** Pass only the actual user request, never supervisor continuations or model-authored handoffs. */
export function projectFilePolicy(
  userPrompt: string,
  goal?: Pick<AgentGoal, 'objective' | 'userConstraints'>,
): FilePolicy {
  let policy = instructionPolicy(userPrompt);
  if (!goal) return policy;
  policy = intersect(policy, instructionPolicy(goal.objective));
  for (const constraint of goal.userConstraints || []) {
    if (policy === 'read-only') break;
    policy = intersect(policy, instructionPolicy(constraint.text));
  }
  return policy;
}

// A quoted, exact, existing path can be enforced locally. Ambiguous lists, links,
// directories, unverified paths and general constraints keep the stricter policy.
export async function projectRunFilePolicy(prompt: string, root: string): Promise<FilePolicy> {
  const conservative = projectFilePolicy(prompt);
  if (conservative === 'normal') return conservative;
  const paths: string[] = [];
  let rest = prompt.replace(
    /(?:\b(?:do not|don't|never)\s+(?:edit|modify|change|overwrite|touch)\s+|(?:不要|禁止|不得|别)(?:修改|编辑|覆盖|改动)\s*)`([^`\r\n]+)`(?=\s*(?:[。；;!?！？]|\.(?=\s|$)|$))/giu,
    (_, path: string) => { paths.push(path); return ''; },
  );
  // "读取 提纲.md，写一个 ... 脚本 ... 不要修改原文" names one input
  // without quoting it again. Only resolve this exact reference when the
  // request also names a distinct script. Never infer from a model's plan.
  if (!paths.length && conservative === 'read-only') {
    const source = /读取\s*([\p{L}\p{N}_-]+\.(?:md|txt|csv|json))\s*[，,。]\s*(?:请|帮我)?(?:编写|创建|新建|写)(?:一个|一份)?[^，,。；;\n]{0,100}脚本/iu.exec(rest);
    const files = [...new Set(rest.replace('读取', ' ').match(/[\p{L}\p{N}_-]+\.[a-z0-9]{1,10}\b/giu))];
    const keep = /(?:不要|禁止|不得|别)(?:修改|编辑|覆盖|改动)原文(?=\s*(?:[。；;!?！？]|$))/u;
    if (source && keep.test(rest) && (rest.match(/读取|原文档/gu) || []).length === 1 &&
        files.length === 2 && files.includes(source[1]) &&
        files.some(f => /\.(?:cjs|mjs|js|py|sh|ts)$/i.test(f)) &&
        !/[\/\\`]/u.test(rest)) {
      paths.push(source[1]);
      rest = rest.replace(keep, '');
    }
  }
  if (!paths.length || paths.length > 16) return conservative;
  // A behavioral requirement for data produced by the requested program.
  // Do not erase directives about writing files, or unqualified "without writing".
  const intent = rest.replace(
    /\b(?:should|must|shall)\s+(?:write|emit|save|produce)\s+[^!?;\r\n]{1,500}?\bwithout writing (?:an? |the )?(?:[a-z-]+ ){0,3}(?:submission|record|entry|event|row|response)\b(?=\s*[.!?;]|$)/giu,
    clause => clause.replace(/without writing/i, 'excluding'),
  );
  if (projectFilePolicy(intent) !== 'normal') return conservative;
  try {
    const base = await realpath(root);
    const protectedPaths: string[] = [];
    for (const path of paths) {
      if (path !== path.trim() || /[\0*?\[\]\\]/u.test(path)) return conservative;
      const file = resolve(base, path), rel = relative(base, file);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || await realpath(file) !== file)
        return conservative;
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1) return conservative;
      protectedPaths.push(rel.split(sep).join('/'));
    }
    const shell = process.platform === 'darwin' || await protectedMounts(base, protectedPaths);
    return { protectedPaths, shell };
  } catch { return conservative; }
}

// A native Linux subprocess can honor this boundary only with a pre-existing
// read-only mount on each exact file. A chmod bit or command regex is insufficient.
export async function protectedMounts(root: string, paths: readonly string[]) {
  if (process.platform !== 'linux' || !paths.length) return false;
  try {
    const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n')
      .map(row => row.split(' '));
    for (const path of paths) {
      const abs = resolve(root, path);
      const matches = mounts.filter(cols => cols[4] === abs);
      if (matches.length !== 1 || !matches[0][5].split(',').includes('ro') ||
          await realpath(abs) !== abs || !(await lstat(abs)).isFile()) return false;
    }
    return true;
  } catch { return false; }
}

export function protectedPathBlock(policy: FilePolicy, paths: readonly string[]) {
  if (typeof policy !== 'object') return;
  const canonical = (p: string) => p.normalize('NFKC').replaceAll('\\', '/').toLowerCase()
    .split('/').filter(part => part && part !== '.').map(part => part.replace(/[. ]+$/u, '')).join('/');
  for (const path of paths) {
    const key = canonical(path);
    if (!key || path.split(/[\\/]/).includes('..') || policy.protectedPaths.some(p => {
      const protectedKey = canonical(p);
      return key === protectedKey || key.startsWith(protectedKey + '/') || protectedKey.startsWith(key + '/');
    })) return filePolicyHint(policy);
  }
}

export function filePolicyHint(policy: FilePolicy) {
  if (typeof policy === 'object')
    return '只保护以下项目路径，禁止改写、移动或删除 ' + JSON.stringify(policy.protectedPaths) +
      '。允许按任务修改其他文件。' + (policy.shell ? '' : '当前命令环境无法隔离这些路径，请使用文件工具。');
  switch (policy) {
    case 'read-only':
      return '用户要求只读。本轮不允许修改项目文件，加载工具不能解除该限制。';
    case 'create-only':
      return '用户要求保留原文件。只能新建文件。用 write_file 时传 createOnly:true。';
    case 'edit-only':
      return '用户要求不新建文件。本轮仅用 edit_file 局部修改已有文件。';
    case 'no-delete':
      return '用户要求不删除文件。用 edit_file 修改已有文件，或用 write_file 且传 createOnly:true 新建文件。';
    case 'normal':
      return '';
  }
}

const mutations = new Set([
  ...shellMutationNames,
  'write_file',
  'edit_file',
  'delete_file',
  'apply_patch',
  'promote_visual_candidate',
  'import_generated_asset',
  'export_video_clip',
  'import_reference_frame',
  'prepare_game_asset',
  'prepare_frontend_engine',
  'edit_game_asset_slot',
  'apply_subagent_changes',
  'rollback_shared_changes',
  'propose_project_memory',
  'dispute_history_summary',
  'write_game_asset_handoff',
  'submit_game_asset_production',
  'submit_subagent_source',
  'computer_action',
]);

/** Only the MCP adapter's project-approved read-only tools have parallel executionMode. */
export function fileToolBlocked(policy: FilePolicy, name: string, executionMode?: string) {
  if (policy === 'normal') return false;
  if (typeof policy === 'object') {
    if (writerTools.has(name)) return false;
    if (name === 'bash' || name === 'powershell') return !policy.shell;
    return mutations.has(name) || (name.startsWith('mcp_') && executionMode !== 'parallel');
  }
  if (name === 'write_file' || name === 'export_video_clip') return policy !== 'create-only' && policy !== 'no-delete';
  if (name === 'edit_file') return policy !== 'edit-only' && policy !== 'no-delete';
  return mutations.has(name) || (name.startsWith('mcp_') && executionMode !== 'parallel');
}

export function fileExecutionBlock(
  policy: FilePolicy,
  name: string,
  args: unknown,
  executionMode?: string,
) {
  if (typeof policy === 'object' && writerTools.has(name)) {
    const input = args as { path?: string; patch?: string } | undefined;
    try {
      const paths = name === 'apply_patch' ? patchPaths(input?.patch || '') : [input?.path || ''];
      return protectedPathBlock(policy, paths);
    } catch { return '无法核实保护路径，请检查文件名和补丁格式。'; }
  }
  if (
    fileToolBlocked(policy, name, executionMode) ||
    (policy !== 'normal' &&
      name === 'write_file' &&
      !(args && typeof args === 'object' && 'createOnly' in args && args.createOnly === true))
  )
    return filePolicyHint(policy);
}

const writerTools = new Set(['write_file', 'edit_file', 'delete_file', 'apply_patch', 'export_video_clip']);

/** Pi rejects undeclared calls before beforeToolCall. Explain the actual blocker, never replay. */
export function missingToolReason(
  name: string,
  state: {
    planning: boolean;
    policy: FilePolicy;
    projectWritable: boolean;
    writerEnabled: boolean;
    workspaceEnabled: boolean;
    registered: boolean;
    loadedGroup?: string;
    executionMode?: string;
  },
) {
  const result = (code: string, message: string) => ({ code, text: '本次调用未执行。' + message });
  if (state.planning)
    return result(
      'PLAN_TOOL_UNAVAILABLE',
      '当前处于计划阶段。仅使用已声明的工具，用户确认计划后再实施变更。',
    );
  if (fileToolBlocked(state.policy, name, state.executionMode))
    return result('FILE_POLICY_RESTRICTED', filePolicyHint(state.policy));
  if (writerTools.has(name)) {
    if (!state.projectWritable)
      return result('PROJECT_READ_ONLY', '当前项目仅允许读取。请先取得项目写入授权。');
    if (!state.writerEnabled)
      return result(
        'WRITER_UNAVAILABLE',
        '“文件创作”插件未启用或当前项目尚未授权。请检查插件与项目设置。',
      );
  }
  if (
    !state.workspaceEnabled &&
    ['list_files', 'read_file', 'search_project', 'apply_patch'].includes(name)
  )
    return result(
      'WORKSPACE_UNAVAILABLE',
      '“项目文件”插件已停用或当前项目尚未授权。请检查插件与项目设置。',
    );
  if (state.loadedGroup)
    return result(
      'CAPABILITY_LOADED_FOR_NEXT_TURN',
      '已按需加载 ' +
        state.loadedGroup +
        ' 组。请核对下一轮工具清单和用户意图，仅在确有需要且获授权时重新调用。',
    );
  if (state.registered)
    return result(
      'TOOL_WITHHELD',
      '当前阶段或请求范围暂不提供此工具。请按本轮实际工具清单继续，勿重复提交相同调用。',
    );
  return result('TOOL_UNAVAILABLE', '当前环境未提供此工具。请查阅本轮工具清单并选择可用工具。');
}
