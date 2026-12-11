import { createHash } from 'node:crypto';
import { normalizeReadPath } from './read-coverage.ts';

/** Frozen by the host with the actual collaboration baseline. It is a file
 * ownership fence while roles are unsettled, not a restriction on read tools,
 * media production, or later integration after the window has been settled. */
export interface GameMainWriteScope {
  version: 1;
  contractSha256: string;
  sourceSha256: string;
  mainPaths: string[];
  baselinePaths: string[];
  rolePaths: string[];
  sha256: string;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = /^[a-f0-9]{64}$/u;
const implementation =
  /\.(?:[cm]?[jt]sx?|html?|gd|tscn|tres|godot|gdshader|shader|lua|py|cs|cpp|c|h|hlsl|glsl|wgsl|svg)$/iu;
const paths = (values: readonly string[], directories = false) =>
  [
    ...new Set(
      values.map((path) => {
        const suffix = directories && path.endsWith('/') ? '/' : '';
        const clean = normalizeReadPath(suffix ? path.slice(0, -1) : path);
        if (clean === '.' || clean + suffix !== path) throw Error('开发文件职责路径无效');
        return path;
      }),
    ),
  ].sort();

export function freezeGameMainWriteScope(
  input: Omit<GameMainWriteScope, 'version' | 'sha256'>,
): GameMainWriteScope {
  if (!sha.test(input.contractSha256) || !sha.test(input.sourceSha256))
    throw Error('开发文件职责缺少实际契约或基线哈希');
  if (
    input.mainPaths.length > 128 ||
    input.baselinePaths.length > 20000 ||
    input.rolePaths.length > 384
  )
    throw Error('开发文件职责超过当前工程边界');
  const value = {
    version: 1 as const,
    contractSha256: input.contractSha256,
    sourceSha256: input.sourceSha256,
    mainPaths: paths(input.mainPaths),
    baselinePaths: paths(input.baselinePaths),
    rolePaths: paths(input.rolePaths, true),
  };
  return { ...value, sha256: digest(value) };
}

export function verifyGameMainWriteScope(scope: GameMainWriteScope) {
  try {
    return scope.version === 1 && freezeGameMainWriteScope(scope).sha256 === scope.sha256;
  } catch {
    return false;
  }
}

export function gameMainImplementationPath(call: { name: string; arguments: unknown }) {
  if (!['write_file', 'edit_file', 'delete_file'].includes(call.name)) return;
  const path = (call.arguments as { path?: unknown } | null)?.path;
  if (typeof path !== 'string') return;
  try {
    const normalized = normalizeReadPath(path);
    return implementation.test(normalized) ? normalized : undefined;
  } catch {
    // The real filesystem tool still rejects malformed paths.
    return;
  }
}

export function gameMainPathIsDeclared(scope: GameMainWriteScope, path: string) {
  if (!verifyGameMainWriteScope(scope)) return false;
  // Even pre-existing files do not let Main race a delegated role. The normal
  // shared lease and project permission checks remain independently mandatory.
  if (
    scope.rolePaths.some((role) => role === path || (role.endsWith('/') && path.startsWith(role)))
  )
    return false;
  return scope.mainPaths.includes(path) || scope.baselinePaths.includes(path);
}

export function gameMainScopeSummary(scope: GameMainWriteScope) {
  return {
    protocol: 'game-main-write-scope-v1',
    appliesWhile: 'host_roles_unsettled',
    mainPaths: scope.mainPaths,
    preservedFileCount: scope.baselinePaths.length,
    delegatedPaths: scope.rolePaths,
    contractSha256: scope.contractSha256,
    sha256: scope.sha256,
    instruction:
      '新建实现模块必须属于冻结契约中的Main路径，不能换目录另写子角色的玩法、渲染或素材替代实现。可继续入口接线、CSS、文档、媒体制作和真实验收；子任务失败时核对并恢复，或明确结算受影响职责后重划分工。未交付不是已完成。',
  };
}
