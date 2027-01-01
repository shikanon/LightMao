import { shellMutationNames } from '../../packages/shared/shell-tools.ts';
import { lstat, realpath, readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { patchPaths } from './project-patch.ts';

/** A restriction can never grant a missing project, plugin or role permission. */
export const fileModes = ['read-only', 'create-only', 'edit-only', 'no-delete'] as const;
export const fileRestriction = z.object({
  mode: z.enum(fileModes),
  paths: z.array(z.string().min(1).max(1024)).min(1).max(64).optional(),
}).strict();
export const fileDeclaration = fileRestriction.extend({ quote: z.string().trim().min(1).max(2000) });
export type FileRestriction = z.infer<typeof fileRestriction>;
type Mode = FileRestriction['mode'] | 'normal';
type ScopedPolicy = {
  root: string;
  global: Mode;
  rules: { path: string; mode: FileRestriction['mode'] }[];
  protectedPaths: string[];
  shell: boolean;
};
export type FilePolicy = ScopedPolicy | Mode;

// A deliberate first-line command is shared by chat and automation. Ordinary
// prose, including examples and filenames, is never classified here.
export function fileDirective(prompt: string): FileRestriction | undefined {
  const prefix = '/file-policy ';
  const first = prompt.split('\n', 1)[0].trimStart();
  if (first !== prefix.trim() && !first.startsWith(prefix)) return;
  try { return fileRestriction.parse(JSON.parse(first.slice(prefix.length))); }
  catch {
    throw Object.assign(Error('请在 /file-policy 后写一行 JSON，如 {"mode":"read-only","paths":["data","README.md"]}。'), { statusCode: 400 });
  }
}

function intersect(a: Mode, b: Mode): Mode {
  if (a === 'normal' || a === b) return b;
  if (b === 'normal') return a;
  if (a === 'no-delete') return b;
  if (b === 'no-delete') return a;
  return 'read-only';
}

function localPath(root: string, raw: string) {
  if (raw !== raw.trim() || !raw || /[\0\r\n*?]/u.test(raw)) return;
  const path = raw.replaceAll('\\', '/');
  if (path.split('/').includes('..')) return;
  const rel = relative(root, resolve(root, path));
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return;
  return rel.split(sep).join('/');
}

// Check every existing component. A missing suffix is valid: a user may
// protect an output directory that has not been created yet.
async function checkedPath(root: string, raw: string) {
  const path = localPath(root, raw);
  if (!path) throw Object.assign(Error('请提供项目内明确的文件或目录，不能使用通配符或上级路径。'), { statusCode: 400 });
  let current = root;
  for (const part of path.split('/')) {
    current = resolve(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stat) break;
    if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))
      throw Object.assign(Error('保护路径不能经过链接或特殊文件。请指定实际文件或目录。'), { statusCode: 400 });
  }
  return path;
}

export async function restrictFiles(root: string, prior: FilePolicy, request: FileRestriction): Promise<FilePolicy> {
  if (prior === 'read-only') return prior;
  const scope = typeof prior === 'object' ? prior : undefined;
  const global = typeof prior === 'object' ? prior.global : prior;
  const projectWide = !request.paths || request.paths.some(path => path === '.' || path === './' || path === root);
  const next = projectWide ? intersect(global, request.mode) : global;
  if (next === 'read-only' || (!scope && projectWide)) return next;
  const base = await realpath(root);
  const byPath = new Map(scope?.rules.map(r => [r.path, r.mode]));
  for (const raw of projectWide ? [] : request.paths!) {
    const path = await checkedPath(base, raw);
    const mode = byPath.get(path);
    byPath.set(path, mode ? intersect(mode, request.mode) as FileRestriction['mode'] : request.mode);
  }
  const rules = Array.from(byPath, ([path, mode]) => ({ path, mode }));
  const protectedPaths = rules.map(r => r.path);
  const shell = next === 'normal' && (process.platform === 'darwin' || await protectedMounts(base, protectedPaths));
  return { root: base, global: next, rules, protectedPaths, shell };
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

const canonical = (p: string) => p.normalize('NFKC').replaceAll('\\', '/').toLowerCase()
  .split('/').filter(part => part && part !== '.').map(part => part.replace(/[. ]+$/u, '')).join('/');

function modeAt(policy: ScopedPolicy, raw: string): Mode {
  const path = localPath(policy.root, raw);
  if (!path) return 'read-only';
  const key = canonical(path);
  if (!key) return 'read-only';
  let mode = policy.global;
  for (const rule of policy.rules) {
    const protectedKey = canonical(rule.path);
    // Replacing an ancestor can move/remove the protected subtree.
    if (protectedKey.startsWith(key + '/')) return 'read-only';
    if (key === protectedKey || key.startsWith(protectedKey + '/')) mode = intersect(mode, rule.mode);
  }
  return mode;
}

export function protectedPathBlock(policy: FilePolicy, paths: readonly string[], operation = 'delete_file') {
  if (typeof policy !== 'object') return;
  if (paths.some(path => fileToolBlocked(modeAt(policy, path), operation))) return filePolicyHint(policy);
}

export function filePolicyHint(policy: FilePolicy): string {
  if (typeof policy === 'object')
    return filePolicyHint(policy.global) + '以下限制分别适用于指定文件或目录及其子路径：' +
      JSON.stringify(policy.rules) + '。其余路径按原权限处理。' +
      (policy.shell ? '终端对上述路径只读，请用文件工具执行允许的修改。' : '当前命令环境无法隔离这些路径，请使用文件工具。');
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
  'import_music',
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

/** An approved read can also be sequential on a mixed-access MCP connection. */
export function fileToolBlocked(policy: FilePolicy, name: string, executionMode?: string) {
  if (policy === 'normal') return false;
  if (typeof policy === 'object') {
    if (writerTools.has(name) || name === 'apply_subagent_changes' || name === 'computer_action') return fileToolBlocked(policy.global, name);
    if (name === 'bash' || name === 'powershell') return !policy.shell;
    return mutations.has(name) || (name.startsWith('mcp_') && executionMode !== 'parallel' && executionMode !== 'read-only');
  }
  if (name === 'write_file' || name === 'export_video_clip' || name === 'import_music') return policy !== 'create-only' && policy !== 'no-delete';
  if (name === 'edit_file') return policy !== 'edit-only' && policy !== 'no-delete';
  return mutations.has(name) || (name.startsWith('mcp_') && executionMode !== 'parallel' && executionMode !== 'read-only');
}

export function fileExecutionBlock(
  policy: FilePolicy,
  name: string,
  args: unknown,
  executionMode?: string,
  hostPaths?: () => readonly string[],
): string | undefined {
  if (typeof policy === 'object' && name === 'apply_subagent_changes') {
    // Resolve the verified branch manifest on the host. A model-supplied
    // path list cannot authorize the rest of a task's changes.
    const paths = hostPaths?.();
    return paths?.length ? protectedPathBlock(policy, paths) : filePolicyHint(policy);
  }
  if (typeof policy === 'object' && writerTools.has(name)) {
    const input = args as { path?: string; patch?: string } | undefined;
    try {
      const paths = name === 'apply_patch' ? patchPaths(input?.patch || '') : [input?.path || ''];
      for (const path of paths) {
        const mode = modeAt(policy, path);
        if (fileExecutionBlock(mode, name, args, executionMode)) return filePolicyHint(policy);
      }
      return;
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

const writerTools = new Set(['write_file', 'edit_file', 'delete_file', 'apply_patch', 'export_video_clip', 'import_music']);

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
