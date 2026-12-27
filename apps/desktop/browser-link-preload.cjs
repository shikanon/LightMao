// Isolated world. Never expose the app bridge to a page. The host enables
// new-tab routing for human browsing only, never during Agent input.
const { ipcRenderer } = require('electron');
let routing = false;
ipcRenderer.on('lightmao:route-links', (_, enabled) => {
  routing = enabled;
});
window.addEventListener('click', (event) => {
  if (!routing || !event.isTrusted || event.defaultPrevented || event.button !== 0) return;
  const anchor = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  if (!anchor?.href || anchor.hasAttribute('download')) return;
  const target = new URL(anchor.href);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return;
  if (
    target.origin === location.origin &&
    target.pathname === location.pathname &&
    target.search === location.search
  )
    return;
  // During a demonstration, stay in the same WebContentsView so an ordinary
  // page transition doesn't silently move the user to an unrecorded tab.
  if (recording) {
    if (anchor.target.toLowerCase() === '_blank') {
      event.preventDefault();
      location.assign(target.href);
    }
    return;
  }
  event.preventDefault();
  ipcRenderer.send('lightmao:follow-link', target.href);
});

// Only the main process can arm this isolated world. Never observe keys, input
// values, URLs, coordinates, form data, document titles or editable content.
let recording;
const sensitive =
  /密码|口令|密钥|凭据|令牌|验证码|支付|银行卡|卡号|身份证|手机号|登录|邮箱|账号|帐号|pass(?:word|wd|code|key)|pwd|secret|token|cookie|auth|one.time|otp|verification|captcha|cc-|card|cvv|pin\b|security.code|api.key|credential|login|user.?name|e.?mail|phone|address|billing/i;
const credential =
  'input[type=password],input[autocomplete*="one-time-code" i],input[autocomplete*="cc-" i]';
const actionable =
  'a[href],button,select,textarea,input,[role=button],[role=link],[role=tab],[role=menuitem],[role=switch],[role=radio],[role=checkbox]';

function mayReadLabel(node) {
  return (
    node instanceof HTMLElement &&
    !node.isContentEditable &&
    !node.closest('[hidden],[aria-hidden="true" i],[inert],[data-sensitive],[data-private]') &&
    node.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
      contentVisibilityAuto: true,
    })
  );
}
function shortLabel(node) {
  if (!mayReadLabel(node) || node.childNodes.length > 8) return '';
  // Text directly on a control or in one simple formatting wrapper only.
  // In particular, do not copy nested input, select, output or textarea text.
  let name = '';
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) name += child.data.slice(0, 64);
    else if (
      child instanceof HTMLElement &&
      child.matches('span,strong,b,em') &&
      mayReadLabel(child) &&
      child.childNodes.length === 1 &&
      child.firstChild.nodeType === Node.TEXT_NODE
    )
      name += child.firstChild.data.slice(0, 64);
  }
  return name;
}
function descriptor(control, role, action, originalName) {
  if (!mayReadLabel(control) || originalName === null) return;
  const form = role === 'form' ? control : control.form || control.closest('form');
  if (form?.querySelector(credential)) return;
  let label =
    originalName ?? (control.getAttribute('aria-label') || shortLabel(control.labels?.[0]));
  if (!label && control.matches('button,a,[role]') && !control.matches('input,select,textarea'))
    label = shortLabel(control);
  label = label.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (
    [
      label,
      ...['name', 'id', 'autocomplete', 'placeholder'].map((k) => control.getAttribute(k)),
    ].some((value) => value && sensitive.test(value))
  )
    return;
  // No URL punctuation, digits, identifiers, high-entropy fragments or long prose.
  const name =
    label.length <= 32 && /^[\p{L} ·-]+$/u.test(label) && !/[a-z]{17}/i.test(label) ? label : '';
  return { role, name, action };
}

const textControl = (node) =>
  node instanceof HTMLTextAreaElement ||
  (node instanceof HTMLInputElement &&
    ['text', 'search', 'number', 'date', 'time'].includes(node.type));
let toggles, submitter, textNames;
function recordEvent(event) {
  if (!recording || recording.paused || !event.isTrusted || event.defaultPrevented) return;
  const node = event
    .composedPath()
    .find(
      (n) => n instanceof HTMLElement && n.matches(event.type === 'submit' ? 'form' : actionable),
    );
  if (!node) return;
  let step;
  if (event.type === 'focus') {
    // A page can mirror typed text into aria-label or its associated label. Cache
    // only the safe name at first focus, before editing, even across re-focus.
    if (textControl(node) && !textNames.has(node)) {
      const initial = descriptor(node, 'textbox', 'change');
      textNames.set(
        node,
        !initial ? null : node.matches(':user-valid,:user-invalid') ? '' : initial.name,
      );
    }
    return;
  }
  if (event.type === 'click') {
    if (event.button !== 0) return;
    if (node instanceof HTMLInputElement && ['checkbox', 'radio'].includes(node.type)) {
      toggles.add(node);
      return;
    }
    if (
      node.matches('select,textarea') ||
      (node instanceof HTMLInputElement && !['button', 'submit', 'reset'].includes(node.type))
    )
      return;
    submitter = node.type === 'submit' ? node : null;
    const semantic = node.getAttribute('role');
    const role = node.matches('a')
      ? 'link'
      : ['link', 'tab', 'switch', 'radio', 'checkbox', 'menuitem'].includes(semantic)
        ? semantic
        : 'button';
    step = descriptor(node, role, 'click');
  } else if (event.type === 'change') {
    if (node instanceof HTMLInputElement && ['checkbox', 'radio'].includes(node.type)) {
      // A script's input.click() can generate a trusted change. Require a
      // preceding trusted click on the same control in this recording segment.
      if (!toggles.delete(node)) return;
      step = descriptor(node, node.type, 'change');
      if (step) step.checked = node.checked;
    } else if (node instanceof HTMLSelectElement) step = descriptor(node, 'combobox', 'change');
    else if (textControl(node)) {
      if (!textNames.has(node)) textNames.set(node, '');
      step = descriptor(node, 'textbox', 'change', textNames.get(node));
    }
  } else if (event.type === 'submit') {
    if (
      !navigator.userActivation.isActive ||
      (event.submitter ? event.submitter !== submitter : document.activeElement?.form !== node)
    )
      return;
    submitter = null;
    step = descriptor(node, 'form', 'submit');
  }
  if (step) ipcRenderer.send('lightmao:record-step', recording.revision, step);
}
function recordingMode(mode) {
  recording = mode;
  toggles = new WeakSet();
  submitter = null;
  if (!mode || !textNames) textNames = new WeakMap();
  if (
    mode &&
    !mode.paused &&
    textControl(document.activeElement) &&
    !textNames.has(document.activeElement)
  )
    textNames.set(document.activeElement, '');
  for (const event of ['focus', 'click', 'change', 'submit']) {
    window.removeEventListener(event, recordEvent, true);
    if (mode && !mode.paused) window.addEventListener(event, recordEvent, true);
  }
}
ipcRenderer.on('lightmao:record-mode', (_, mode) => recordingMode(mode));
window.addEventListener('pagehide', () => recordingMode(null));
window.addEventListener('pageshow', (event) => {
  if (event.isTrusted && event.persisted) ipcRenderer.send('lightmao:record-restored');
});
