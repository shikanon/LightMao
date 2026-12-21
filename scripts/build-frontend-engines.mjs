import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
const require = createRequire(import.meta.url);
const packageRoot = dirname(dirname(require.resolve('three')));
const { version } = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
if (version !== '0.187.0') throw Error('Unexpected Three.js version');
const output = 'dist/runtime/frontend/threejs';
await mkdir(output, { recursive: true });
const result = await build({
  stdin: {
    contents: "export * from 'three'; export { OrbitControls } from 'three/addons/controls/OrbitControls.js'; export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'; export { Reflector } from 'three/addons/objects/Reflector.js'; export { Water } from 'three/addons/objects/Water.js'; export * from './packages/shared/three-lighting.mjs';",
    resolveDir: process.cwd(), sourcefile: 'lightmao-three-entry.mjs',
  },
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  minify: true, legalComments: 'inline', write: false, metafile: true,
});
const files = [
  { path: 'three.mjs', data: result.outputFiles[0].contents },
  { path: 'license.txt', data: await readFile(join(packageRoot, 'LICENSE')) },
];
const outputs = Object.values(result.metafile.outputs);
if (outputs.length !== 1 || outputs[0].imports.length)
  throw Error('Packaged frontend runtime must be a single closed ESM output');
const names = [...outputs[0].exports].sort();
if (!names.length || names.length > 512 || new Set(names).size !== names.length ||
  names.some(name => !/^[a-z_$][a-z0-9_$]{0,99}$/iu.test(name)))
  throw Error('Packaged frontend export surface exceeds bounds');
const sha = data => createHash('sha256').update(data).digest('hex');
const manifest = {
  protocol: 'lightmao-frontend-runtime-v1', engine: 'threejs', version,
  upstream: 'https://github.com/mrdoob/three.js', license: 'MIT',
  entry: 'three.mjs', addons: ['OrbitControls', 'GLTFLoader', 'Reflector', 'Water'],
  helpers: ['createReflectiveWater', 'createTileMaterial', 'bakeBounceLight'],
  surface: {
    protocol: 'packaged-esm-surface-v1', engine: 'threejs', version,
    sha256: sha(files[0].data), bytes: files[0].data.length,
    names, namesSha256: sha(JSON.stringify(names)),
  },
  files: files.map(({ path, data }) => ({
    path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  })),
};
for (const { path, data } of files) await writeFile(join(output, path), data);
await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
