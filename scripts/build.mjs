import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
const target = process.argv[2];
if (target && !['api', 'agent'].includes(target)) throw Error('Expected api or agent');
const services = target ? [target] : ['api', 'agent'];
if (services.includes('agent')) await import('./build-runtime.mjs');
await Promise.all(
  services.map(async (name) => {
    const result = await build({
      entryPoints: [`apps/${name}/index.ts`, `apps/${name}/server.ts`,
        ...(name === 'agent' ? ['apps/agent/evaluation-runtime.ts', 'apps/agent/document-worker.ts'] : [])],
      outdir: `dist/${name}`,
      define: name === 'api' ? {
        __LIGHTMAO_MUSIC__: JSON.stringify(Object.fromEntries(await Promise.all(
          JSON.parse(await readFile('apps/api/music/catalog.json', 'utf8')).filter(t=>t.available).map(async t =>
            [t.id, await readFile('apps/api/music/' + t.id + '.mp3', 'base64')]),
        ))),
        __LIGHTMAO_CURATED__: JSON.stringify(Object.fromEntries(await Promise.all(
          JSON.parse(await readFile('packages/skills/curated/catalog.json', 'utf8')).map(async ({entry}) =>
            [entry.id, await readFile('packages/skills/curated/' + entry.id + '.json.gz', 'base64')]),
        ))),
        __LIGHTMAO_MUSIC_SEARCH_PY__: JSON.stringify(await readFile('packages/skills/music_search.py', 'utf8')),
      } : undefined,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      target: 'node24',
      sourcemap: true,
      metafile: true,
    });
    if (name === 'api') {
      const dependencies = new Set();
      for (const output of Object.values(result.metafile.outputs))
        for (const item of output.imports)
          if (item.external && !item.path.startsWith('node:'))
            dependencies.add(
              item.path.startsWith('@')
                ? item.path.split('/').slice(0, 2).join('/')
                : item.path.split('/')[0],
            );
      await writeFile(
        'dist/api/dependencies.json',
        JSON.stringify([...dependencies].sort(), null, 2) + '\n',
      );
    }
  }),
);
if (services.includes('agent')) await import('./desktop-runtime-id.mjs');
console.log('Built ' + services.join(' and '));
