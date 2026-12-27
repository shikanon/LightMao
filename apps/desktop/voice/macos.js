// JavaScript for Automation, executed by /usr/bin/osascript with no dynamic code.
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
// AX attributes can be CF arrays, strings, numbers or AXUIElementRefs.
// Use the toll-free Objective-C object representation for these values.
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
ObjC.bindFunction('AXUIElementSetMessagingTimeout', ['int', ['id', 'float']]);
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id *']]);
ObjC.bindFunction('AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]);
ObjC.bindFunction('AXUIElementIsAttributeSettable', ['int', ['id', 'id', 'bool *']]);
ObjC.bindFunction('AXUIElementCopyActionNames', ['int', ['id', 'id *']]);
ObjC.bindFunction('AXUIElementPerformAction', ['int', ['id', 'id']]);

function attribute(element, name) {
  const out = Ref();
  if (element && $.AXUIElementCopyAttributeValue(element, $(name), out) === 0) return out[0];
  return null;
}

function read(element, name) {
  const value = attribute(element, name);
  return value ? ObjC.unwrap(value) : undefined;
}

function launch(workspace, name) {
  const bundles = {
    calculator: 'com.apple.calculator',
    editor: 'com.apple.TextEdit',
    files: 'com.apple.finder',
    settings: 'com.apple.systempreferences',
    chrome: 'com.google.Chrome',
    edge: 'com.microsoft.edgemac',
    firefox: 'org.mozilla.firefox',
  };
  // Resolve the default handler without navigating to an external site.
  const url =
    name === 'browser'
      ? workspace.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.invalid/'))
      : workspace.URLForApplicationWithBundleIdentifier(bundles[name]);
  if (!url || url.isNil()) return { error: 'missing' };
  const id = ObjC.unwrap($.NSBundle.bundleWithURL(url).bundleIdentifier);
  const target = name === 'files' ? $.NSURL.fileURLWithPath($.NSHomeDirectory()) : url;
  if (!id || !workspace.openURL(target)) return { error: 'launch' };
  // NSWorkspace caches the active application until its run loop processes
  // activation notifications. Pump the loop while waiting for a cold launch.
  const deadline = Date.now() + 6000;
  do {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.08));
    const app = workspace.frontmostApplication;
    if (ObjC.unwrap(app.bundleIdentifier) === id)
      return { ok: true, app: ObjC.unwrap(app.localizedName) };
    const candidates = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(id);
    for (let i = 0; i < candidates.count; i++) {
      const candidate = candidates.objectAtIndex(i);
      if (candidate.active) return { ok: true, app: ObjC.unwrap(candidate.localizedName) };
    }
  } while (Date.now() < deadline);
  return { error: 'launch' };
}

function sendKey(pid, key, command) {
  const down = $.CGEventCreateKeyboardEvent(null, key, true);
  const up = $.CGEventCreateKeyboardEvent(null, key, false);
  $.CGEventSetFlags(down, command ? $.kCGEventFlagMaskCommand : 0);
  $.CGEventSetFlags(up, command ? $.kCGEventFlagMaskCommand : 0);
  $.CGEventPostToPid(pid, down);
  $.CGEventPostToPid(pid, up);
}

function main(q) {
  const workspace = $.NSWorkspace.sharedWorkspace;
  if (q.action === 'open') return launch(workspace, q.name);
  const app = workspace.frontmostApplication;
  const pid = app.processIdentifier;
  if (!pid || pid === q.excludePid || (q.expectedPid && q.expectedPid !== pid))
    return { error: 'target' };
  const ok = { ok: true, app: ObjC.unwrap(app.localizedName) };
  if (q.action === 'current') return ok;
  if (!$.AXIsProcessTrusted()) return { error: 'access' };

  const target = $.AXUIElementCreateApplication(pid);
  $.AXUIElementSetMessagingTimeout(target, 0.4);
  const win = attribute(target, 'AXFocusedWindow');
  if (!win) return { error: 'target' };
  function sameWindow() {
    const now = attribute(target, 'AXFocusedWindow');
    return workspace.frontmostApplication.processIdentifier === pid && now && win.isEqual(now);
  }
  if (q.action === 'key') {
    const keys = {
      selectAll: [0, true],
      copy: [8, true],
      paste: [9, true],
      save: [1, true],
      undo: [6, true],
      newTab: [17, true],
      reload: [15, true],
      address: [37, true],
      find: [3, true],
      return: [36],
      space: [49],
      tab: [48],
      escape: [53],
      backspace: [51],
      pageUp: [116],
      pageDown: [121],
      up: [126],
      down: [125],
      left: [123],
      right: [124],
    };
    const key = keys[q.key];
    if (!key) return { error: 'unsupported' };
    if (!sameWindow()) return { error: 'moved' };
    sendKey(pid, key[0], key[1]);
    return ok;
  }
  if (q.action === 'type') {
    const field = attribute(target, 'AXFocusedUIElement');
    if (
      !field ||
      read(field, 'AXSubrole') === 'AXSecureTextField' ||
      !['AXTextArea', 'AXTextField', 'AXComboBox'].includes(read(field, 'AXRole'))
    )
      return { error: 'field' };
    const editable = Ref();
    if ($.AXUIElementIsAttributeSettable(field, 'AXValue', editable) !== 0 || !editable[0])
      return { error: 'field' };
    function sameField() {
      const current = attribute(target, 'AXFocusedUIElement');
      return sameWindow() && current && current.isEqual(field);
    }
    if (!sameField()) return { error: 'moved' };
    // AppKit and Chromium expose selection offsets as a UTF-16 CFRange.
    // Never replace a whole document when inserting text into a rich editor.
    const previous = read(field, 'AXValue');
    const range = attribute(field, 'AXSelectedTextRange');
    if (!range || typeof previous !== 'string') return { error: 'field' };
    ObjC.bindFunction('AXValueGetValue', ['bool', ['id', 'int', 'void *']]);
    ObjC.bindFunction('AXValueCreate', ['id', ['int', 'void *']]);
    const buffer = $.NSMutableData.dataWithLength(16);
    if (!$.AXValueGetValue(range, 4, buffer.mutableBytes)) return { error: 'field' };
    const selection = $.NSValue.valueWithBytesObjCType(buffer.bytes, '{_NSRange=QQ}').rangeValue;
    const start = Number(selection.location),
      end = start + Number(selection.length);
    if (start < 0 || end > previous.length) return { error: 'field' };
    const after = previous.slice(0, start) + q.text + previous.slice(end);
    if (!sameField() || previous !== read(field, 'AXValue')) return { error: 'moved' };
    if (read(field, 'AXRole') === 'AXTextField' || !previous) {
      if ($.AXUIElementSetAttributeValue(field, 'AXValue', $(after)) !== 0)
        return { error: 'denied' };
      $.NSValue.valueWithRange($.NSMakeRange(start + q.text.length, 0)).getValue(
        buffer.mutableBytes,
      );
      $.AXUIElementSetAttributeValue(
        field,
        'AXSelectedTextRange',
        $.AXValueCreate(4, buffer.bytes),
      );
    } else if ($.AXUIElementSetAttributeValue(field, 'AXSelectedText', $(q.text)) !== 0) {
      return { error: 'denied' };
    }
    for (let i = 0; i < 8; i++) {
      if (read(field, 'AXValue') === after) return ok;
      delay(0.04);
    }
    return { error: 'denied' };
  }

  // Never walk other windows or return field values. Voice clicks must resolve
  // to one enabled, visible control that implements the accessibility action.
  const queue = [win],
    labels = [],
    matches = [];
  let visited = 0;
  while (queue.length && visited++ < 500) {
    const element = queue.shift();
    if (read(element, 'AXHidden') || read(element, 'AXSubrole') === 'AXSecureTextField') continue;
    const role = read(element, 'AXRole');
    const label =
      read(element, 'AXTitle') ||
      read(element, 'AXDescription') ||
      (role === 'AXStaticText' && read(element, 'AXValue'));
    if (typeof label === 'string' && label.trim()) {
      const name = label.trim();
      if (q.action === 'read' && !labels.includes(name)) {
        labels.push(name.slice(0, 48));
        if (labels.length >= 12) break;
      }
      if (
        q.action === 'click' &&
        name.toLowerCase() === q.name.toLowerCase() &&
        read(element, 'AXEnabled') !== false
      ) {
        const actions = Ref();
        if (
          $.AXUIElementCopyActionNames(element, actions) === 0 &&
          ObjC.deepUnwrap(actions[0]).includes('AXPress')
        )
          matches.push(element);
      }
    }
    const children = attribute(element, 'AXVisibleChildren') || attribute(element, 'AXChildren');
    if (children) {
      const count = Math.min(children.count, 501 - queue.length);
      for (let i = 0; i < count; i++) queue.push(children.objectAtIndex(i));
    }
  }
  if (!sameWindow()) return { error: 'moved' };
  if (q.action === 'read') return { ok: true, app: ok.app, labels };
  if (matches.length > 1) return { error: 'ambiguous' };
  if (queue.length) return { error: 'partial' };
  if (!matches.length) return { error: 'absent' };
  if ($.AXUIElementPerformAction(matches[0], 'AXPress') !== 0) return { error: 'denied' };
  return ok;
}

const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const input = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding));
JSON.stringify(main(JSON.parse(input)));
