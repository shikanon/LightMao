import { createHash } from 'node:crypto';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { readFrontendEnginePackage } from './frontend-engine-runtime.ts';
import { overlaps, resourcePath } from './resource-leases.ts';

export type GameSourceDependencyInstaller = (request: {
  outputDir: string;
  /** Rechecked inside the transactional worker's commit, not just at dispatch. */
  assertBoundary: () => Promise<void>;
}) => Promise<{ toolDetailRef: string; reused: boolean }>;

export interface GameSourceDependency {
  protocol: 'lightmao-game-source-dependency-v1';
  engine: 'threejs';
  version: string;
  importPath: string;
  files: Array<{ path: string; sha256: string }>;
  toolDetailRef: string;
  reused: boolean;
  grantsAcceptance: false;
}

/** Initial delegation only. Supplies packaged library bytes, never game code.
 * An existing byte-identical bundle is reused at its original path; a different
 * or partial canonical bundle is refused by the actual installer. */
export async function prepareGameSourceDependency(input: {
  root: string;
  executor: IsolatedExecutor;
  rolePaths: readonly string[];
  install?: GameSourceDependencyInstaller;
  assertBoundary: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<GameSourceDependency> {
  if (!input.install) throw Error('首次Three.js分派缺少已授权的共享运行库准备工具');
  await input.assertBoundary();
  const { manifest, files } = await readFrontendEnginePackage();
  const current = await input.executor.file<EngineSnapshot>(
    input.root, false, 'fingerprint_project', {}, input.signal,
  );
  const hashes = new Map(current.files.map(file => [file.path, file.sha256]));
  const manifestSha = files.find(file => file.path === 'manifest.json')!.sha256;
  const installed = current.files
    .filter(file => file.path.endsWith('/manifest.json') && file.sha256 === manifestSha)
    .map(file => file.path.slice(0, -'/manifest.json'.length))
    .filter(dir => files.every(file => hashes.get(`${dir}/${file.path}`) === file.sha256))
    .sort();
  const outputDir = installed.includes('vendor/three') ? 'vendor/three' :
    installed[0] ?? 'vendor/three';
  resourcePath(outputDir);
  if (input.rolePaths.some(path => overlaps(outputDir + '/', path)))
    throw Error('共享运行库目录与冻结角色写路径重叠，先修订职责后再分派');
  const receipt = await input.install({ outputDir, assertBoundary: input.assertBoundary });
  if (!/^[a-f0-9]{64}$/u.test(receipt.toolDetailRef) || typeof receipt.reused !== 'boolean')
    throw Error('共享运行库准备缺少实际工具回执');
  await input.assertBoundary();
  return {
    protocol: 'lightmao-game-source-dependency-v1', engine: 'threejs',
    version: manifest.version, importPath: outputDir + '/three.mjs',
    files: files.map(file => ({ path: `${outputDir}/${file.path}`, sha256: file.sha256 })),
    toolDetailRef: receipt.toolDetailRef, reused: receipt.reused, grantsAcceptance: false,
  };
}

export function verifyGameSourceDependency(
  dependency: GameSourceDependency, baseline: EngineSnapshot,
) {
  const hashes = new Map(baseline.files.map(file => [file.path, file.sha256]));
  if (dependency.files.some(file => hashes.get(file.path) !== file.sha256))
    throw Error('共享运行库工具回执与实际冻结基线字节不符，未启动子任务');
}

export function gameSourceDependencyContext(dependency: GameSourceDependency) {
  return '\n宿主共享运行库回执（只读依赖，不授予写权限或游戏验收）：' +
    JSON.stringify({
      ...dependency,
      sha256: createHash('sha256').update(JSON.stringify(dependency)).digest('hex'),
    }) +
    '\n该路径已在本任务冻结基线中。按当前模块位置计算相对ESM导入，使用库实际导出的Three核心、OrbitControls和GLTFLoader；先读取合同与该库manifest.json核对版本。无需再安装库，仅写本任务assigned files。若合同依赖路径有矛盾，报告具体原文和回执供Main协调，不代写、复制或替换相邻模块。';
}
