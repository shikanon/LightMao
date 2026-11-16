// Private playtest-only observer. No Node, Electron or application API crosses into the page.
// Remember context types without creating a context or drawing into a game's canvas.
const { contextBridge } = require('electron');
let motionPaths = [];
try {
  const option = process.argv.find((arg) => arg.startsWith('--lightmao-motion-paths='));
  if (option) motionPaths = JSON.parse(decodeURIComponent(option.slice('--lightmao-motion-paths='.length)));
} catch {}
contextBridge.executeInMainWorld({
  args: [motionPaths],
  func: (motionPaths) => {
    const contexts = new WeakMap();
    const canvasIds = new WeakMap();
    const clips = new WeakMap();
    const calls = [];
    const fills = [];
    const drawBlendSites = new WeakMap();
    const drawSites = new WeakMap();
    const drawBlobs = new WeakMap();
    const blobUrls = new Map();
    const NativeBlob = Blob;
    const blobSize = Object.getOwnPropertyDescriptor(NativeBlob.prototype, 'size').get;
    const blobType = Object.getOwnPropertyDescriptor(NativeBlob.prototype, 'type').get;
    const blobRead = NativeBlob.prototype.arrayBuffer;
    const apply = Reflect.apply;
    const subtle = crypto.subtle;
    const digestBytes = subtle && subtle.digest.bind(subtle);
    let blobBytesRead = 0;
    // Observe immutable bytes supplied to the native URL operation. Page labels,
    // fetch metadata and a second URL load cannot establish this identity.
    const objectUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      ...objectUrl,
      value: function (...args) {
        const url = apply(objectUrl.value, this, args);
        try {
          const blob = args[0];
          const bytes = blobSize.call(blob);
          if (blobType.call(blob) !== 'image/png' || !digestBytes || bytes < 1 ||
              blobBytesRead + bytes > 64 * 1024 * 1024) return url;
          blobBytesRead += bytes;
          const record = {};
          blobUrls.set(url, record);
          if (blobUrls.size > 128) blobUrls.delete(blobUrls.keys().next().value);
          apply(blobRead, blob, []).then(buffer => digestBytes('SHA-256', buffer))
            .then(buffer => {
              const sha256 = Array.from(new Uint8Array(buffer), value =>
                value.toString(16).padStart(2, '0')).join('');
              record.identity = { protocol: 'observed-png-blob-bytes-v1', sha256, bytes };
            }).catch(() => {});
        } catch {}
        return url;
      },
    });
    const tracked = new Set(motionPaths);
    const firstMotion = [];
    const recentMotion = [];
    let motionCalls = 0;
    const clone = structuredClone.bind(globalThis);
    const NativeError = Error;
    let canvasSerial = 0,
      sequence = 0,
      omitted = false;
    let fillBudgetStart = 0,
      fillBudgetUsed = 0;
    let blendBudgetStart = 0,
      blendBudgetUsed = 0;
    let drawSiteBudgetStart = 0,
      drawSiteBudgetUsed = 0;
    const documentId = crypto.randomUUID();
    const canvasId = (canvas) => {
      if (!canvasIds.has(canvas)) canvasIds.set(canvas, 'canvas-' + ++canvasSerial);
      return canvasIds.get(canvas);
    };
    const state = (context) => {
      if (!clips.has(context)) clips.set(context, { clipped: false, stack: [], overflow: false });
      return clips.get(context);
    };
    const proto = CanvasRenderingContext2D.prototype;
    const ImageElement = HTMLImageElement,
      VideoElement = HTMLVideoElement,
      CanvasElement = HTMLCanvasElement;
    const Bitmap = typeof ImageBitmap === 'undefined' ? null : ImageBitmap;
    const Offscreen = typeof OffscreenCanvas === 'undefined' ? null : OffscreenCanvas;
    const get = (p, key) => Object.getOwnPropertyDescriptor(p, key).get;
    const imageWidth = get(ImageElement.prototype, 'naturalWidth'),
      imageHeight = get(ImageElement.prototype, 'naturalHeight');
    const videoWidth = get(VideoElement.prototype, 'videoWidth'),
      videoHeight = get(VideoElement.prototype, 'videoHeight');
    const canvasWidth = get(CanvasElement.prototype, 'width'),
      canvasHeight = get(CanvasElement.prototype, 'height');
    const bitmapWidth = Bitmap && get(Bitmap.prototype, 'width'),
      bitmapHeight = Bitmap && get(Bitmap.prototype, 'height');
    const offscreenWidth = Offscreen && get(Offscreen.prototype, 'width'),
      offscreenHeight = Offscreen && get(Offscreen.prototype, 'height');
    const contextCanvas = get(proto, 'canvas');
    const transform = proto.getTransform;
    const alpha = Object.getOwnPropertyDescriptor(proto, 'globalAlpha').get;
    const blendProperty = Object.getOwnPropertyDescriptor(proto, 'globalCompositeOperation');
    const composite = blendProperty.get;
    const fillStyle = get(proto, 'fillStyle');
    const imageSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'currentSrc').get;
    const videoSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentSrc').get;
    const projectPath = (u, prefix) => {
      if (!prefix || u.origin !== location.origin || !u.pathname.startsWith(prefix)) return;
      try {
        const path = decodeURIComponent(u.pathname.slice(prefix.length));
        if (
          path && path.length <= 400 && !/[\\?#\u0000-\u001f\u007f]/.test(path) &&
          path.split('/').every((p) => p && p !== '..' && !p.startsWith('.'))
        ) return path;
      } catch {}
    };
    const cleanSource = (source) => {
      let kind = 'unknown',
        url;
      if (source instanceof ImageElement) {
        kind = 'image';
        url = imageSrc.call(source);
      } else if (source instanceof VideoElement) {
        kind = 'video';
        url = videoSrc.call(source);
      } else if (source instanceof CanvasElement) kind = 'canvas';
      else if (Bitmap && source instanceof Bitmap) kind = 'imagebitmap';
      else if (Offscreen && source instanceof Offscreen) kind = 'offscreen';
      if (!url) return { kind, unknownReason: 'non-file-source' };
      const u = new URL(url, location.href);
      if (u.protocol === 'blob:') return { kind, unknownReason: 'blob' };
      if (u.protocol === 'data:') return { kind, unknownReason: 'data' };
      const prefix = location.pathname.match(/^\/[a-f0-9]{48}\//)?.[0];
      if (!prefix || u.origin !== location.origin || !u.pathname.startsWith(prefix))
        return { kind, unknownReason: 'remote' };
      const localPath = projectPath(u, prefix);
      if (!localPath) return { kind, unknownReason: 'unsafe-path' };
      // Never return a URL, origin, preview token, query or fragment.
      return { kind, localPath };
    };
    const caller = () => {
      const limit = Object.getOwnPropertyDescriptor(NativeError, 'stackTraceLimit')?.value;
      // Do not invoke a game-provided stack formatter or ask V8 for an unbounded stack.
      if (!Number.isInteger(limit) || limit < 1 || limit > 20 ||
        Object.hasOwn(NativeError, 'prepareStackTrace')) return;
      const prefix = location.pathname.match(/^\/[a-f0-9]{48}\//)?.[0];
      const stack = new NativeError().stack;
      if (typeof stack !== 'string' || stack.length > 8192) return;
      for (const line of stack.split('\n').slice(1)) {
        const match = /(https?:\/\/[^\s)]+):(\d+):(\d+)\)?$/.exec(line.trim());
        if (!match) continue;
        const path = projectPath(new URL(match[1]), prefix);
        const row = Number(match[2]), column = Number(match[3]);
        if (path && row > 0 && row <= 1e7 && column > 0 && column <= 1e7)
          return { path, line: row, column };
      }
    };
    const brightBlend = (mode) => mode === 'screen' || mode === 'lighter';
    Object.defineProperty(proto, 'globalCompositeOperation', {
      ...blendProperty,
      set(value) {
        let previous;
        try { previous = composite.call(this); } catch {}
        // Preserve native conversion and exceptions. Never coerce the value again.
        Reflect.apply(blendProperty.set, this, [value]);
        try {
          const mode = composite.call(this);
          if (mode === previous) return;
          const s = state(this);
          s.blend = undefined;
          if (!brightBlend(mode) || typeof value !== 'string') return;
          const now = performance.now();
          if (now - blendBudgetStart >= 100) {
            blendBudgetStart = now;
            blendBudgetUsed = 0;
          }
          if (blendBudgetUsed >= 12) return;
          blendBudgetUsed++;
          const site = caller();
          if (site) s.blend = { mode, site };
        } catch {}
      },
    });
    for (const name of ['save', 'restore', 'clip', 'reset']) {
      const d = Object.getOwnPropertyDescriptor(proto, name);
      if (!d?.value) continue;
      Object.defineProperty(proto, name, {
        ...d,
        value: function (...args) {
          let priorMode;
          if (name === 'restore') {
            try { priorMode = composite.call(this); } catch {}
          }
          const result = Reflect.apply(d.value, this, args);
          try {
            const s = state(this);
            if (name === 'save') {
              if (s.stack.length === 64) {
                s.stack.shift();
                s.clipped = true;
                s.overflow = true;
              }
              s.stack.push({ clipped: s.clipped, blend: s.blend });
            } else if (name === 'restore') {
              const saved = s.stack.pop();
              s.clipped = s.overflow ? true : saved?.clipped ?? s.clipped;
              const mode = composite.call(this);
              const blend = mode === priorMode ? s.blend : saved?.blend;
              s.blend = blend?.mode === mode ? blend : undefined;
            } else if (name === 'clip') s.clipped = true;
            else {
              s.clipped = false;
              s.stack.length = 0;
              s.overflow = false;
              s.blend = undefined;
            }
          } catch {}
          return result;
        },
      });
    }
    const draw = Object.getOwnPropertyDescriptor(proto, 'drawImage');
    Object.defineProperty(proto, 'drawImage', {
      ...draw,
      value: function (...args) {
        // Invoke the unchanged native operation first; failed calls retain native exceptions.
        const result = Reflect.apply(draw.value, this, args);
        sequence++;
        try {
          const source = args[0];
          // Do not coerce page objects twice or invoke page-defined dimension getters.
          if (!args.slice(1).every((value) => typeof value === 'number')) {
            omitted = true;
            return result;
          }
          const dimensions =
            source instanceof ImageElement
              ? [imageWidth.call(source), imageHeight.call(source)]
              : source instanceof VideoElement
                ? [videoWidth.call(source), videoHeight.call(source)]
                : source instanceof CanvasElement
                  ? [canvasWidth.call(source), canvasHeight.call(source)]
                  : Bitmap && source instanceof Bitmap
                    ? [bitmapWidth.call(source), bitmapHeight.call(source)]
                    : Offscreen && source instanceof Offscreen
                      ? [offscreenWidth.call(source), offscreenHeight.call(source)]
                      : null;
          if (!dimensions) {
            omitted = true;
            return result;
          }
          const [width, height] = dimensions,
            values = args.slice(1),
            matrix = Reflect.apply(transform, this, []),
            nativeTransform = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
          const finite = (v) => Number.isFinite(v) && Math.abs(v) <= 1e9;
          if (
            ![width, height, ...values, ...nativeTransform].every(finite) ||
            width < 0 ||
            height < 0
          ) {
            omitted = true;
            return result;
          }
          let sourceRect = { x: 0, y: 0, width, height },
            destRect;
          if (args.length === 3) destRect = { x: values[0], y: values[1], width, height };
          else if (args.length === 5)
            destRect = { x: values[0], y: values[1], width: values[2], height: values[3] };
          else if (args.length === 9) {
            sourceRect = { x: values[0], y: values[1], width: values[2], height: values[3] };
            destRect = { x: values[4], y: values[5], width: values[6], height: values[7] };
          } else {
            omitted = true;
            return result;
          }
          const canvas = contextCanvas.call(this);
          const s = state(this);
          const mode = composite.call(this);
          const clean = cleanSource(source);
          const blob = clean.unknownReason === 'blob' && source instanceof ImageElement
            ? blobUrls.get(imageSrc.call(source)) : undefined;
          const call = {
            sequence,
            pageTimeMs: performance.now(),
            canvasId: canvasId(canvas),
            source: clean,
            intrinsic: { width, height },
            sourceRect,
            destRect,
            transform: nativeTransform,
            globalAlpha: alpha.call(this),
            composite: mode,
            contextClip: s.clipped ? 'unknown' : 'none-observed',
          };
          if (blob) drawBlobs.set(call, blob);
          if (s.blend?.mode === mode) drawBlendSites.set(call, s.blend.site);
          // Bound stack work independently of game draw frequency. Missing
          // sites remain unknown; never reuse one image's caller for another.
          if (call.pageTimeMs - drawSiteBudgetStart >= 100) {
            drawSiteBudgetStart = call.pageTimeMs;
            drawSiteBudgetUsed = 0;
          }
          if (drawSiteBudgetUsed < 16) {
            drawSiteBudgetUsed++;
            const site = caller();
            if (site) drawSites.set(call, site);
          }
          calls.push(call);
          if (calls.length > 128) {
            calls.shift();
            omitted = true;
          }
          if (tracked.has(call.source.localPath) && call.globalAlpha > 0 && canvas.isConnected &&
              destRect.width > 0 && destRect.height > 0) {
            motionCalls++;
            const row = { ...call, buffer: { width: canvasWidth.call(canvas), height: canvasHeight.call(canvas) } };
            if (firstMotion.length < 64) firstMotion.push(row);
            else {
              recentMotion.push(row);
              if (recentMotion.length > 64) recentMotion.shift();
            }
          }
        } catch {
          omitted = true;
        }
        return result;
      },
    });
    const fill = Object.getOwnPropertyDescriptor(proto, 'fillRect');
    Object.defineProperty(proto, 'fillRect', {
      ...fill,
      value: function (...args) {
        const result = Reflect.apply(fill.value, this, args);
        try {
          if (args.length < 4 || !args.slice(0, 4).every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e9))
            return result;
          const canvas = contextCanvas.call(this);
          const area = canvasWidth.call(canvas) * canvasHeight.call(canvas);
          const matrix = Reflect.apply(transform, this, []);
          const m = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
          if (!area || !m.every((v) => Number.isFinite(v) && Math.abs(v) <= 1e9)) return result;
          const [x, y, width, height] = args;
          const ratio = Math.abs((m[0] * m[3] - m[1] * m[2]) * width * height) / area;
          // Leave small details and full-canvas background paints out of this probe.
          if (ratio < 0.025 || ratio >= 0.95) return result;
          const pageTimeMs = performance.now();
          if (pageTimeMs - fillBudgetStart >= 100) {
            fillBudgetStart = pageTimeMs;
            fillBudgetUsed = 0;
          }
          if (fillBudgetUsed >= 12) return result;
          fillBudgetUsed++;
          const style = fillStyle.call(this);
          const paint = typeof style === 'string' && /^[#a-z0-9(),. %+/-]{1,80}$/i.test(style)
            ? style : 'gradient-or-pattern';
          const site = caller();
          fills.push({
            canvasId: canvasId(canvas), pageTimeMs,
            destRect: { x, y, width, height }, transform: m, paint,
            globalAlpha: alpha.call(this), composite: composite.call(this),
            contextClip: state(this).clipped ? 'unknown' : 'none-observed',
            ...(site ? { site } : {}),
          });
          if (fills.length > 24) fills.shift();
        } catch {}
        return result;
      },
    });
    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');
    const original = descriptor.value;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      ...descriptor,
      value: function (...args) {
        const context = Reflect.apply(original, this, args);
        if (context && typeof args[0] === 'string') {
          const kind = args[0] === 'experimental-webgl' ? 'webgl' : args[0];
          if (['2d', 'webgl', 'webgl2', 'bitmaprenderer'].includes(kind)) contexts.set(this, kind);
          canvasId(this);
        }
        return context;
      },
    });
    Object.defineProperty(globalThis, '__lightmaoRenderingSnapshot', {
      configurable: false,
      get: () => {
        const rect = (r) => ({ x: r.x, y: r.y, width: r.width, height: r.height });
        const intersect = (a, b) => {
          const x = Math.max(a.x, b.x),
            y = Math.max(a.y, b.y);
          return {
            x,
            y,
            width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
            height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
          };
        };
        const canvases = Array.from(document.querySelectorAll('canvas'))
          .slice(0, 8)
          .map((canvas) => {
            const bbox = rect(canvas.getBoundingClientRect());
            let viewportIntersection = intersect(bbox, {
              x: 0,
              y: 0,
              width: innerWidth,
              height: innerHeight,
            });
            let complexCssClip = false;
            // Viewport-fixed boxes escape ordinary ancestor overflow. CSS transforms,
            // masks and nonrectangular clipping remain explicit diagnostic unknowns.
            const viewportFixed = getComputedStyle(canvas).position === 'fixed';
            let depth = 0;
            for (let node = canvas; node && depth++ < 32; node = node.parentElement) {
              const style = getComputedStyle(node);
              if (
                (style.clipPath && style.clipPath !== 'none') ||
                (style.maskImage && style.maskImage !== 'none') ||
                style.transform !== 'none'
              )
                complexCssClip = true;
              if (
                !viewportFixed &&
                node !== canvas &&
                /hidden|clip|scroll|auto/.test(style.overflowX + ' ' + style.overflowY)
              ) {
                const r = node.getBoundingClientRect();
                viewportIntersection = intersect(viewportIntersection, {
                  x: r.x + node.clientLeft,
                  y: r.y + node.clientTop,
                  width: node.clientWidth,
                  height: node.clientHeight,
                });
              }
            }
            if (depth >= 32) complexCssClip = true;
            const area = bbox.width * bbox.height;
            return {
              canvasId: canvasId(canvas),
              contextKind: contexts.get(canvas) || 'unknown',
              buffer: { width: canvas.width, height: canvas.height },
              bbox,
              viewportIntersection,
              cropRatio:
                area > 0
                  ? Math.max(
                      0,
                      Math.min(
                        1,
                        1 - (viewportIntersection.width * viewportIntersection.height) / area,
                      ),
                    )
                  : 0,
              clipAssessment: 'axis-aligned-css-boxes-only',
              complexCssClip,
            };
          });
        const ids = new Set(canvases.map((c) => c.canvasId)),
          pageTimeMs = performance.now();
        const retained = calls.filter((c) => ids.has(c.canvasId));
        const blendGroups = new Map();
        for (const draw of retained) {
          const { canvasId, composite: mode, globalAlpha } = draw;
          if (!brightBlend(mode) || globalAlpha <= 0) continue;
          const key = canvasId + ':' + mode;
          const site = drawBlendSites.get(draw);
          const group = blendGroups.get(key);
          if (!group) {
            blendGroups.set(key, { canvasId, mode, drawCalls: 1, site });
          } else {
            group.drawCalls++;
            if (group.site?.path !== site?.path || group.site?.line !== site?.line ||
                group.site?.column !== site?.column) group.site = undefined;
          }
        }
        const compositeOrigins = [...blendGroups.values()].filter((group) => group.site);
        const sampledSites = new Map();
        for (let i = retained.length - 1; i >= 0 && sampledSites.size < 16; i--) {
          const site = drawSites.get(retained[i]);
          if (site) sampledSites.set(retained[i], site);
        }
        return {
          version: 'canvas2d-draw-observation-v1',
          documentId,
          pageTimeMs,
          windowFromPageTimeMs: retained[0]?.pageTimeMs ?? pageTimeMs,
          totalCalls: sequence,
          truncated:
            omitted ||
            retained.length !== calls.length ||
            document.querySelectorAll('canvas').length > 8,
          canvases,
          drawCalls: clone(retained.map(call => {
            const blobBytes = drawBlobs.get(call)?.identity;
            const site = sampledSites.get(call);
            return { ...call,
              ...(site ? { site } : {}),
              ...(blobBytes ? { source: { ...call.source, blobBytes } } : {}),
            };
          })),
          partialFills: clone(fills.filter((item) => ids.has(item.canvasId) && pageTimeMs - item.pageTimeMs <= 500)),
          ...(compositeOrigins.length ? { compositeOrigins: clone(compositeOrigins) } : {}),
        };
      },
    });
    Object.defineProperty(globalThis, '__lightmaoCanvasContextSnapshot', {
      configurable: false,
      get: () =>
        Array.from(document.querySelectorAll('canvas'))
          .slice(0, 8)
          .map((canvas, index) => ({
            index,
            id: canvas.id.slice(0, 160),
            kind: contexts.get(canvas) || 'unknown',
          })),
    });
    if (tracked.size) Object.defineProperty(globalThis, '__lightmaoMotionSnapshot', {
      configurable: false,
      get: () => ({
        version: 'canvas2d-motion-observation-v1',
        documentId,
        throughPageTimeMs: performance.now(),
        totalCalls: motionCalls,
        draws: clone([...firstMotion, ...recentMotion]),
      }),
    });
  },
});
