import { buildComputerDriver } from './build-computer-driver.mjs';
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import './build-frontend-engines.mjs';
import './build-web-guidance.mjs';
await mkdir('dist/examples', { recursive: true });
await rm('dist/examples/godot-startrail', { recursive: true, force: true });
await cp('examples/godot-startrail', 'dist/examples/godot-startrail', {
  recursive: true,
  filter: (path) => !/(?:^|\/)(?:\.godot|lightmao_artifacts)(?:\/|$)/.test(path),
});
await build({
  entryPoints: ['apps/plugins/game-assets.ts'],
  outfile: 'dist/plugins/game-assets.cjs',
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  logLevel: 'silent',
});
await build({
  entryPoints: ['apps/agent/file-worker.ts'],
  outfile: 'dist/runtime/file-worker.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  logLevel: 'silent',
});
await build({
  entryPoints: ['apps/agent/project-fingerprint-worker.ts'],
  outfile: 'dist/runtime/project-fingerprint-worker.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  logLevel: 'silent',
});
await build({
  entryPoints: ['apps/agent/goal-supervisor-worker.ts'],
  outfile: 'dist/runtime/goal-supervisor-worker.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  logLevel: 'silent',
});
await build({
  entryPoints: ['apps/agent/isolation-broker.ts'],
  outfile: 'dist/agent/isolation-broker.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  target: 'node24',
  logLevel: 'silent',
});
await build({
  entryPoints: ['apps/agent/engine-worker.ts'],
  outfile: 'dist/agent/engine-worker.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  target: 'node24',
  logLevel: 'silent',
});
await buildComputerDriver();
