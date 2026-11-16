import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { BROWSER_RUNTIME_FILES } from '../../packages/shared/browser-runtime-assets.ts';
export { BROWSER_RUNTIME_FILES } from '../../packages/shared/browser-runtime-assets.ts';

/** Kept outside dist by the desktop package. Isolated/CLI distributions must
 * include these files too; the Electron dependency alone is insufficient. */
export function browserWorkerEntrypoint(moduleDirectory: string) {
  const root = resolve(moduleDirectory, '../..');
  const missing = Object.values(BROWSER_RUNTIME_FILES).filter((path) => {
    try {
      const s = lstatSync(resolve(root, path));
      return !s.isFile() || s.isSymbolicLink();
    } catch {
      return true;
    }
  });
  if (missing.length)
    throw Object.assign(
      Error(
        'BROWSER_RUNTIME_INCOMPLETE: 桌面试玩组件缺失或不可读：' +
          missing.join(', ') +
          '。试玩进程未启动；这不是游戏源码、操作步骤或角色交付失败。请修复宿主安装或隔离运行包后再试玩。',
      ),
      {
        code: 'BROWSER_RUNTIME_INCOMPLETE',
        outcome: 'not_started',
        missingComponents: missing,
      },
    );
  return resolve(root, BROWSER_RUNTIME_FILES.desktopMain);
}
