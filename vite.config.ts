import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

function pdfResources(): Plugin {
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve('pdfjs-dist/package.json'));
  const resources = new Map<string, string>([['LICENSE', join(root, 'LICENSE')]]);
  for (const [directory, pattern] of [
    ['cmaps', /\.bcmap$|^LICENSE$/], ['standard_fonts', /\.(pfb|ttf)$|^LICENSE_/],
  ] as const) {
    for (const entry of readdirSync(join(root, directory)).filter((name) => pattern.test(name)))
      resources.set(`${directory}/${entry}`, join(root, directory, entry));
  }
  return {
    name: 'local-pdf-preview-resources',
    configureServer(server) {
      server.middlewares.use('/pdf-preview', (request, response, next) => {
        const path = resources.get((request.url || '').slice(1));
        if (!path) return next();
        response.setHeader('Content-Type', 'application/octet-stream');
        response.end(readFileSync(path));
      });
    },
    generateBundle() {
      for (const [entry, path] of resources)
        this.emitFile({ type: 'asset', fileName: `pdf-preview/${entry}`, source: readFileSync(path) });
    },
  };
}

export default defineConfig({
  root: 'apps/web',
  plugins: [react(), pdfResources()],
  server: {
    host: '127.0.0.1',
    port: 4317,
    strictPort: true,
    proxy: {
      '^/api/(?!admin(?:/|$))': {
        target: process.env.LIGHTMAO_API_URL || `http://127.0.0.1:${process.env.API_PORT || 4318}`,
        changeOrigin: true,
      },
      '/local': {
        target: `http://127.0.0.1:${process.env.AGENT_PORT || 4319}`,
        changeOrigin: true,
      },
    },
  },
  build: { outDir: '../../dist/web', emptyOutDir: true },
});
