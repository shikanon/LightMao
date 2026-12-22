import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { BrowserInputCommand } from '../../packages/shared/browser-input-replay.ts';
import { decodePng } from '../../packages/shared/rgba-png.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import { BrowserDriver } from './browser-driver.ts';
import { browserGameMediaType } from './browser-media-type.ts';
import { fileDigest, verifiedArtifactBytes } from './engine-files.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { verifyVisualFormat, visualPathAllowed } from './visual-artifacts-format.ts';
import type { VisualCaptureInput, VisualArtifact } from './visual-artifacts.ts';

const allowedActions = new Set(['CLICK', 'PRESS_KEY', 'SCROLL_UP', 'SCROLL_DOWN', 'WAIT']);

const controlMessages = {
  'control-contrast': '控件文字与实色背景同色，请调整文字或背景色。',
  'control-clipped': '控件文字被裁剪超过三成，请检查宽高和换行。',
  'control-hidden': '控件文字已隐藏，请核对可见性和透明度。',
};
type ControlIssue = {
  id: string;
  reason: keyof typeof controlMessages;
  bounds?: [number, number, number, number];
};

// Ancestor styles miss positioned backdrops. Only flag matching colors when
// the captured center of the text is also flat, with a little resampling noise.
function controlErrors(
  issues: ControlIssue[],
  image: Buffer,
  viewport: { width: number; height: number },
) {
  let pixels: ReturnType<typeof decodePng> | undefined;
  const confirmed = ({ reason, bounds }: ControlIssue) => {
    if (reason !== 'control-contrast') return true;
    if (!bounds || !bounds.every(Number.isFinite)) return false;
    const { width, height, data } = (pixels ??= decodePng(image));
    const [left, top, right, bottom] = bounds;
    const dx = (right - left) * 0.12,
      dy = (bottom - top) * 0.2;
    const x0 = Math.ceil(((left + dx) * width) / viewport.width);
    const x1 = Math.floor(((right - dx) * width) / viewport.width);
    const y0 = Math.ceil(((top + dy) * height) / viewport.height);
    const y1 = Math.floor(((bottom - dy) * height) / viewport.height);
    if (x0 < 0 || y0 < 0 || x1 > width || y1 > height || x1 <= x0 || y1 <= y0) return false;
    const first = 4 * (width * y0 + x0);
    const stepX = Math.ceil((x1 - x0) / 128),
      stepY = Math.ceil((y1 - y0) / 64);
    for (let y = y0; y < y1; y += stepY)
      for (let x = x0; x < x1; x += stepX) {
        const offset = 4 * (width * y + x);
        for (let c = 0; c < 3; c++)
          if (Math.abs(data[offset + c] - data[first + c]) > 12) return false;
      }
    return true;
  };
  return issues
    .filter(confirmed)
    .slice(0, 4)
    .map(({ id, reason }) => '[' + reason + '] ' + id + ' ' + controlMessages[reason]);
}

// Files used by static 3D engines in addition to common browser assets.
const modelAssets = new Map([
  ['.gltf', 'model/gltf+json'],
  ['.glb', 'model/gltf-binary'],
  ['.ktx2', 'image/ktx2'],
  ...['.bin', '.hdr', '.exr', '.drc', '.fbx', '.obj', '.mtl', '.basis'].map(
    (extension) => [extension, 'application/octet-stream'] as const,
  ),
]);

export function projectResourceType(path: string) {
  return path.toLowerCase().endsWith('.htm')
    ? 'text/html; charset=utf-8'
    : browserGameMediaType(path) || modelAssets.get(extname(path).toLowerCase());
}

// Hash everything the renderer can request, including newly added files that
// previously returned 404. A list of successful requests alone misses lazy
// dependencies. Standalone outputs only expose their own bytes to the viewer.
export function visualInputDigest(snapshot: EngineSnapshot, entry: string) {
  const html = /\.html?$/i.test(entry);
  const inputs = snapshot.files.filter(({ path }) =>
    html ? visualPathAllowed(path) && projectResourceType(path) : path === entry,
  );
  if (!inputs.some(({ path }) => path === entry)) return undefined;
  return createHash('sha256').update(JSON.stringify(['visual-input-v1', entry, inputs])).digest('hex');
}

// Convert only a project-independent copy. No PATH lookup, shell, shared
// profile, user-defined filter or fallback to an unsandboxed desktop app.
async function slidePdf(
  executor: IsolatedExecutor,
  folder: string,
  slides: Buffer,
  signal: AbortSignal,
) {
  const path =
    process.env.LIGHTMAO_SOFFICE_PATH || '/Applications/LibreOffice.app/Contents/MacOS/soffice';
  const binary = isAbsolute(path) && (await realpath(path).catch(() => ''));
  if (!binary || basename(binary) !== 'soffice' || !binary.endsWith('.app/Contents/MacOS/soffice'))
    throw Error('当前环境缺少可隔离的 LibreOffice，PPTX 未验证。可提供导出的 PDF 或网页幻灯片。');
  const root = join(folder, 'office');
  await mkdir(root, { mode: 0o700 });
  const file = join(root, 'deck.pptx');
  await writeFile(file, slides, { flag: 'wx', mode: 0o600 });
  signal.throwIfAborted();
  const proc = await executor.spawn(
    binary,
    [
      '--headless',
      '--norestore',
      '--nologo',
      '--nolockcheck',
      '--nodefault',
      '--nofirststartwizard',
      '-env:UserInstallation=' + pathToFileURL(join(root, 'profile')).href,
      '--convert-to',
      'pdf:impress_pdf_Export',
      '--outdir',
      root,
      file,
    ],
    {
      root,
      writable: true,
      sensitive: false,
      readPaths: [resolve(dirname(binary), '../..')],
      env: {
        SAL_USE_VCLPLUGIN: 'svp',
        SAL_DISABLE_OPENCL: '1',
        SAL_DISABLESKIA: '1',
        SAL_DISABLE_CRASHREPORT: '1',
      },
    },
  );
  const abort = () => proc.terminate();
  const timer = setTimeout(abort, 25000);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    proc.child.stdin.end();
    proc.child.stderr.resume();
    proc.child.stdout.resume();
    const result = await proc.done;
    signal.throwIfAborted();
    if (result.code !== 0) throw Error('隔离 LibreOffice 转换失败，未取得可验证的幻灯片画面');
    const pdf = join(root, 'deck.pdf');
    if (!(await lstat(pdf)).isFile()) throw Error('隔离转换未生成常规 PDF');
    const bytes = await verifiedArtifactBytes(pdf, await fileDigest(pdf, 20 * 1024 * 1024));
    verifyVisualFormat('deck.pdf', bytes);
    return bytes;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await proc.close();
  }
}

// Only the fixed wrapper can load the managed PDF.js distribution. Project
// JavaScript has no route to renderer dependencies or unrestricted local files.
async function documentAsset(path: string) {
  const pdfRoot = dirname(
    dirname(createRequire(import.meta.url).resolve('pdfjs-dist/build/pdf.min.mjs')),
  );
  if (/^pdf(?:\.worker|\.renderer)?(?:\.min)?\.mjs$/.test(path))
    return { type: 'text/javascript', bytes: await readFile(join(pdfRoot, 'build', path)) };
  if (/^(cmaps|standard_fonts)\/[\w-]+\.(bcmap|ttf|pfb)$/.test(path))
    return { type: 'application/octet-stream', bytes: await readFile(join(pdfRoot, path)) };
}

function wrapper(pdf: boolean, page: number) {
  const draw = pdf
    ? `
    const lib = await import('./pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs',location.href).href;
    const task = lib.getDocument({
      data:await (await fetch('./source')).arrayBuffer(),
      cMapUrl:new URL('./cmaps/',location.href).href,
      standardFontDataUrl:new URL('./standard_fonts/',location.href).href,
      useWasm:false,maxImageSize:24000000,canvasMaxAreaInBytes:32000000,stopAtErrors:true
    });
    const doc = await task.promise;
    if (${page}>doc.numPages) throw Error('page not found');
    const page = await doc.getPage(${page});
    const size = page.getViewport({scale:1});
    const scale = Math.min(innerWidth / size.width,innerHeight / size.height) * Math.min(2,devicePixelRatio);
    const viewport = page.getViewport({scale});
    const canvas = document.createElement('canvas');
    canvas.width=Math.floor(viewport.width);canvas.height=Math.floor(viewport.height);
    document.body.append(canvas);
    await page.render({canvas, canvasContext:canvas.getContext('2d'), viewport}).promise;
  `
    : `
    const image = new Image();
    image.src='./source';
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw Error('no pixels');
    document.body.append(image);
  `;
  return Buffer.from(`<!doctype html><meta charset="utf-8">
    <title>loading</title><style>body{display:grid;place-items:center;margin:0;background:white;height:100vh}img,canvas{width:100%;height:100vh;object-fit:contain}</style>
    <body><script type="module">
    try {${draw}
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      document.title=${pdf ? "'ready:'+doc.numPages" : "'ready'"};
    } catch { document.title='failed'; }
    </script></body>`);
}

type Surface = { type: string; bytes: Buffer };
export async function listenVisualSurface(load: (path: string) => Promise<Surface | undefined>, entry: string) {
  const prefix = '/' + randomBytes(24).toString('hex') + '/';
  const resourceScope = randomBytes(24).toString('hex');
  const server = createServer((req, res) => {
    void (async () => {
      const host = '127.0.0.1:' + (server.address() as { port: number }).port;
      if (
        req.headers.host !== host ||
        req.headers['x-lightmao-playtest-resource-scope'] !== resourceScope ||
        req.method !== 'GET'
      )
        return res.writeHead(403).end();
      const url = new URL(req.url || '/', 'http://' + host);
      if (url.host !== host || !url.pathname.startsWith(prefix)) return res.writeHead(404).end();
      const key = decodeURIComponent(url.pathname.slice(prefix.length)) || entry;
      const data = visualPathAllowed(key) && (await load(key));
      if (!data) return res.writeHead(404).end();
      res
        .writeHead(200, {
          'content-type': data.type,
          'content-length': data.bytes.length,
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'content-security-policy':
            "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'",
        })
        .end(data.bytes);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(409);
      res.end();
    });
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      done();
    });
  });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + prefix;
  return {
    server,
    base,
    resourceScope,
    url: base + entry.split('/').map(encodeURIComponent).join('/'),
  };
}

export async function renderVisualArtifact(
  options: { executor: IsolatedExecutor; electronPath?: string },
  folder: string,
  snapshot: EngineSnapshot,
  input: VisualCaptureInput,
  signal: AbortSignal,
  replay?: BrowserInputCommand[][],
) {
  const files = new Map(snapshot.files.map((f) => [f.path, f]));
  const extension = extname(input.path).toLowerCase();
  const html = extension === '.html' || extension === '.htm';
  const source = files.get(input.path);
  if (!source) throw Error('找不到当前授权范围内的作品');
  let document: Surface | undefined;
  const observedPaths = new Set<string>();
  if (!html) {
    const bytes = await verifiedArtifactBytes(join(folder, 'project', input.path), source);
    const type = extension === '.svg' ? 'image/svg+xml' : verifyVisualFormat(input.path, bytes);
    document =
      extension === '.pptx'
        ? {
            type: 'application/pdf',
            bytes: await slidePdf(options.executor, folder, bytes, signal),
          }
        : { type, bytes };
    observedPaths.add(input.path);
  }
  const pdf = document?.type === 'application/pdf';
  const { server, url, base, resourceScope } = await listenVisualSurface(
    async (path) => {
      if (document) {
        if (path === 'viewer.html')
          return { type: 'text/html; charset=utf-8', bytes: wrapper(pdf, input.page ?? 1) };
        if (path === 'source') return document;
        return pdf ? documentAsset(path) : undefined;
      }
      const file = files.get(path),
        type = projectResourceType(path);
      if (file && type) {
        const bytes = await verifiedArtifactBytes(join(folder, 'project', path), file);
        observedPaths.add(path);
        return { type, bytes };
      }
    },
    html ? input.path : 'viewer.html',
  );
  const frames: VisualArtifact['frames'] = [];
  const images: Buffer[] = [];
  const commands: BrowserInputCommand[][] = [];
  try {
    const viewports = input.viewports ?? [{ width: 1280, height: 800 }];
    for (const [index, viewport] of viewports.entries()) {
      signal.throwIfAborted();
      const driver = new BrowserDriver(join(folder, 'profile-' + index), options.electronPath);
      const abort = () => void driver.close();
      signal.addEventListener('abort', abort, { once: true });
      try {
        const init = await driver.init(url, false, viewport, resourceScope, undefined, html);
        if (!init.sandbox || !init.contextIsolation || init.nodeIntegration)
          throw Error('浏览器隔离未确认，已拒绝采集');
        await wait(input.settleMs ?? 450, undefined, { signal });
        let observation = await driver.observe();
        let pageCount: number | undefined;
        if (document) {
          // Only our fixed PDF.js wrapper reports a count. Never infer one
          // from an HTML project's title, slide text or file metadata.
          for (let i = 0; i < 80 && observation.title === 'loading'; i++) {
            await wait(100, undefined, { signal });
            observation = await driver.observe();
          }
          if (pdf) pageCount = Number(/^ready:(\d+)$/.exec(observation.title)?.[1]);
          if (
            pageCount === undefined
              ? observation.title !== 'ready'
              : !Number.isSafeInteger(pageCount) || pageCount < (input.page ?? 1)
          )
            throw Error('作品未成功解码或指定页无法显示，未完成验证');
        }
        const sequence: BrowserInputCommand[] = [];
        let beforeLast: string | undefined;
        for (const [step, id] of (input.actionIds || []).entries()) {
          signal.throwIfAborted();
          const action = observation.actions.find((a) => a.id === id);
          if (!action || !allowedActions.has(action.operation))
            throw Error('当前画面没有对应的可重放动作，拒绝推断输入结果');
          const expected = replay?.[index]?.[step];
          if (replay && expected?.actionId !== id) throw Error('基线缺少原输入，无法安全复验');
          // Compare real pixels immediately before the final observed input
          // with the settled frame. Animation or focus alone can change pixels.
          if (step + 1 === input.actionIds?.length)
            beforeLast = (
              await driver.request<{ sha256: string }>('visual_capture', {
                observationId: observation.id,
                digestOnly: true,
              })
            ).sha256;
          const after = await driver.act(observation.id, id, undefined, expected);
          sequence.push(after.receipt.command);
          await wait(input.settleMs ?? 450, undefined, { signal });
          observation = await driver.observe();
        }
        if (!observation.url.startsWith(base)) throw Error('作品已离开受限预览，采集失败');
        const shot = await driver.request<{
          base64: string;
          errors: string[];
          controls: ControlIssue[];
        }>('visual_capture', {
          observationId: observation.id,
          inspectControls: html,
        });
        const image = Buffer.from(shot.base64, 'base64');
        if (image.length > 12 * 1024 * 1024) throw Error('视觉截图超出单帧上限');
        verifyVisualFormat('frame.png', image);
        const diagnostic = (value: string, limit: number) =>
          safeDiagnosticText(value.replace(/\bark-[\w-]{12,}/gi, '<redacted>'), limit, [
            base,
            resourceScope,
          ]);
        const actions = observation.actions
          .filter((a) => allowedActions.has(a.operation))
          .slice(0, 48);
        const labels = actions
          .filter((a) => a.operation === 'CLICK' || a.operation === 'PRESS_KEY')
          .slice(0, 20);
        const sha256 = createHash('sha256').update(image).digest('hex');
        frames.push({
          id: 'frame-' + (index + 1),
          width: image.readUInt32BE(16),
          height: image.readUInt32BE(20),
          viewport,
          sha256,
          ...(pageCount ? { pageCount } : {}),
          ...(html && init.loadMs !== undefined
            ? {
                browser: {
                  actions: sequence.length,
                  loadMs: init.loadMs,
                  ...(beforeLast ? { lastActionChanged: beforeLast !== sha256 } : {}),
                },
              }
            : {}),
          errors: [
            ...controlErrors(shot.controls, image, viewport),
            ...shot.errors.map((e) => '页面报错 ' + (diagnostic(e, 228) || '浏览器报告运行错误')),
          ],
          availableActionIds: actions.map((a) => a.id),
          // Visible captions only help locate controls. They cannot authorize
          // a click, establish the resulting state, or grant acceptance.
          ...(labels.length
            ? {
                untrustedControlLabels: Object.fromEntries(
                  labels.map((a) => [a.id, diagnostic(a.label, 80) || '']),
                ),
              }
            : {}),
          webGL:
            observation.runtimeDiagnostics?.browser.canvases.some(
              (c) => c.visible && ['webgl', 'webgl2'].includes(c.contextKind),
            ) ?? false,
        });
        images.push(image);
        commands.push(sequence);
      } finally {
        signal.removeEventListener('abort', abort);
        await driver.close();
      }
    }
    return { frames, images, commands, observedPaths };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
