import { buildNativeSearch } from './build-native-search.mjs';
import { execFileSync } from 'node:child_process';
import { buildFfmpeg } from './build-ffmpeg.mjs';
import { buildComputerDriver } from './build-computer-driver.mjs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { cp, mkdir, rm, readFile } from 'node:fs/promises';
import './build-frontend-engines.mjs';
import './build-card.mjs';
import './build-web-guidance.mjs';
await buildFfmpeg();
if (process.platform === 'darwin') {
  await mkdir('dist/runtime', { recursive: true });
  execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-O', '-target',
    (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macos12.0',
    'native/personal-activity/main.swift', '-o', 'dist/runtime/personal-activity'], { stdio: 'inherit' });
}
// Keep the single-threaded audio runtime separate from native tools. Copy
// one WASM build only, without adding the decoder to the API or macOS bundle.
if (process.platform === 'win32') {
  const require = createRequire(import.meta.url);
  const core = require.resolve('@ffmpeg/core');
  const target = 'dist/runtime/windows-audio';
  await mkdir(target, { recursive: true });
  await cp('apps/agent/windows-audio-worker.cjs', join(target, 'worker.cjs'));
  await cp(core, join(target, 'ffmpeg-core.cjs'));
  await cp(require.resolve('@ffmpeg/core/wasm'), join(target, 'ffmpeg-core.wasm'));
  await cp(join(dirname(core), '../../package.json'), join(target, 'ffmpeg-package.json'));
}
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
const wasm = await readFile(createRequire(import.meta.url).resolve('rregex/lib/rregex.wasm'));
for (const regex of [false, true]) {
  await build({
    entryPoints: ['apps/agent/read-worker.ts'],
    outfile: regex ? 'dist/runtime/read-regex-worker.cjs' : 'dist/runtime/read-worker.cjs',
    define: { __LM_REGEX_WASM__: JSON.stringify(regex ? wasm.toString('base64') : '') },
    bundle: true, minify: true, platform: 'node', format: 'cjs', target: 'node24', logLevel: 'silent',
  });
}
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
  entryPoints: ['apps/agent/general-verification-worker.ts'],
  outfile: 'dist/runtime/general-verification-worker.cjs',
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
await buildNativeSearch();
await buildComputerDriver();
