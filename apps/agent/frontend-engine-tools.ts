import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { IsolatedExecutor } from './isolation.ts';
import { frontendEngineInput, readFrontendEnginePackage } from './frontend-engine-runtime.ts';
import { resourcePath } from './resource-leases.ts';

export function createFrontendEngineTools(input: {
  root: string;
  allowed: readonly string[];
  /** Private roles need an authorized directory for the whole library bundle.
   * Exact module-file grants cannot install a sibling vendor directory. */
  writePaths?: readonly string[];
  executor: IsolatedExecutor;
  beforeCommit: (outputDir: string) => Promise<void>;
}): AgentTool[] {
  const directories = input.writePaths?.filter(path => path.endsWith('/'));
  if (!input.allowed.includes('prepare_frontend_engine') ||
    (directories && !directories.length)) return [];
  return [{
    name: 'prepare_frontend_engine',
    label: '准备本地Three.js引擎',
    description: 'Import pinned Three.js 0.187.0, OrbitControls, GLTFLoader, Reflector, Water, createReflectiveWater, createTileMaterial and bakeBounceLight as one offline ESM library into a NEW outputDir. No game code or acceptance. Import returned three.mjs; author gameplay, scene, assets and input, then actually playtest and compare. Never overwrites different or partial files.' +
      (directories ? ' outputDir must be inside an assigned directory: ' + JSON.stringify(directories) : ''),
    parameters: Type.Object({
      engine: Type.Literal('threejs'), outputDir: Type.String({ minLength: 1, maxLength: 300 }),
    }, { additionalProperties: false }),
    execute: async (_, args, signal) => {
      const value = frontendEngineInput.parse(args);
      resourcePath(value.outputDir);
      if (directories && !directories.some(path => (value.outputDir + '/').startsWith(path)))
        throw Error('前端引擎目录超出当前角色写入范围');
      signal?.throwIfAborted();
      const { manifest, files } = await readFrontendEnginePackage();
      signal?.throwIfAborted();
      await input.beforeCommit(value.outputDir);
      const receipt = await input.executor.file(input.root, true, 'install_frontend_engine',
        { ...value, files }, signal, () => input.beforeCommit(value.outputDir));
      return {
        content: [{ type: 'text', text: JSON.stringify({
          ...receipt as object, protocol: manifest.protocol, engine: value.engine,
          version: manifest.version, path: value.outputDir + '/three.mjs',
          sha256: manifest.files[0].sha256, addons: manifest.addons, helpers: manifest.helpers,
          ...(manifest.surface ? { moduleSurface: { protocol: manifest.surface.protocol,
            namesSha256: manifest.surface.namesSha256, exports: manifest.surface.names.length,
            inspection: 'inspect_module_links authenticates the complete project library SHA and emitted exports; no API or execution acceptance' } } : {}),
          remaining: ['实现真实3D场景和玩法', '接入生成资源与音频', '真实输入试玩', '独立原片视觉与音频比较'],
          grantsAcceptance: false,
        }) }],
        details: { reused: (receipt as { reused?: boolean }).reused, engine: value.engine, version: manifest.version, grantsAcceptance: false },
      };
    },
  }];
}
