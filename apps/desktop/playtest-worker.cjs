// Owned, ephemeral renderer. No application preload, login state or server keys.
const { app, BrowserWindow, session } = require('electron');
const { createInterface } = require('node:readline');
const { mkdirSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { browserInputCommand } = require('./browser-input-command.cjs');
const { PlaytestAudioRecorder } = require('./playtest-audio-recorder.cjs');
const { PlaytestVideoRecorder } = require('./playtest-video-recorder.cjs');
const activeDownloads = new Set();
// Each embedded tab has its own observation ids, navigation guard and queue.
// Only the standalone worker may change process state, bind stdio or quit the app.
function createRuntime(panel) {
const builtIn = !!panel || process.argv.includes('--lightmao-builtin-browser');
const browser = builtIn ? require('./builtin-browser.cjs') : undefined;
if (!panel) {
for (const key of Object.keys(process.env))
  if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_|WECHAT_PAY_|LIGHTMAO_BILLING_)/.test(key))
    delete process.env[key];
const profile = process.argv
  .find((a) => a.startsWith('--lightmao-playtest-profile='))
  ?.split('=')
  .slice(1)
  .join('=');
if (!profile || !isAbsolute(profile)) throw Error('Playtest requires an owned profile');
mkdirSync(profile, { recursive: true, mode: 0o700 });
app.setPath('userData', profile);
app.setName(builtIn ? 'LightMao Browser' : 'LightMao Playtest');
app.enableSandbox();
}
let win,
  navigationBlocks,
  audioRecorder,
  videoRecorder,
  prefix,
  allowedPage,
  canBrowse,
  redirectFailure,
  monitor = false,
  standaloneBackground = false,
  requestedViewport,
  lastObservationId,
  motionDocumentId,
  ready,
  queue = Promise.resolve();
const errors = [];
const dependencies = new Set(), failures = new Map();
let directNetwork = false;
let returnedFromPopup = false;
const popupParents = new Map();
function setDependencies(origins = []) {
  if (!directNetwork) return;
  dependencies.clear();
  for (const raw of origins) {
    const endpoint = URL.parse(raw);
    if (endpoint && !endpoint.username && !endpoint.password && ['http:', 'https:'].includes(endpoint.protocol))
      dependencies.add(endpoint.origin);
  }
  failures.clear();
}
function dependencyError(details, reason) {
  if (!directNetwork) return;
  const origin = URL.parse(details.url)?.origin;
  if (!origin || origin === 'null') return;
  const code = /^(?:net::)?[A-Z_0-9]+$/.test(reason) ? reason : 'REQUEST_FAILED';
  if (failures.get(origin)?.code === 'ORIGIN_BLOCKED' && code !== 'ORIGIN_BLOCKED') return;
  failures.set(origin, { origin, code, resource: details.resourceType });
  if (failures.size > 24) failures.delete(failures.keys().next().value);
}
const actionHistory = [];
let commandIndex = 0;
const world = 991;
let requestStage = 'command-validation';
const atStage = (stage) => { requestStage = stage; };
const rpcFailure = (reason) => Object.assign(Error('Browser RPC rejected'), { browserReason: reason });
async function readMotionSample() {
  if (monitor || !win?.webContents.getURL().startsWith(prefix)) return;
  try {
    const sample = await win.webContents.executeJavaScript('globalThis.__lightmaoMotionSnapshot || null');
    if (sample && Buffer.byteLength(JSON.stringify(sample)) <= 96 * 1024) return sample;
  } catch {}
}
// Serialized only for visual_capture. Keep this read-only and conservative:
// a mixed, icon, animated or decorated label needs a human/model looking at pixels.
function controlTextIssue(control) {
  if (!control.matches('button,a[href],input[type=submit],input[type=button],[role=button],[role=tab]'))
    return;
  const box = control.getBoundingClientRect();
  if (box.width < 4 || box.height < 4 || box.left < 0 || box.top < 0 ||
      box.right > innerWidth || box.bottom > innerHeight) return;
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (!hit || !control.contains(hit)) return;

  // Require one label, including simple nested spans. Do not return page text,
  // attribute values, selectors or colors through the diagnostics channel.
  const input = control.tagName === 'INPUT';
  if (input && !control.value.trim()) return;
  const walker = document.createTreeWalker(control, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let text, count = 0;
  for (let n = control; n; n = walker.nextNode()) {
    if (++count > 32) return;
    if (n.nodeType === Node.TEXT_NODE) {
      if (n.length > 256) return;
      if (!n.data.trim()) continue;
      if (text) return;
      text = n;
      continue;
    }
    if (n.matches('img,svg,canvas,video,picture,object,slot') || n.shadowRoot ||
        n.getAnimations().length || ['::before', '::after'].some(
          (p) => !['none', 'normal'].includes(getComputedStyle(n, p).content))) return;
    const style = getComputedStyle(n);
    if (style.backgroundImage !== 'none' || style.maskImage !== 'none' ||
        style.clipPath !== 'none' || style.clip !== 'auto' ||
        style.transform !== 'none' || style.textOverflow === 'ellipsis') return;
  }
  if (!text && !input) return;
  const parent = text?.parentElement || control;
  const style = getComputedStyle(parent);
  if (style.textShadow !== 'none' || parseFloat(style.webkitTextStrokeWidth) > 0 ||
      style.mixBlendMode !== 'normal' || style.filter !== 'none') return;
  let rect;
  if (text) {
    const range = document.createRange();
    range.selectNodeContents(text);
    const lines = range.getClientRects();
    if (lines.length > 1) return;
    rect = lines[0];
    if (!rect || !rect.width || !rect.height || style.visibility !== 'visible')
      return { reason: 'control-hidden' };
  }
  const fill = style.webkitTextFillColor || style.color;
  const transparent = (color) => /^rgba\(\d+, \d+, \d+, 0\)$/.test(color);
  if (transparent(fill) || parseFloat(style.fontSize) === 0) return { reason: 'control-hidden' };
  let background;
  for (let node = parent, depth = 0; node && depth < 32; node = node.parentElement, depth++) {
    const s = getComputedStyle(node);
    if (s.opacity === '0') return { reason: 'control-hidden' };
    if (s.backgroundImage !== 'none' || s.backgroundClip === 'text' ||
        s.mixBlendMode !== 'normal' || s.filter !== 'none' || s.boxShadow.includes('inset')) return;
    if (!background && !transparent(s.backgroundColor)) background = s.backgroundColor;
    if (rect && s.display !== 'inline' && s.display !== 'contents') {
      const bounds = node.getBoundingClientRect();
      const clipped = (mode, a, b, start, size) =>
        (mode === 'hidden' || mode === 'clip') &&
        Math.min(b, start + size) - Math.max(a, start) < (b - a) * 0.7;
      if (clipped(s.overflowX, rect.left, rect.right, bounds.left + node.clientLeft, node.clientWidth) ||
          clipped(s.overflowY, rect.top, rect.bottom, bounds.top + node.clientTop, node.clientHeight))
        return { reason: 'control-clipped' };
    }
    if (background && node.contains(control)) break;
  }
  // The host also checks this region of the real screenshot for painted text.
  if (fill === background && fill.startsWith('rgb(')) {
    const { left, top, right, bottom } = rect || box;
    return { reason: 'control-contrast', bounds: [left, top, right, bottom] };
  }
}
function installObserver(generic = false, crossSite = false) {
  if (globalThis.__lightmaoObserved) return;
  // Plain HTTP documents lack randomUUID but still expose getRandomValues.
  const observationKey = () => crypto.randomUUID?.() ??
    Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const documentIdentity = observationKey(),
    nodes = new Map(),
    ids = new WeakMap(),
    guardFailures = new WeakMap();
  // Only errors created here carry guard provenance. DOM/page exceptions must
  // never impersonate a guard by throwing an Error with a matching message.
  const rejectGuard = (reason) => {
    const error = Error('Observed action rejected');
    guardFailures.set(error, reason);
    throw error;
  };
  let serial = 0,
    last,
    publisherKind,
    previousState,
    stateChangedAt = performance.now(),
    stateSamples = 0,
    observerRafTicks = 0;
  // These ticks describe renderer responsiveness, not the game's simulation clock.
  const tick = () => {
    observerRafTicks++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const namedKeys = new Set(['UP', 'DOWN', 'LEFT', 'RIGHT', 'SPACE', 'ENTER', 'ESCAPE', 'SHIFT']);
  const supportedKey = (key) =>
    typeof key === 'string' && ((key.length === 1 && /^[A-Z0-9]$/.test(key)) || namedKeys.has(key));
  const nodeId = (e) => {
    if (!ids.has(e)) {
      const id = 'node-' + ++serial;
      ids.set(e, id);
    }
    nodes.set(ids.get(e), e);
    return ids.get(e);
  };
  // Work in the isolated world. Keep references to nodes, never accept a
  // selector from the caller. Cross-origin frames are reported explicitly.
  const scopes = new WeakMap();
  function accessibleRoots() {
    const roots = [];
    const visit = (root, path, shadow = false) => {
      roots.push(root);
      scopes.set(root, { path, shadow });
      if (!generic) return;
      for (const e of root.querySelectorAll('*')) {
        if (e.shadowRoot) visit(e.shadowRoot, path, true);
        if (e.tagName !== 'IFRAME' && e.tagName !== 'FRAME') continue;
        try {
          const child = e.contentDocument, parent = e.ownerDocument.defaultView;
          if (!child || !e.contentWindow) { limits.add('unavailable-frame'); continue; }
          const index = Array.prototype.indexOf.call(parent.frames, e.contentWindow);
          if (index < 0) { limits.add('unavailable-frame'); continue; }
          visit(child, [...path, index]);
        } catch { limits.add('unavailable-frame'); }
      }
    };
    visit(document, []);
    return roots;
  }
  function bounds(e) {
    const r = e.getBoundingClientRect();
    if (!generic || e.ownerDocument === document) return r;
    let left = r.left, top = r.top;
    for (let view = e.ownerDocument.defaultView; view && view !== window; view = view.parent) {
      const frame = view.frameElement;
      if (!frame) return r;
      const box = frame.getBoundingClientRect();
      left += box.left + frame.clientLeft;
      top += box.top + frame.clientTop;
    }
    return { left, top, width: r.width, height: r.height, right: left + r.width, bottom: top + r.height };
  }
  function hitTest(x, y) {
    let root = document, el;
    while (root) {
      const found = root.elementFromPoint(x, y);
      if (!found || found === el) break;
      el = found;
      if (el.shadowRoot) root = el.shadowRoot;
      else if (el.tagName === 'IFRAME' && el.contentDocument) {
        const box = el.getBoundingClientRect();
        x -= box.left + el.clientLeft;
        y -= box.top + el.clientTop;
        root = el.contentDocument;
      } else break;
    }
    return el;
  }
  const visible = (e) => {
    const r = bounds(e),
      s = getComputedStyle(e);
    return (
      (!e.checkVisibility || e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) &&
      r.width > 0 &&
      r.height > 0 &&
      r.bottom > 0 &&
      r.right > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth &&
      s.display !== 'none' &&
      s.visibility !== 'hidden' &&
      Number(s.opacity) !== 0
    );
  };
  const restricted = (element) => {
    const target = element?.closest('label')?.control || element;
    if (!target || target.closest('input[type=password],input[type=file],iframe,object,embed'))
      return true;
    const field = target.closest('input,textarea,[contenteditable],[role=textbox],select');
    return !!field && (
      /(?:^|\s)(?:one-time-code|current-password|new-password|cc-[\w-]+|webauthn)(?:$|\s)/i.test(
        field.getAttribute('autocomplete') || '',
      ) ||
      /password|passcode|passwd|credit.?card|card.?number|cvv|验证码|密码/i.test(
        [field.id, field.getAttribute('name'), field.getAttribute('aria-label'), field.placeholder].join(' '),
      )
    );
  };
  const limits = new Set();
  const excerpt = (text, limit, reason) => {
    if (text.length <= limit) return text;
    if (generic) limits.add(reason);
    if (limit > 0 && /[\uD800-\uDBFF]/.test(text[limit - 1])) limit--;
    return text.slice(0, limit);
  };
  const visibleText = roots => {
    let text = '';
    for (const root of roots) {
      const doc = root.ownerDocument ?? root;
      if (!doc.body) continue;
      const frame = doc.defaultView?.frameElement;
      if (frame && !visible(frame)) continue;
      const walker = doc.createTreeWalker(root.body ?? root, NodeFilter.SHOW_TEXT);
      const range = doc.createRange();
      // Hidden/offscreen text must never exhaust the visible-content budget.
      for (let node; (node = walker.nextNode());) {
        const e = node.parentElement ?? root.host;
        if (!e || e.closest('style,script,noscript,template,textarea,select') || restricted(e)) continue;
        const value = node.textContent.trim();
        if (!value || !visible(e)) continue;
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        if (box.top < doc.defaultView.innerHeight && box.left < doc.defaultView.innerWidth &&
            box.right > 0 && box.bottom > 0) {
          text += excerpt((text ? '\n' : '') + value, 256 * 1024 - text.length, 'visible-text');
          if (limits.has('visible-text')) return text;
        }
      }
    }
    return text;
  };
  const label = (e) =>
    excerpt((
      e.getAttribute('aria-label') ||
      e.getAttribute('title') ||
      e.labels?.[0]?.textContent ||
      e.placeholder ||
      (!generic || !e.matches('textarea,select,[contenteditable],[role=textbox]') ? e.textContent : '') ||
      (!generic || e.matches('input[type=button],input[type=submit]') ? e.value : '') ||
      e.tagName
    ).trim(), generic ? 1024 : 300, 'control-label');
  const formSignature = () =>
    JSON.stringify(
      [...document.querySelectorAll('input,textarea,select')]
        .slice(0, 100)
        .filter(e => !generic || !restricted(e))
        .map((e) => [nodeId(e), e.value, e.checked]),
    );
  const scriptPublisher = 'script[type="application/json"][data-lightmao-playtest]';
  const canvasPublisher = 'canvas[data-lightmao-playtest]';
  function readPlaytestPublisher(publisher, kind) {
    if (!publisher?.isConnected) return;
    const canvas = kind === 'canvas-attribute';
    if (canvas && !visible(publisher)) return;
    const text = canvas ? publisher.getAttribute('data-lightmao-playtest') : publisher.textContent;
    if (!text || text.length > 24000) return;
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      const { actions, ...flatState } = data;
      const state = canvas && !Object.hasOwn(data, 'state') ? flatState : data.state;
      const validState = state && typeof state === 'object' && !Array.isArray(state) &&
        JSON.stringify(state).length <= 8000;
      if (canvas && (!Array.isArray(actions) || !validState || !Object.keys(state).length ||
          !boundedJson(state))) return;
      return {
        publisher, kind,
        state: validState ? state : undefined,
        actions: Array.isArray(actions) ? actions.slice(0, 24) : [],
      };
    } catch {}
  }
  function readPlaytestContract(allowCanvasFallback = true) {
    const script = readPlaytestPublisher(document.querySelector(scriptPublisher), 'script-json');
    if (publisherKind === 'script-json' ||
        (!publisherKind && script && (script.actions.length || !allowCanvasFallback))) {
      publisherKind = 'script-json';
      return script;
    }
    const canvases = document.querySelectorAll(canvasPublisher);
    const canvas = canvases.length === 1 && readPlaytestPublisher(canvases[0], 'canvas-attribute');
    if (publisherKind === 'canvas-attribute') return canvas || undefined;
    if (canvas) {
      publisherKind = 'canvas-attribute';
      return canvas;
    }
    return script;
  }
  function readGameState() {
    return readPlaytestContract()?.state;
  }
  function boundedJson(value) {
    let entries = 0;
    function visit(item, depth) {
      if (++entries > 256 || depth > 6) return false;
      if (item === null || typeof item === 'boolean') return true;
      if (typeof item === 'number') return Number.isFinite(item);
      if (typeof item === 'string') return item.length <= 300;
      if (Array.isArray(item)) return item.length <= 64 && item.every((v) => visit(v, depth + 1));
      if (!item || typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype)
        return false;
      const pairs = Object.entries(item);
      return (
        pairs.length <= 64 &&
        pairs.every(
          ([key, value]) =>
            key.length <= 80 &&
            !['__proto__', 'prototype', 'constructor'].includes(key) &&
            visit(value, depth + 1),
        )
      );
    }
    return visit(value, 0);
  }
  function runtimeDiagnostics(gameState, canvasContexts, actionRejections, misplacedPlaytestState, playtestPublisher) {
    const findings = [],
      now = performance.now(),
      imageNodes = Array.prototype.slice.call(document.images, 0, 33),
      canvasNodes = Array.prototype.slice.call(document.querySelectorAll('canvas'), 0, 9),
      videoNodes = Array.prototype.slice.call(document.querySelectorAll('video'), 0, 9);
    if (misplacedPlaytestState)
      findings.push({
        code: 'playtest-contract-misplaced',
        severity: 'warning',
        provenance: 'browser-direct-observation',
        message: 'Canvas carries a playtest attribute but no input is registered. Publish live state and supported key actions together, or expose visible DOM controls.',
      });
    const size = (r) => ({
      width: Math.max(0, Math.min(1e15, r.width)),
      height: Math.max(0, Math.min(1e15, r.height)),
    });
    const images = imageNodes.slice(0, 32).map((e) => {
      const rendered = size(e.getBoundingClientRect()),
        parent = size(e.parentElement?.getBoundingClientRect() || { width: 0, height: 0 });
      const overflowRatio =
        parent.width > 0 && parent.height > 0
          ? Math.round(
              Math.max(rendered.width / parent.width, rendered.height / parent.height) * 1000,
            ) / 1000
          : undefined;
      const image = {
        node: nodeId(e),
        source: '',
        visible: visible(e),
        complete: e.complete,
        natural: { width: e.naturalWidth, height: e.naturalHeight },
        rendered,
        parent,
        ...(overflowRatio !== undefined ? { overflowRatio } : {}),
      };
      try {
        image.source = decodeURIComponent(
          new URL(e.currentSrc || e.src, location.href).pathname.split('/').pop() || '',
        ).slice(0, 160);
      } catch {}
      if (image.visible && overflowRatio > 2 && findings.length < 12)
        findings.push({
          code: 'image-overflow',
          severity: 'warning',
          provenance: 'browser-direct-observation',
          node: image.node,
          message: `Rendered image is ${overflowRatio}× its parent dimensions; compare the capture to distinguish clipping, intentional effects and layout overflow.`,
        });
      return image;
    });
    const canvases = canvasNodes.slice(0, 8).map((e, index) => {
      // Calling getContext on an unknown canvas could permanently select the wrong backend.
      const tracked = Array.isArray(canvasContexts)
        ? canvasContexts.find((c) => c.index === index && c.id === e.id)
        : undefined;
      const contextKind = ['2d', 'webgl', 'webgl2', 'bitmaprenderer'].includes(tracked?.kind)
        ? tracked.kind
        : 'unknown';
      const canvas = {
        node: nodeId(e),
        visible: visible(e),
        buffer: { width: e.width, height: e.height },
        rendered: size(e.getBoundingClientRect()),
        contextKind,
        sample: { status: 'unknown', reason: 'context-not-observed' },
      };
      if (!canvas.visible) canvas.sample.reason = 'not-visible';
      else if (contextKind !== '2d')
        canvas.sample.reason =
          contextKind === 'unknown' ? 'context-not-observed' : 'non-2d-context';
      else if (!e.width || !e.height) canvas.sample.reason = 'zero-buffer';
      else {
        try {
          const sample = document.createElement('canvas');
          sample.width = 32;
          sample.height = 32;
          const ctx = sample.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(e, 0, 0, 32, 32);
          const pixels = ctx.getImageData(0, 0, 32, 32).data;
          let alphaPixels = 0;
          for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) alphaPixels++;
          canvas.sample = { status: 'sampled', alphaPixels, samplePixels: 1024 };
          if (!alphaPixels && findings.length < 12)
            findings.push({
              code: 'canvas-transparent-sample',
              severity: 'info',
              provenance: 'browser-direct-observation',
              node: canvas.node,
              message:
                'Visible 2D canvas has no alpha in its 32×32 downsample. This is a point-in-time hint; inspect its intended role and capture before diagnosing a rendering bug.',
            });
        } catch {
          canvas.sample = { status: 'unknown', reason: 'pixel-read-unavailable-or-tainted' };
        }
      }
      return canvas;
    });
    const videos = videoNodes.slice(0, 8).map((e) => {
      let decodedFrames, totalVideoFrames;
      if (Number.isFinite(e.webkitDecodedFrameCount) && e.webkitDecodedFrameCount >= 0)
        decodedFrames = e.webkitDecodedFrameCount;
      try {
        const n = e.getVideoPlaybackQuality?.().totalVideoFrames;
        if (Number.isFinite(n) && n >= 0) totalVideoFrames = n;
      } catch {}
      return {
        node: nodeId(e),
        visible: visible(e),
        currentTime: Number.isFinite(e.currentTime) ? Math.max(0, e.currentTime) : 0,
        ...(Number.isFinite(e.duration) && e.duration >= 0 ? { duration: e.duration } : {}),
        readyState: e.readyState,
        paused: e.paused,
        ended: e.ended,
        ...(decodedFrames !== undefined ? { decodedFrames } : {}),
        ...(totalVideoFrames !== undefined ? { totalVideoFrames } : {}),
        ...(e.error
          ? { error: { code: e.error.code, message: String(e.error.message || '').slice(0, 240) } }
          : {}),
      };
    });
    const gameDeclared = { provenance: 'game-declared-untrusted', status: 'missing' };
    const probe = document.querySelector(
      'script[type="application/json"][data-lightmao-diagnostics]',
    );
    if (probe) {
      try {
        if (probe.textContent.length > 12000) throw Error('JSON exceeds 12000 characters');
        const data = JSON.parse(probe.textContent);
        if (!data || typeof data !== 'object' || Array.isArray(data) || !boundedJson(data))
          throw Error('JSON exceeds structural bounds');
        gameDeclared.status = 'available';
        gameDeclared.data = data;
        // No game-specific function names or assumptions: IDs must reference actual declared entities.
        if (Array.isArray(data.entities)) {
          const entities = data.entities.filter(
            (e) => e && typeof e === 'object' && ['string', 'number'].includes(typeof e.id),
          );
          const byId = new Map(entities.map((e) => [String(e.id), e]));
          for (const entity of entities) {
            const target = byId.get(String(entity.lastTarget));
            if (
              target &&
              (target.alive === false || (typeof target.hp === 'number' && target.hp <= 0)) &&
              findings.length < 12
            )
              findings.push({
                code: 'declared-inactive-target',
                severity: 'warning',
                provenance: 'game-declared-untrusted',
                message: `Declared entity ${String(entity.id).slice(0, 60)} lastTarget ${String(target.id).slice(0, 60)} is inactive. May be a historical target; compare samples and actual effects.`,
              });
          }
        }
      } catch (error) {
        gameDeclared.status = 'invalid';
        gameDeclared.reason = String(error.message || 'Invalid JSON').slice(0, 200);
      }
    }
    if (actionRejections.count && findings.length < 12)
      findings.push({
        code: 'declared-action-rejected',
        severity: 'warning',
        provenance: 'browser-direct-observation',
        message: `The observer ignored ${actionRejections.count} invalid or duplicate game action declarations. Use a unique ID (1–60 letters, digits, underscores, hyphens or colons), a nonempty label and a supported key.`,
      });
    const timing = {
      pageTimeMs: Math.round(now),
      observerRafTicks,
      stateSampleCount: ++stateSamples,
    };
    if (gameState) {
      const current = JSON.stringify(gameState);
      if (previousState !== undefined) timing.stateChanged = current !== previousState;
      if (previousState !== current) stateChangedAt = now;
      previousState = current;
      timing.stateUnchangedForMs = Math.max(0, Math.round(now - stateChangedAt));
      if (timing.stateUnchangedForMs >= 3000 && findings.length < 12)
        findings.push({
          code: 'state-unchanged',
          severity: 'info',
          provenance: 'game-declared-untrusted',
          message: `Playtest contract state has not changed for ${timing.stateUnchangedForMs} ms across observations. Static menus and incomplete probes are possible; verify progress using captures and inputs.`,
        });
    }
    return {
      version: 'browser-runtime-v1',
      observedAt: new Date().toISOString(),
      browser: {
        provenance: 'browser-direct-observation',
        images,
        canvases,
        videos,
        timing,
        ...(playtestPublisher ? { playtestPublisher } : {}),
        ...(actionRejections.unsupportedKeys.length ? { unsupportedKeyActions: actionRejections.unsupportedKeys } : {}),
        truncated: imageNodes.length > 32 || canvasNodes.length > 8 || videoNodes.length > 8,
      },
      gameDeclared,
      findings,
    };
  }
  function observe(canvasContexts) {
    const actions = [];
    limits.clear();
    if (generic) nodes.clear();
    // Avoid a long select starving all subsequent buttons. Keep the original
    // playtest limits and action numbering unchanged outside browser mode.
    let controlChars = 0;
    const reserve = (label) => {
      if (!generic || controlChars + label.length <= 512 * 1024) {
        controlChars += label.length;
        return true;
      }
      limits.add('control-text');
      return false;
    };
    // Upload widgets commonly hide their file input behind a button. Expose
    // these separately from text inputs, including when the button is a div.
    const roots = accessibleRoots();
    const uploads = [];
    if (generic) for (const root of roots) for (const e of root.querySelectorAll('input[type=file]')) {
      if (e.matches(':disabled')) continue;
      if (uploads.length >= 1024) { limits.add('uploads'); break; }
      const name = excerpt(e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.name || '选择文件', 1024, 'upload-label');
      const accept = excerpt(e.accept, 1024, 'upload-accept');
      if (!reserve(name + accept)) break;
      const { path, shadow } = scopes.get(root);
      const scope = [path.length ? '框架 ' + path.map(i => i + 1).join('.') : '', shadow ? 'Shadow DOM' : ''].filter(Boolean).join(' ');
      uploads.push({ id: nodeId(e) + ':upload', label: name, accept, multiple: e.multiple,
        ...(scope && { scope }), ...(e.webkitdirectory && { directory: true }) });
    }
    for (const root of roots) for (const e of root.querySelectorAll(
      'button,a[href],input,textarea,select,[role="button"],[role="tab"],[role="textbox"]' +
        (generic ? ',[contenteditable="true"],[role="link"],[role="menuitem"],summary' : ''),
    )) {
      if (actions.length >= (generic ? 4096 : 160)) { limits.add('controls'); break; }
      if (!visible(e) || e.disabled || e.getAttribute('aria-disabled') === 'true') continue;
      if (generic) {
        if (restricted(e)) continue;
        const rect = bounds(e);
        const hit = hitTest(
          Math.max(1, Math.min(innerWidth - 1, rect.left + rect.width / 2)),
          Math.max(1, Math.min(innerHeight - 1, rect.top + rect.height / 2)),
        );
        if (!hit || !e.contains(hit)) continue;
      }
      if (e.tagName === 'INPUT' && ['password', 'file', 'hidden'].includes(e.type)) continue;
      const node = nodeId(e),
        name = label(e);
      if (e.tagName === 'SELECT') {
        let options = 0;
        for (const option of e.options) {
          if (!generic && actions.length >= 160) break;
          if (option.disabled) continue;
          if (generic && (options >= 2048 || actions.length >= 4096)) { limits.add('options'); break; }
          if (generic && option.value.length > 1000) { limits.add('option-value'); continue; }
          const optionLabel = name + ' → ' + (generic ? excerpt(option.label, 1024, 'option-label') : option.label);
          if (!reserve(optionLabel)) break;
          actions.push({
            id: node + ':select:' + actions.length,
            operation: 'SELECT', node, label: optionLabel, value: option.value,
          });
          options++;
        }
      } else if (!reserve(name)) continue;
      else if (
        e.tagName === 'TEXTAREA' ||
        (e.tagName === 'INPUT' &&
          !['submit', 'button', 'checkbox', 'radio', 'range', 'color'].includes(e.type)) ||
        e.getAttribute('role') === 'textbox' || (generic && e.isContentEditable)
      )
        actions.push({
          id: node + ':fill',
          operation: 'TYPE_TEXT',
          node,
          label: name,
          value: String(e.value || '').slice(0, 1000),
        });
      else actions.push({ id: node + ':click', operation: 'CLICK', node, label: name });
    }
    const contract = generic ? undefined : readPlaytestContract(!actions.length);
    const gameState = contract?.state;
    const actionRejections = { count: 0, unsupportedKeys: [] };
    for (const action of contract?.actions || []) {
      const validId = typeof action?.id === 'string' && /^[\w:-]{1,60}$/.test(action.id);
      if (
        validId &&
        typeof action.label === 'string' &&
        action.label.trim() &&
        supportedKey(action.key) &&
        !actions.some((a) => a.id === 'game:' + action.id)
      ) {
        const holdMs = Number.isFinite(action.holdMs) ? action.holdMs : 120;
        actions.push({
          id: 'game:' + action.id,
          operation: 'PRESS_KEY',
          label: action.label.slice(0, 300),
          key: action.key,
          holdMs: Math.max(20, Math.min(500, Math.round(holdMs || 120))),
        });
      } else {
        actionRejections.count++;
        if (
          validId &&
          typeof action.key === 'string' &&
          /^[A-Za-z0-9_-]{1,16}$/.test(action.key) &&
          !supportedKey(action.key) &&
          actionRejections.unsupportedKeys.length < 8
        ) actionRejections.unsupportedKeys.push({ actionId: 'game:' + action.id, key: action.key });
      }
    }
    const misplacedPlaytestState = !actions.length &&
      (contract?.kind !== 'canvas-attribute' || actionRejections.count > 0) &&
      !!document.querySelector(canvasPublisher);
    if (scrollY > 0) actions.push({ id: 'scroll-up', operation: 'SCROLL_UP', label: '向上滚动' });
    if (scrollY + innerHeight < document.documentElement.scrollHeight - 2)
      actions.push({ id: 'scroll-down', operation: 'SCROLL_DOWN', label: '向下滚动' });
    actions.push({ id: 'wait', operation: 'WAIT', label: generic ? '等待 1 秒' : '等待1秒后重新观察页面与游戏状态' });
    last = {
      id: observationKey(),
      documentIdentity,
      forms: formSignature(),
      layout: [innerWidth, innerHeight, scrollX, scrollY],
      url: location.href,
      title: document.title,
      text: generic ? visibleText(roots) : (document.body?.innerText || '').slice(0, 16000),
      uploads,
      actions,
      gameState,
      playtestPublisher: contract?.publisher,
    };
    if (generic) return {
      id: last.id,
      url: last.url.slice(0, 4096),
      title: excerpt(last.title, 4096, 'title'),
      sourceTruncationReasons: [...limits],
      text: last.text,
      uploads,
      actions: last.actions.map(({ value, ...action }) => action),
    };
    return {
      id: last.id,
      url: last.url,
      title: last.title,
      text: last.text,
      actions: last.actions,
      gameState,
      runtimeDiagnostics: runtimeDiagnostics(
        gameState, canvasContexts, actionRejections, misplacedPlaytestState, contract?.kind,
      ),
    };
  }
  function checkLink(target) {
    const link = target?.closest('a[href],area[href]');
    if (!link) return;
    const url = URL.parse(link.getAttribute('href'), document.baseURI);
    if (!url || !['http:', 'https:'].includes(url.protocol) ||
        (!crossSite && (url.origin !== location.origin || link.getAttribute('target')?.toLowerCase() === '_blank')) ||
        url.username || url.password)
      rejectGuard('navigation-outside-preview');
  }
  function validate(id, point, upload = false) {
    if (
      !last ||
      last.id !== id ||
      last.documentIdentity !== documentIdentity ||
      last.url !== location.href ||
      last.forms !== formSignature() ||
      (generic && [innerWidth, innerHeight, scrollX, scrollY].some((v, i) => v !== last.layout[i]))
    )
      rejectGuard('stale-observation');
    if (generic && !upload) {
      const target = point ? hitTest(point.x, point.y) : document.activeElement;
      if (restricted(target) && (point || !target?.matches('input[type=file]'))) rejectGuard('occluded-target');
      if (point) checkLink(target);
    }
  }
  let selected, selectionTarget, selectionWindow;
  function uploadFrame(id, ref) {
    validate(id, null, true);
    const node = nodes.get(ref.split(':')[0]);
    if (!node?.isConnected) rejectGuard('stale-target');
    return scopes.get(node.getRootNode())?.path ?? [];
  }
  function recordSelection(event) {
    const input = event.composedPath()[0];
    if (event.isTrusted && input?.matches?.('input[type=file]') && (!selectionTarget || input === selectionTarget))
      selected = Array.from(input.files, f => ({ name: f.name, size: f.size, relative: f.webkitRelativePath }));
  }
  function startSelection(id, ref) {
    validate(id, null, true);
    const control = last.uploads.find(u => u.id === ref);
    const e = control && nodes.get(ref.split(':')[0]);
    if (control && (!e?.isConnected || e.type !== 'file' || e.matches(':disabled') ||
        !!e.webkitdirectory !== !!control.directory || excerpt(e.accept, 1024, 'upload-accept') !== control.accept || e.multiple !== control.multiple))
      rejectGuard('stale-target');
    if (!control && !last.actions.some(a => a.id === ref && a.operation === 'CLICK'))
      rejectGuard('unobserved-action');
    selected = undefined;
    selectionWindow = nodes.get(ref.split(':')[0]).ownerDocument.defaultView;
    selectionWindow.addEventListener('input', recordSelection, true);
    selectionWindow.addEventListener('change', recordSelection, true);
    selectionTarget = e;
    if (e) {
      e.addEventListener('change', recordSelection, true);
      e.addEventListener('input', recordSelection, true);
      e.click();
    }
  }
  function endSelection() {
    selectionTarget?.removeEventListener('change', recordSelection, true);
    selectionTarget?.removeEventListener('input', recordSelection, true);
    selectionTarget = undefined;
    selectionWindow?.removeEventListener('input', recordSelection, true);
    selectionWindow?.removeEventListener('change', recordSelection, true);
    selectionWindow = undefined;
    const result = selected;
    selected = undefined;
    return result;
  }
  function prepare(id, actionId) {
    validate(id);
    const action = last.actions.find((a) => a.id === actionId);
    if (!action) rejectGuard('unobserved-action');
    if (action.operation === 'PRESS_KEY') {
      const contract = readPlaytestContract();
      if (
        !contract ||
        contract.publisher !== last.playtestPublisher ||
        !contract.actions.some(
          (a) => typeof a?.id === 'string' && 'game:' + a.id === action.id && a.key === action.key &&
            Math.max(20, Math.min(500, Math.round((Number.isFinite(a.holdMs) ? a.holdMs : 120) || 120))) === action.holdMs,
        )
      )
        rejectGuard('stale-game-action');
      return action;
    }
    if (!action.node) return action;
    const e = nodes.get(action.node);
    if (!e?.isConnected || !visible(e) || e.disabled) rejectGuard('stale-target');
    if (generic && restricted(e)) rejectGuard('occluded-target');
    if (generic && action.operation === 'CLICK') checkLink(e);
    const r = bounds(e),
      x = Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2)),
      y = Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2));
    const top = generic ? hitTest(x, y) : document.elementFromPoint(x, y);
    if (top !== e && !e.contains(top)) rejectGuard('occluded-target');
    if (action.operation === 'CLICK' && label(e) !== action.label)
      rejectGuard('stale-target-label');
    if (
      action.operation === 'SELECT' &&
      ![...e.options].some((o) => !o.disabled && o.value === action.value)
    )
      rejectGuard('stale-option');
    return { ...action, x, y };
  }
  function scrollViewport({ x, y, deltaY }) {
    // A native view can acknowledge a wheel event without moving. Scroll
    // the innermost scrollable surface at the same point, once, in CSS pixels.
    for (let e = hitTest(x, y); e; e = e.parentElement ?? e.getRootNode().host) {
      if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(e).overflowY)) continue;
      const room = deltaY > 0 ? e.scrollHeight - e.clientHeight - e.scrollTop : e.scrollTop;
      if (room > 0) {
        e.scrollBy({ top: deltaY, behavior: 'instant' });
        return;
      }
    }
    window.scrollBy({ top: deltaY, behavior: 'instant' });
  }
  function focus(node) {
    const e = nodes.get(node);
    if (!e?.isConnected) rejectGuard('stale-target');
    e.focus();
    if (generic && (e.getRootNode().activeElement !== e || restricted(e) || !visible(e)))
      rejectGuard('stale-target');
  }
  function select(node, value) {
    const e = nodes.get(node);
    if (!e?.isConnected || e.tagName !== 'SELECT') rejectGuard('stale-target');
    e.value = value;
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function inspectControls(id, inspect) {
    if (!last || last.id !== id || last.url !== location.href) rejectGuard('stale-observation');
    const findings = [];
    for (const action of last.actions.slice(0, 48)) {
      if (action.operation !== 'CLICK') continue;
      const e = nodes.get(action.node);
      if (!e?.isConnected || !visible(e) || e.disabled || action.label !== label(e)) continue;
      const finding = inspect(e);
      if (finding) findings.push({ id: action.id, ...finding });
    }
    return findings;
  }
  globalThis.__lightmaoObserved = {
    inspectControls,
    observe, prepare, validate, focus, select, scrollViewport, readGameState, uploadFrame, startSelection, endSelection,
    failureReason: (error) => guardFailures.get(error) || 'observer-exception',
  };
}
async function evaluate(expression, stage, userGesture = false) {
  atStage(stage);
  if (!win || win.isDestroyed()) throw rpcFailure('window-closed');
  if (!allowedPage(win.webContents.getURL()) && !(popupParents.size && win.webContents.getURL() === "about:blank"))
    throw rpcFailure('navigation-outside-preview');
  let result;
  try {
    result = await win.webContents.executeJavaScriptInIsolatedWorld(world, [{
      code: '(async()=>{try{return {ok:true,value:await (' + expression +
        ')}}catch(error){return {ok:false,reason:globalThis.__lightmaoObserved?.failureReason(error)||"observer-exception"}}})()',
    }], userGesture);
  } catch {
    throw redirectFailure ?? rpcFailure('renderer-evaluation-failed');
  }
  if (redirectFailure) throw redirectFailure;
  if (!result?.ok) {
    const reasons = ['stale-observation', 'unobserved-action', 'stale-game-action', 'navigation-outside-preview',
      'stale-target', 'occluded-target', 'stale-target-label', 'stale-option'];
    throw rpcFailure(reasons.includes(result?.reason) ? result.reason : 'observer-exception');
  }
  return result.value;
}
async function capturePage() {
  atStage('capture-page');
  try {
    return await win.webContents.capturePage();
  } catch {
    throw rpcFailure('capture-failed');
  }
}
async function viewportReceipt(png, before) {
  // Fixed isolated-world/host readback. Neither the game nor the model supplies this code.
  const actual = await evaluate('({innerWidth,innerHeight,devicePixelRatio})', 'viewport-readback');
  const contentBounds = win.getContentBounds(),
    windowBounds = win.getBounds();
  if (
    !Number.isInteger(actual.innerWidth) ||
    !Number.isInteger(actual.innerHeight) ||
    actual.innerWidth <= 0 ||
    actual.innerHeight <= 0 ||
    !Number.isFinite(actual.devicePixelRatio) ||
    actual.devicePixelRatio <= 0
  )
    throw Error('VIEWPORT_MEASUREMENT_UNAVAILABLE');
  const receipt = {
    version: 'playtest-viewport-v1',
    sizing: monitor ? 'outer-window' : 'content-viewport',
    requestedViewport,
    contentBounds,
    windowBounds,
    ...actual,
    viewportMatchesRequest:
      actual.innerWidth === requestedViewport.width &&
      actual.innerHeight === requestedViewport.height &&
      contentBounds.width === requestedViewport.width &&
      contentBounds.height === requestedViewport.height,
    observedAt: new Date().toISOString(),
  };
  if (png) {
    if (
      png.length < 24 ||
      !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      throw Error('CAPTURE_DIMENSIONS_UNAVAILABLE');
    // Inspect the actual encoded bytes, not NativeImage's potentially DIP-sized representation.
    const width = png.readUInt32BE(16),
      height = png.readUInt32BE(20),
      expectedWidth = Math.round(actual.innerWidth * actual.devicePixelRatio),
      expectedHeight = Math.round(actual.innerHeight * actual.devicePixelRatio),
      viewportStable =
        !!before &&
        before.innerWidth === actual.innerWidth &&
        before.innerHeight === actual.innerHeight &&
        before.devicePixelRatio === actual.devicePixelRatio &&
        before.contentBounds.width === contentBounds.width &&
        before.contentBounds.height === contentBounds.height;
    receipt.capture = {
      width,
      height,
      expectedWidth,
      expectedHeight,
      viewportStable,
      matchesViewport:
        viewportStable &&
        Math.abs(width - expectedWidth) <= 1 &&
        Math.abs(height - expectedHeight) <= 1,
    };
  }
  return receipt;
}
function requireGameViewport(receipt) {
  if (
    !monitor && !builtIn &&
    (!receipt.viewportMatchesRequest || (receipt.capture && !receipt.capture.matchesViewport))
  )
    throw Object.assign(
      Error(
        'VIEWPORT_SIZE_MISMATCH requested=' +
          receipt.requestedViewport.width +
          'x' +
          receipt.requestedViewport.height +
          ' actual=' +
          receipt.innerWidth +
          'x' +
          receipt.innerHeight +
          (receipt.capture
            ? ' capture=' + receipt.capture.width + 'x' + receipt.capture.height
            : ''),
      ),
      { viewportReceipt: receipt },
    );
}
async function observe() {
  const viewport = await viewportReceipt();
  requireGameViewport(viewport);
  await evaluate('(' + installObserver.toString() + ')(' + builtIn + ',' + canBrowse() + ')', 'observer-install');
  let contexts = [];
  if (!builtIn && !monitor && win?.webContents.getURL().startsWith(prefix)) {
    try {
      // Fixed readback only; page/model input is never interpolated as executable code.
      contexts = await win.webContents.executeJavaScript(`(() => {
        const snapshot = globalThis.__lightmaoCanvasContextSnapshot;
        return Array.isArray(snapshot) ? snapshot.slice(0, 8).filter(c => c &&
          Number.isInteger(c.index) && c.index >= 0 && c.index < 8 &&
          typeof c.id === 'string' && c.id.length <= 160 &&
          ['2d','webgl','webgl2','bitmaprenderer','unknown'].includes(c.kind)) : [];
      })()`);
    } catch {}
  }
  const observation = await evaluate(
    'globalThis.__lightmaoObserved.observe(' + JSON.stringify(contexts) + ')',
    'observer-observe',
  );
  lastObservationId = observation.id;
  if (builtIn) return observation;
  return {
    ...observation,
    runtimeDiagnostics: { ...observation.runtimeDiagnostics, viewportReceipt: viewport },
    recentActions: actionHistory.slice(-10),
  };
}
async function dispatch(action, command, background = false) {
  if (background && action.operation === 'CLICK') {
    for (const type of ['mousePressed', 'mouseReleased'])
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, x: command.x, y: command.y, button: 'left', clickCount: 1,
      });
    return;
  }
  if (builtIn && (action.operation === 'SCROLL_UP' || action.operation === 'SCROLL_DOWN')) {
    const scroll = { x: command.x, y: command.y, deltaY: -command.deltaY };
    await evaluate('globalThis.__lightmaoObserved.scrollViewport(' + JSON.stringify(scroll) + ')', 'action-dispatch');
    return;
  }
  if (action.operation === 'CLICK') {
    win.webContents.sendInputEvent({
      type: 'mouseDown',
      x: command.x,
      y: command.y,
      button: 'left',
      clickCount: 1,
    });
    win.webContents.sendInputEvent({
      type: 'mouseUp',
      x: command.x,
      y: command.y,
      button: 'left',
      clickCount: 1,
    });
  } else if (action.operation === 'TYPE_TEXT') {
    await evaluate('globalThis.__lightmaoObserved.focus(' + JSON.stringify(action.node) + ')', 'action-focus');
    atStage('action-dispatch');
    win.webContents.selectAll();
    await win.webContents.insertText(command.text);
  } else if (action.operation === 'SELECT')
    await evaluate(
      'globalThis.__lightmaoObserved.select(' +
        JSON.stringify(action.node) +
        ',' +
        JSON.stringify(command.value) +
        ')',
      'action-select',
    );
  else if (action.operation === 'PRESS_KEY') {
    const key = command.key;
    if (!background && (!panel || win.canFocus?.())) win.webContents.focus();
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: key });
    await new Promise((done) => setTimeout(done, command.holdMs));
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: key });
  } else if (action.operation === 'SCROLL_DOWN' || action.operation === 'SCROLL_UP')
    win.webContents.sendInputEvent({
      type: 'mouseWheel',
      x: command.x,
      y: command.y,
      deltaY: command.deltaY,
      deltaX: command.deltaX,
      canScroll: true,
    });
  else if (builtIn && action.operation === 'back') win.webContents.navigationHistory.goBack();
  else if (builtIn && action.operation === 'forward') win.webContents.navigationHistory.goForward();
  else if (builtIn && action.operation === 'reload') win.webContents.reload();
  else if (action.operation === 'WAIT') await new Promise((done) => setTimeout(done, command.waitMs));
  else throw Error('Unsupported observed action');
}

function browserVisible() {
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
}
function browserReady() {
  return win?.canOperate?.() ?? (standaloneBackground ? !!win && !win.isDestroyed() : browserVisible());
}

async function browserView() {
  if (!win || win.isDestroyed()) throw rpcFailure('window-closed');
  const observation = await observe();
  const { width, height } = win.getContentBounds();
  const history = win.webContents.navigationHistory;
  return {
    observation,
    ...((popupParents.size || returnedFromPopup) && { popup: { depth: popupParents.size, returned: returnedFromPopup } }),
    ...(downloads.length && {
      download: { ...downloads.at(-1) },
      downloads: downloads.map(item => ({ ...item })),
    }),
    ...(batches.some(item => item.expected) && {
      downloadBatches: batches.filter(item => item.expected).map(({ batch, expected, received, until }) =>
        ({ batch, expected, missing: Math.max(0, expected - received), expired: Date.now() > until })),
    }),
    permissionNotice: win.permissionNotice?.(),
    ...(win.permissionNotice?.pending?.() && { permissionPending: true }),
    ...(failures.size && { networkFailures: [...failures.values()] }),
    viewport: { width, height },
    visible: browserVisible(),
    ...(!browserVisible() && browserReady() && { background: true }),
    canGoBack: !!popupParents.size || history.canGoBack(),
    canGoForward: history.canGoForward(),
    contextIsolation: true, sandbox: true, nodeIntegration: false,
  };
}

const downloads = [], batches = [];
function startDownloads(expected) {
  const until = Date.now() + 120000;
  // Keep active or explicitly awaited exports across later unrelated inputs.
  for (let i = batches.length - 1; i >= 0; i--)
    if (!batches[i].expected && !batches[i].received) batches.splice(i, 1);
  batches.push({ batch: randomUUID(), expected, received: 0, until });
}
async function verifyDownload(status) {
  const { open, lstat } = require('node:fs/promises');
  const file = await open(status.path, 'r');
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size !== status.bytes || before.size === 0) throw Error();
    const digest = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
    const after = await lstat(status.path);
    if (after.dev !== before.dev || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs ||
        after.size !== before.size || !after.isFile()) throw Error();
    Object.assign(status, { state: 'completed', verified: true, sha256: digest.digest('hex') });
  } finally { await file.close(); }
}
function acceptDownload(item) {
  const active = batches.filter(batch => Date.now() <= batch.until);
  const job = active.find(batch => batch.expected > batch.received) ?? active.at(-1);
  if (!job || !browserReady() || !panel?.agentActive()) return;
  const { basename, parse } = require('node:path');
  const { lstatSync } = require('node:fs');
  const filename = basename(item.getFilename());
  if (!filename || filename === '.' || filename === '..') return;
  const { name, ext } = parse(filename);
  let path;
  try {
    const folder = app.getPath('downloads');
    for (let i = 0; ; i++) {
      const suffix = !i ? '' : ' (' + (i < 100 ? i : randomUUID()) + ')';
      path = join(folder, name + suffix + ext);
      if (!activeDownloads.has(path) && !lstatSync(path, { throwIfNoEntry: false })) break;
    }
    item.setSavePath(path);
  } catch {
    // Leave the normal Chromium destination picker available.
    return;
  }
  activeDownloads.add(path);
  job.received++;
  const status = { state: 'progressing', path, bytes: 0, batch: job.batch, id: randomUUID() };
  downloads.push(status);
  item.on('updated', (_event, state) => {
    status.state = state;
    status.bytes = item.getReceivedBytes();
  });
  item.once('done', (_event, state) => {
    activeDownloads.delete(path);
    status.state = state;
    status.bytes = item.getReceivedBytes();
    if (state === 'completed') {
      status.state = 'verifying';
      void verifyDownload(status).catch(() => { status.state = 'verification-failed'; status.verified = false; });
    }
  });
}
async function browserInput(request) {
  const { observationId, input } = request;
  if (!observationId || observationId !== lastObservationId)
    throw rpcFailure('stale-observation');
  if (!browserReady()) throw rpcFailure('window-closed');
  const background = standaloneBackground || (panel ? !(win.canFocus?.() ?? browserVisible()) : !win.isFocused());
  const needsSession = input.action === 'upload' ||
    (background && ['activate', 'click', 'press'].includes(input.action));
  atStage('action-prepare');
  const result = needsSession
    ? await require('./browser-upload.cjs').withInputSession(win.webContents, background,
        () => applyBrowserInput(request, background))
    : await applyBrowserInput(request, background);
  return { ...await browserView(), ...result };
}
async function applyBrowserInput(request, background) {
  const { observationId, input } = request;
  if (background && ['activate', 'click', 'upload'].includes(input.action)) {
    // A newly mounted view may have measured DOM before its first compositor
    // frame. Wait before validating, never retry an input to compensate.
    await evaluate('new Promise(resolve => { setTimeout(() => resolve(true), 120);' +
      'requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))) })', 'action-prepare');
  }
  if (!browserReady() || observationId !== lastObservationId) throw rpcFailure('stale-observation');
  if (input.action === 'upload') {
    request._filesDispatched = false;
    atStage('action-prepare');
    const { selectFiles } = require('./browser-upload.cjs');
    const args = JSON.stringify(observationId) + ',' + JSON.stringify(input.actionId);
    const wc = win.webContents;
    const url = wc.getURL();
    const current = () => browserReady() && observationId === lastObservationId && wc.getURL() === url;
    let selected, folder;
    try {
      const framePath = await evaluate('globalThis.__lightmaoObserved.uploadFrame(' + args + ')', 'action-prepare');
      folder = await selectFiles(wc, request, async () => {
        const button = input.actionId.endsWith(':click')
          ? await evaluate('globalThis.__lightmaoObserved.prepare(' + args + ')', 'action-prepare')
          : undefined;
        await evaluate('globalThis.__lightmaoObserved.startSelection(' + args + ')', 'action-prepare', true);
        if (button && current()) {
          request._acted = true;
          await dispatch(button, browserInputCommand(button), background);
        }
      }, current, framePath);
    } finally {
      lastObservationId = undefined;
      selected = await evaluate('globalThis.__lightmaoObserved.endSelection()', 'action-settle').catch(() => {});
    }
    const { basename } = require('node:path');
    if (folder) return { fileSelection: folder };
    const verified = selected?.length === input.files.length &&
        selected.every((file, index) => file.name === basename(input.files[index]));
    return { fileSelection: { count: input.files.length, verified } };
  }
  if (input.action === 'back' && popupParents.size && !win.webContents.navigationHistory.canGoBack()) {
    const child = win;
    await evaluate('globalThis.__lightmaoObserved.validate(' + JSON.stringify(observationId) + ',null,true)',
      'action-prepare');
    if (child !== win || observationId !== lastObservationId) throw rpcFailure('stale-observation');
    request._acted = true;
    lastObservationId = undefined;
    child.close();
    for (let i = 0; i < 50 && win === child; i++) await new Promise(done => setTimeout(done, 40));
    if (win === child) throw rpcFailure('window-closed');
    return;
  }
  let action, command;
  if (input.action === 'activate') {
    action = await evaluate(
      'globalThis.__lightmaoObserved.prepare(' + JSON.stringify(observationId) +
        ',' + JSON.stringify(input.actionId) + ')', 'action-prepare',
    );
    command = browserInputCommand(action, input.text);
  } else {
    command = browser.directCommand(input, win.getContentBounds(), win.webContents.navigationHistory);
    const point = command.operation === 'CLICK' ? { x: command.x, y: command.y } : null;
    await evaluate(
      'globalThis.__lightmaoObserved.validate(' + JSON.stringify(observationId) +
        ',' + JSON.stringify(point) + ')', 'action-prepare',
    );
    action = command;
  }
  if (panel && (!browserReady() || observationId !== lastObservationId))
    throw rpcFailure('stale-observation');
  // Consume one observation even when navigation races the post-input read.
  lastObservationId = undefined;
  request._acted = true;
  atStage('action-dispatch');
  const rejected = navigationBlocks();
  if (!background && (!panel || win.canFocus?.())) win.webContents.focus();
  if (['CLICK', 'PRESS_KEY'].includes(command.operation)) {
    if (panel?.agentActive()) startDownloads(input.expectedDownloads);
  }
  await dispatch(action, command, background);
  atStage('action-settle');
  await browser.settle(win.webContents, navigationBlocks, rejected);
}
async function handle(input) {
  if (input.op === 'init') {
    atStage('initialization');
    if (win) throw Error('Already initialized');
    const url = new URL(input.url);
    monitor = !builtIn && input.monitor === true;
    standaloneBackground = !panel && builtIn && input.background === true;
    if (standaloneBackground) app.dock?.hide();
    const direct = !!panel && input.fullAccess === true && !input.resourceScope;
    directNetwork = direct;
    setDependencies(input.allowedOrigins);
    const publicSite = builtIn && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && (direct || url.hostname !== '127.0.0.1')));
    if (
      !builtIn && (monitor
        ? !['http:', 'https:'].includes(url.protocol) || url.username || url.password
        : url.protocol !== 'http:' ||
          url.hostname !== '127.0.0.1' ||
          !/^\/[a-f0-9]{48}\//.test(url.pathname))
    )
      throw Error('Only owned loopback preview allowed');
    prefix = monitor || publicSite
      ? url.origin + '/'
      : url.origin + url.pathname.slice(0, url.pathname.indexOf('/', 1) + 1);
    canBrowse = () => publicSite && (input.fullAccess === true || !!panel?.manual || !!panel?.detached?.());
    allowedPage = publicSite ? browser.navigationFor(url, canBrowse) : target => target.startsWith(prefix);
    await app.whenReady();
    requestedViewport = {
      width: input.viewport?.width ?? 1040,
      height: input.viewport?.height ?? 760,
    };
    if (
      !monitor &&
      Object.values(requestedViewport).some(
        (value) => !Number.isInteger(value) || value < 240 || value > 1920,
      )
    )
      throw Error('Invalid game viewport: integer dimensions must be 240..1920');
    if (monitor)
      requestedViewport = {
        width: Math.max(240, Math.min(1920, Number(requestedViewport.width) || 1040)),
        height: Math.max(240, Math.min(1920, Number(requestedViewport.height) || 760)),
      };
    const saved = publicSite && panel?.partition;
    if (saved && input.resourceScope !== undefined) throw Error('项目预览不能使用账号档案');
    const partition = saved || session.fromPartition('lightmao-playtest-' + randomUUID(), { cache: false });
    let registerView;
    // Public sign-in flows need Chromium's native cookie jar across redirects.
    if (saved || (panel && publicSite && input.fullAccess === true && input.resourceScope === undefined)) {
      registerView = await require('./browser-profiles.cjs').prepareProfile(partition);
    } else {
      partition.on('will-download', (event) => event.preventDefault());
      partition.setPermissionRequestHandler((_w, _p, callback) => callback(false));
      partition.setPermissionCheckHandler(() => false);
      if (panel) await partition.setProxy({mode:'direct'});
      if (builtIn) await browser.secureBrowser(partition, url, input.resourceScope, panel?.manual, canBrowse);
    }
    const redirects = publicSite && browser.redirectGuard();
    const checkRequest = (details, callback) => {
      if (redirects && details.resourceType === 'mainFrame' && /^https?:/.test(details.url) &&
          redirects.repeated(details.url)) {
        redirectFailure = rpcFailure('redirect-loop');
        panel?.reportError?.(browser.browserMessage(redirectFailure, false));
        return callback({ cancel: true });
      }
      // Root-relative build assets resolve beside the selected entry page.
      // Keep navigation and the independent resource-scope header unchanged.
      if (!monitor && (input.visualAssets === true || builtIn) && input.resourceScope &&
          details.method === 'GET' && (builtIn || !['mainFrame', 'subFrame'].includes(details.resourceType)) &&
          details.url.startsWith(url.origin + '/') && !details.url.startsWith(prefix)) {
        const path = details.url.slice(url.origin.length + 1);
        return callback({ redirectURL: new URL('.', url).href + path });
      }
      const asset = publicSite && browser.publicAsset(details);
      const socket = publicSite && /^wss?:/.test(details.url) &&
        allowedPage(details.url.replace(/^ws/, 'http'));
      callback({
        cancel:
          !asset && !socket && !allowedPage(details.url) &&
          !details.url.startsWith('data:') &&
          !details.url.startsWith('blob:') &&
          details.url !== 'about:blank',
      });
    };
    if (!registerView) partition.webRequest.onBeforeRequest(checkRequest);
    if (!monitor && input.resourceScope !== undefined) {
      if (typeof input.resourceScope !== 'string' || !/^[a-f0-9]{48}$/.test(input.resourceScope))
        throw Error('Invalid playtest resource scope');
      const header = 'x-lightmao-playtest-resource-scope';
      partition.webRequest.onBeforeSendHeaders((details, callback) => {
        const requestHeaders = details.requestHeaders;
        if (details.method === 'GET' && details.url.startsWith(prefix)) {
          for (const name of Object.keys(requestHeaders))
            if (name.toLowerCase() === header) delete requestHeaders[name];
          requestHeaders[header] = input.resourceScope;
        }
        callback({ requestHeaders });
      });
    }
    let motionArgument;
    if (!builtIn && input.motionPaths !== undefined) {
      const paths = input.motionPaths;
      if (monitor || !Array.isArray(paths) || !paths.length || paths.length > 256 ||
          paths.some((path) => typeof path !== 'string' || path.length > 400 ||
            /[\\?#\u0000-\u001f\u007f]/u.test(path) ||
            !path.split('/').every((part) => part && !part.startsWith('.'))) ||
          new Set(paths).size !== paths.length)
        throw Error('Invalid playtest motion paths');
      const encoded = encodeURIComponent(JSON.stringify(paths));
      if (encoded.length > 64 * 1024) throw Error('Playtest motion paths exceed transport budget');
      motionArgument = '--lightmao-motion-paths=' + encoded;
    }
    win = panel ? await panel.attach(partition) : new BrowserWindow({
      ...requestedViewport,
      // Games require the full requested CSS viewport, including tall mobile layouts.
      // Registered monitor windows retain their existing outer-window sizing semantics.
      ...(!monitor ? { useContentSize: true, enableLargerThanScreen: !builtIn } : {}),
      // Windows frame and menu rounding can add pixels to hidden captures at high DPI.
      ...(!monitor && !input.visible && process.platform === 'win32' ? { frame: false } : {}),
      show: builtIn ? !standaloneBackground : !!input.visible,
      title: builtIn ? 'LightMao · 内置浏览器' : 'LightMao · 游戏试玩',
      webPreferences: {
        session: partition,
        ...(!monitor && !builtIn ? { preload: join(__dirname, 'playtest-observer-preload.cjs') } : {}),
        ...(builtIn ? { devTools: false, disableDialogs: true, spellcheck: false, navigateOnDragDrop: false } : {}),
        ...(motionArgument ? { additionalArguments: [motionArgument] } : {}),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });
    registerView?.(win.webContents, checkRequest, {
      directOrigin: direct ? url.origin : undefined, sameHost: direct, origins: dependencies, rejected: dependencyError,
      download: direct && !panel.manual ? acceptDownload : undefined,
    });
    if (!panel) win.setMenu(null);
    if (builtIn) {
      const openPopup = panel?.popup && publicSite ? (opener, options) => {
        const parent = { win: opener, blocks: navigationBlocks };
        popupParents.set(opener.webContents, parent);
        const nested = panel.popup({
          ...options, show: false,
          webPreferences: { ...options.webPreferences, session: partition,
            sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
            devTools: false, disableDialogs: true, navigateOnDragDrop: false, backgroundThrottling: false },
        }, restored => {
          const previous = popupParents.get(restored);
          if (!previous) return;
          win = previous.win;
          navigationBlocks = previous.blocks;
          for (const wc of popupParents.keys())
            if (wc === restored || wc.isDestroyed()) popupParents.delete(wc);
          returnedFromPopup = true;
          lastObservationId = undefined;
        });
        const wc = nested.webContents;
        registerView?.(wc, checkRequest, {
          directOrigin: direct ? url.origin : undefined, sameHost: direct, origins: dependencies,
          rejected: dependencyError, download: direct && !panel.manual ? acceptDownload : undefined,
        });
        win = nested;
        lastObservationId = undefined;
        returnedFromPopup = false;
        wc.setAudioMuted(!panel.manual || !nested.isVisible());
        wc.on('will-prevent-unload', event => event.preventDefault());
        wc.on('did-start-navigation', event => {
          if (event.isMainFrame && win === nested) lastObservationId = undefined;
        });
        void browser.configureWindow(nested, url, canBrowse, panel.manual, openPopup, true)
          .then(blocks => { if (win === nested) navigationBlocks = blocks; })
          .catch(() => nested.close());
        return wc;
      } : undefined;
      navigationBlocks = await browser.configureWindow(win, url, canBrowse, panel?.manual, openPopup);
      if (redirects) win.webContents.on('dom-ready', redirects.reset);
      win.webContents.on('did-start-navigation', (event) => {
        if (event.isMainFrame) lastObservationId = undefined;
      });
    }
    // A closed owned renderer cannot confirm an in-flight input. Exit the worker so the
    // fixed RPC rejects immediately instead of waiting for its generic request timeout.
    if (!panel) win.on('closed', () => app.quit());
    if (!builtIn) win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.setAudioMuted(!panel?.manual || !win.isVisible());
    win.webContents.on('will-prevent-unload', (event) => event.preventDefault());
    if (!builtIn) win.webContents.on('will-navigate', (e, target) => {
      if (!target.startsWith(prefix)) e.preventDefault();
    });
    if (!builtIn) win.webContents.on('console-message', (_e, details, ...old) => {
      const entry =
        typeof details === 'object'
          ? details
          : { level: details, message: old[0], lineNumber: old[1], sourceId: old[2] };
      if (errors.length < 100 && (entry.level === 'error' || entry.level === 3))
        errors.push(
          (
            String(entry.message) +
            (entry.sourceId
              ? ' at ' +
                String(entry.sourceId).replace(prefix, '').slice(0, 300) +
                ':' +
                (entry.lineNumber || 0)
              : '')
          ).slice(0, 1000),
        );
    });
    atStage('preview-load');
    const started = process.hrtime.bigint();
    try {
      const options = { extraHeaders: 'Cache-Control: no-cache, no-store\nPragma: no-cache' };
      if (publicSite)
        await browser.loadPublicPage(win.webContents, input.url, options, allowedPage);
      else await win.loadURL(input.url, options);
      if (builtIn) win.webContents.navigationHistory.clear();
    } catch (error) {
      if (builtIn && !redirectFailure && /^ERR_[A-Z0-9_]{1,60}$/.test(error?.code))
        throw new browser.BrowserError('页面加载失败（' + error.code + '）。请核对网址、网络或代理配置。');
      throw redirectFailure ?? rpcFailure('preview-load-failed');
    }
    const loadMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    if (motionArgument) motionDocumentId = (await readMotionSample())?.documentId;
    if (monitor) await new Promise((done) => setTimeout(done, 150));
    ready = true;
    if (panel?.manual) return;
    if (publicSite) {
      // loadURL may finish before an SPA populates its application root.
      await evaluate(`new Promise(resolve => {
        const deadline = Date.now() + 1500;
        function check() {
          if (document.body?.innerText.trim() || document.querySelector('input,button,canvas,video') ||
              Date.now() >= deadline) resolve(true);
          else setTimeout(check, 75);
        }
        check();
      })`, 'observer-install');
    }
    if (builtIn) return browserView();
    return {
      pid: process.pid,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      ...(input.visualAssets === true ? { loadMs } : {}),
      observation: await observe(),
    };
  }
  if (!ready) throw Error('Playtest not initialized');
  if (builtIn) {
    if (input.op === 'browser_observe')
      return input.visibilityOnly === true ? browserReady() : browserView();
    if (input.op === 'browser_input') return browserInput(input);
    if (input.op === 'browser_dependencies' && directNetwork) return setDependencies(input.origins);
    if (input.op !== 'screenshot' && input.op !== 'close') throw rpcFailure('unsupported-command');
  }
  if (input.op === 'audio_start') {
    atStage('audio-capture');
    if (monitor) return { status: 'unavailable', reason: 'AUDIO_SOURCE_UNAVAILABLE' };
    audioRecorder ||= new PlaytestAudioRecorder(win, prefix);
    return audioRecorder.start({ maxSeconds: input.maxSeconds, maxBytes: input.maxBytes });
  }
  if (input.op === 'audio_finish') {
    atStage('audio-capture');
    return audioRecorder?.finish() || { status: 'unavailable', reason: 'AUDIO_NOT_STARTED' };
  }
  if (input.op === 'video_start') {
    atStage('video-capture');
    if (monitor) return { status: 'unavailable', reason: 'VIDEO_SOURCE_UNAVAILABLE' };
    videoRecorder ||= new PlaytestVideoRecorder(win, prefix);
    return videoRecorder.start({ maxSeconds: input.maxSeconds, maxBytes: input.maxBytes, fps: input.fps,
      includeAudio: input.includeAudio });
  }
  if (input.op === 'video_finish') {
    atStage('video-capture');
    return videoRecorder?.finish() || { status: 'unavailable', reason: 'VIDEO_NOT_STARTED' };
  }
  if (input.op === 'observe') return observe();
  if (input.op === 'motion_sample') {
    atStage('motion-sample');
    const sample = await readMotionSample();
    return motionDocumentId && sample?.documentId === motionDocumentId ? sample : null;
  }
  if (input.op === 'diagnostics') {
    atStage('diagnostics');
    return { errors: errors.slice() };
  }
  if (input.op === 'act') {
    if (monitor) throw Error('Monitor is read-only');
    const action = await evaluate(
      'globalThis.__lightmaoObserved.prepare(' +
        JSON.stringify(input.observationId) +
        ',' +
        JSON.stringify(input.actionId) +
        ')',
      'action-prepare',
    );
    const beforeGameState = await evaluate('globalThis.__lightmaoObserved.readGameState()', 'action-state'),
      command = browserInputCommand(action, input.text);
    if (input.expectedCommand !== undefined && !isDeepStrictEqual(command, input.expectedCommand))
      throw rpcFailure('browser-replay-command-mismatch');
    const startedAt = Date.now(), startedMonotonicNs = process.hrtime.bigint().toString();
    input._acted = true;
    atStage('action-dispatch');
    await dispatch(action, command);
    await evaluate(
      'new Promise(resolve=>{let n=0;const end=()=>{if(++n>=2)resolve();else requestAnimationFrame(end)};requestAnimationFrame(end);setTimeout(resolve,80)})',
      'action-settle',
    );
    const observation = await observe(),
      afterGameState = observation.gameState,
      changedKeys =
        beforeGameState && afterGameState
          ? [...new Set([...Object.keys(beforeGameState), ...Object.keys(afterGameState)])]
              .filter(
                (key) =>
                  key.length <= 160 &&
                  JSON.stringify(beforeGameState[key]) !== JSON.stringify(afterGameState[key]),
              )
              .slice(0, 80)
          : [];
    actionHistory.push({
      actionId: action.id,
      operation: action.operation,
      label: action.label,
      observationId: input.observationId,
      afterObservationId: observation.id,
      at: new Date(startedAt).toISOString(),
      elapsedMs: Date.now() - startedAt,
      ...(beforeGameState ? { beforeGameState } : {}),
      ...(afterGameState ? { afterGameState } : {}),
      changedKeys,
    });
    if (actionHistory.length > 10) actionHistory.shift();
    return {
      observation: { ...observation, recentActions: actionHistory.slice() },
      executed: action.operation,
      receipt: {
        protocol: 'browser-input-receipt-v1', provenance: 'host-browser-rpc',
        commandIndex: ++commandIndex, rpcCommandId: input.id, sourceWebContentsId: win.webContents.id,
        observationId: input.observationId, afterObservationId: observation.id, command,
        startedAt: new Date(startedAt).toISOString(), endedAt: new Date().toISOString(),
        startedMonotonicNs, endedMonotonicNs: process.hrtime.bigint().toString(),
      },
    };
  }
  // Internal, disposable regression preview. Never accepts a key, duration or script
  // from the game or the caller. Formal playtests use the audited action path.
  if (input.op === 'probe_frame' && !monitor) {
    const capture = await capturePage();
    const small = capture.resize({ width: 96, height: 54, quality: 'good' });
    return { pixels: small.toBitmap().toString('base64'), errors: errors.slice(0, 3) };
  }
  if (input.op === 'probe_forward' && !monitor) {
    const frames = [];
    win.webContents.focus();
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'W' });
    try {
      for (const ms of [900, 900, 900]) {
        await new Promise((done) => setTimeout(done, ms));
        const observation = await observe();
        const capture = await capturePage();
        frames.push({
          state: observation.gameState,
          pixels: capture.resize({ width: 96, height: 54, quality: 'good' }).toBitmap().toString('base64'),
          errors: errors.slice(0, 3),
        });
      }
    } finally {
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'W' });
    }
    return frames;
  }
  // Visual reviews use the measured browser viewport but need a bounded
  // transport image even on a HiDPI display. Only send genuine captured pixels.
  if (input.op === 'visual_capture' && !monitor) {
    if (input.observationId !== lastObservationId) throw rpcFailure('stale-observation');
    const before = await viewportReceipt();
    requireGameViewport(before);
    const inspect = () => evaluate(
      'globalThis.__lightmaoObserved.inspectControls(' + JSON.stringify(lastObservationId) +
      ',(' + controlTextIssue.toString() + '))', 'observer-observe',
    );
    const issues = input.inspectControls === true ? await inspect() : [];
    const capture = await capturePage();
    const viewport = await viewportReceipt(capture.toPNG(), before);
    requireGameViewport(viewport);
    // Transient label changes while capturing cannot establish a stable defect.
    const confirmed = issues.length ? await inspect() : [];
    const { width, height } = viewport.capture;
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const image = capture.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'best',
    });
    if (input.digestOnly === true)
      return { sha256: createHash('sha256').update(image.toPNG()).digest('hex') };
    return {
      base64: image.toPNG().toString('base64'),
      controls: issues.filter((issue) => confirmed.some((other) => isDeepStrictEqual(issue, other))),
      errors: errors.slice(0, 4).map(error => error.slice(0, 400)),
      viewport,
    };
  }
  if (input.op === 'screenshot') {
    if ((builtIn && !input.observationId) ||
        (input.observationId !== undefined && input.observationId !== lastObservationId))
      throw rpcFailure('stale-observation');
    if (builtIn) {
      const { width, height } = win.getContentBounds();
      const size = Math.min(1, 1280 / Math.max(width, height));
      const shot = await capturePage();
      if (shot.isEmpty() || lastObservationId !== input.observationId)
        throw rpcFailure('capture-failed');
      return {
        base64: shot.resize({ width: Math.max(1, Math.round(width * size)),
          height: Math.max(1, Math.round(height * size)), quality: 'best' }).toPNG().toString('base64'),
        errors: [],
      };
    }
    const hostCaptureStartedAt = new Date().toISOString();
    const readRendering = async () => {
      if (monitor || !win.webContents.getURL().startsWith(prefix)) return;
      try {
        const sample = await win.webContents.executeJavaScript(
          'globalThis.__lightmaoRenderingSnapshot || null',
        );
        if (sample && Buffer.byteLength(JSON.stringify(sample)) <= 96 * 1024) return sample;
      } catch {}
    };
    const before = await viewportReceipt();
    requireGameViewport(before);
    const renderingBefore = await readRendering();
    const capture = await capturePage();
    const png = capture.toPNG(),
      viewport = await viewportReceipt(png, before);
    requireGameViewport(viewport);
    const thumbnail = capture.resize({ width: 480 }).toJPEG(75),
      renderingAfter = await readRendering(),
      hostCaptureEndedAt = new Date().toISOString();
    const rendering =
      renderingBefore && renderingAfter && renderingBefore.documentId === renderingAfter.documentId
        ? {
            status: 'available',
            // Busy games can overwrite the entire draw ring during capturePage.
            // Use the pre-capture sample, with the later read as a document check.
            sample: renderingBefore,
            hostCaptureStartedAt,
            hostCaptureEndedAt,
            pageTimeBeforeCapture: renderingBefore.pageTimeMs,
            callsBeforeCapture: renderingBefore.totalCalls,
            pngSha256: createHash('sha256').update(png).digest('hex'),
            thumbnailSha256: createHash('sha256').update(thumbnail).digest('hex'),
            observationId: lastObservationId,
            sourceWebContentsId: win.webContents.id,
          }
        : { status: 'unavailable', reason: 'RENDERING_OBSERVER_UNAVAILABLE' };
    return {
      base64: png.toString('base64'),
      thumbnail: thumbnail.toString('base64'),
      errors,
      viewportReceipt: viewport,
      rendering,
    };
  }
  if (input.op === 'monitor_screenshot') {
    if (!monitor) throw Error('Not a registered monitor capture');
    const before = await viewportReceipt();
    const captured = await capturePage();
    const png = captured.toPNG();
    return {
      base64: png.toString('base64'),
      thumbnail: captured.resize({ width: 1000 }).toJPEG(65).toString('base64'),
      errors,
      url: win.webContents.getURL(),
      viewportReceipt: await viewportReceipt(png, before),
    };
  }
  if (input.op === 'close') {
    atStage('close');
    audioRecorder?.dispose('AUDIO_PLAYTEST_CLOSED');
    videoRecorder?.dispose('VIDEO_PLAYTEST_CLOSED');
    win.destroy();
    if (!panel) app.quit();
    return { closed: true };
  }
  throw rpcFailure('unsupported-command');
}
if (panel) return {
  invalidate() { lastObservationId = undefined; },
  request(input) {
    const run = async () => {
      atStage('command-validation');
      if (input.op !== 'init' && !input.visibilityOnly && !browserReady())
        throw rpcFailure('window-closed');
      return handle(input);
    };
    const response = queue.then(run).catch(error => {
      if (error instanceof Error) error.browserStage = requestStage;
      throw error;
    });
    queue = response.catch(() => {});
    return response;
  },
};
const ipc = process.platform === 'win32' && typeof process.send === 'function';
const reply = line => {
  if (!ipc) process.stdout.write(line);
  else if (process.connected) process.send(line);
};
const receive = (line) => {
  if (typeof line !== 'string' || line.length > 100000) return;
  let input;
  try {
    input = JSON.parse(line);
  } catch {
    return;
  }
  queue = queue.then(async () => {
    // RPC arguments cannot declare that an input was dispatched.
    delete input._acted;
    delete input._filesDispatched;
    atStage('command-validation');
    try {
      const result = await handle(input);
      reply(JSON.stringify({ id: input.id, ok: true, result }) + '\n');
    } catch (error) {
      const viewportFailure = /^(VIEWPORT_|CAPTURE_DIMENSIONS_UNAVAILABLE)/.test(
        error?.message || '',
      );
      const operation = builtIn && input.op === 'browser_input' ? 'act' :
        builtIn && input.op === 'browser_observe' ? 'observe' :
        ['init', 'observe', 'act', 'screenshot', 'diagnostics', 'motion_sample',
        'audio_start', 'audio_finish', 'video_start', 'video_finish', 'monitor_screenshot', 'close']
        .includes(input.op) ? input.op : 'unsupported';
      const reason = error.browserReason ||
        (error.message === 'VIEWPORT_MEASUREMENT_UNAVAILABLE' ? 'viewport-measurement-unavailable' :
          error.message === 'CAPTURE_DIMENSIONS_UNAVAILABLE' ? 'capture-dimensions-unavailable' :
            error.message?.startsWith('VIEWPORT_SIZE_MISMATCH') ? 'viewport-size-mismatch' :
              'host-operation-failed');
      const outcome = input._acted ? 'unknown' : 'not_executed';
      reply(
        JSON.stringify({
          id: input.id,
          ok: false,
          outcome,
          filesDispatched: input._filesDispatched,
          browserFailure: {
            protocol: 'browser-rpc-failure-v1', provenance: 'host-browser-rpc',
            boundary: 'worker', commandId: input.id, operation, stage: requestStage,
            reason, outcome, observedAt: new Date().toISOString(), acceptance: false,
            ...(win && !win.isDestroyed() ? { sourceWebContentsId: win.webContents.id } : {}),
            ...(lastObservationId ? { lastObservationId } : {}),
          },
          error: builtIn ? browser.browserMessage(error, input._acted) : viewportFailure
            ? error.message
            : '观察已过期、目标被遮挡或动作未获支持；未绕过执行校验。',
          ...(viewportFailure && error.viewportReceipt
            ? { viewportReceipt: error.viewportReceipt }
            : {}),
        }) + '\n',
      );
    }
  });
};
const shutdown = () => {
  void queue.finally(() => {
    audioRecorder?.dispose('AUDIO_PLAYTEST_CLOSED');
    videoRecorder?.dispose('VIDEO_PLAYTEST_CLOSED');
    app.quit();
  });
};
if (ipc) {
  process.on('message', receive);
  process.on('disconnect', shutdown);
} else {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', receive);
  lines.on('close', shutdown);
}
app.on('before-quit', () => {
  audioRecorder?.dispose('AUDIO_PLAYTEST_CLOSED');
  videoRecorder?.dispose('VIDEO_PLAYTEST_CLOSED');
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.quit());

}
module.exports = { createRuntime };
if (!app.isReady() && process.argv.some(arg => arg.startsWith('--lightmao-playtest-profile=')))
  createRuntime();
