// Only complete, unambiguous utterances take the fast path. Anything that
// needs interpretation or several steps goes to the normal LightMao agent.
const { execFile } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, win32 } = require('node:path');

const applications = [
  ['calculator', /^(计算器|计算机应用|calculator)$/i],
  ['editor', /^(记事本|文本编辑器?|notepad|textedit)$/i],
  ['files', /^(访达|文件管理器|文件资源管理器|资源管理器|finder|explorer)$/i],
  ['browser', /^(默认浏览器|系统浏览器|浏览器)$/],
  ['settings', /^(系统设置|系统偏好设置|设置)$/],
  ['chrome', /^(谷歌浏览器|google\s*chrome|chrome)$/i],
  ['edge', /^(微软浏览器|微软\s*edge|edge)(浏览器)?$/i],
  ['firefox', /^(火狐浏览器|火狐|firefox)$/i],
];
const shortcuts = new Map([
  ['全选', 'selectAll'],
  ['选中全部', 'selectAll'],
  ['复制', 'copy'],
  ['粘贴', 'paste'],
  ['撤销', 'undo'],
  ['撤回上一步', 'undo'],
  ['保存', 'save'],
  ['查找', 'find'],
  ['向下翻页', 'pageDown'],
  ['下翻一页', 'pageDown'],
  ['下一页', 'pageDown'],
  ['向上翻页', 'pageUp'],
  ['上翻一页', 'pageUp'],
  ['上一页', 'pageUp'],
  ['向下滚动', 'pageDown'],
  ['向上滚动', 'pageUp'],
  ['新建标签页', 'newTab'],
  ['切换到地址栏', 'address'],
  ['选中地址栏', 'address'],
  ['刷新页面', 'reload'],
  ['回车', 'return'],
  ['换行', 'return'],
  ['enter', 'return'],
  ['tab', 'tab'],
  ['esc', 'escape'],
  ['escape', 'escape'],
  ['空格', 'space'],
  ['退格', 'backspace'],
  ['方向上', 'up'],
  ['方向下', 'down'],
  ['方向左', 'left'],
  ['方向右', 'right'],
]);

function parseCommand(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const value = text
    .trim()
    .replace(/^(?:[轻清青]喵[，,\s]*)?(?:请你?|麻烦你?)?(?:帮我|给我|替我)?\s*/, '');
  const clean = value.replace(/[。！？!?.，,\s]+$/, '');
  const app = clean.match(/^(?:请)?(?:打开|启动|切换到|切到)\s*(?:一下)?\s*(.+)$/)?.[1];
  if (app) {
    for (const [name, pattern] of applications)
      if (pattern.test(app)) return { action: 'open', name };
  }
  if (
    /^(?:(?:现在|当前|前台)(?:打开的|的)?是(?:什么|哪个)(?:应用|程序|窗口)|当前窗口|前台应用)$/.test(
      clean,
    )
  )
    return { action: 'current' };
  if (
    clean === '读屏' ||
    /^(?:读一下|读出|读取|读|描述|看一下|看看)(?:当前|前台|这个)?(?:窗口|屏幕|页面)(?:的)?(?:内容|上有什么|有哪些按钮)?$/.test(
      clean,
    )
  )
    return { action: 'read' };
  const spokenKey = clean
    .replace(/^(?:按下?|敲)(?:一下)?\s*/, '')
    .replace(/键$/, '')
    .toLowerCase();
  const chord = spokenKey.match(/^(?:command|cmd|control|ctrl)\s*(?:加|\+)\s*([acvzsflrt])$/);
  const key = chord
    ? {
        a: 'selectAll',
        c: 'copy',
        v: 'paste',
        z: 'undo',
        s: 'save',
        f: 'find',
        l: 'address',
        r: 'reload',
        t: 'newTab',
      }[chord[1]]
    : shortcuts.get(spokenKey);
  if (key) return { action: 'key', key };

  // Keep punctuation and whitespace inside dictated quotes. Do not add a
  // newline, submit the form or interpret any embedded keyboard syntax.
  if (/^(输入|键入|打出)/.test(value) && /[\r\n]/.test(value)) throw Error('请一次口述一行。');
  const dictated = value.match(/^(?:输入|键入|打出)(?:文字|文本)?[：:\s]*(.+)$/u)?.[1];
  if (dictated) {
    const content = dictated.match(/^(?:“(.+)”|「(.+)」|"(.+)")[。.!！]?$/u);
    const literal = content ? content.slice(1).find(Boolean) : dictated.replace(/。$/, '');
    if (!literal || !literal.trim() || literal.length > 500 || /[\x00-\x1F\x7F]/u.test(literal))
      throw Error('请一次口述一行，最多 500 个字符。');
    if (!content && /然后|接着|再(?:按|点|把|输入)|并(?:且|按|点|打开|发送|保存)/.test(literal))
      return null;
    return { action: 'type', text: literal };
  }
  const click = clean.match(/^(?:点击|点一下|按一下|点开|点)\s*(.+?)\s*(?:按钮)?$/)?.[1];
  if (
    click &&
    click.length <= 64 &&
    !/然后|接着|[，,。]|(?:并|再)(?:按|点|打开|输入|发送)/.test(click)
  ) {
    const name = click.replace(/^[“「"](.+)[”」"]$/, '$1').trim();
    if (name) return { action: 'click', name };
  }
  return null;
}

const errors = {
  missing: '没有找到这个应用，请检查是否已安装。',
  launch: '没有确认应用已切到前台，请检查窗口。',
  access: '请在系统设置的「隐私与安全性 → 辅助功能」里允许 LightMao，再试一次。',
  target: '请先切换到要操作的应用。',
  moved: '前台窗口已变化，请重新发出指令。',
  field: '请先把光标放在可编辑的非密码输入框里。',
  denied: '系统未允许本次操作，请检查目标窗口和应用权限。',
  unsupported: '这个窗口未提供可用的辅助功能控件。',
  absent: '当前窗口中没有找到这个可操作的控件。',
  ambiguous: '有多个同名控件，请指定更具体的位置。',
  partial: '窗口控件太多，无法唯一确定目标。请先缩小范围。',
  busy: '请松开键盘上的组合键后再试。',
};

// Neither speech nor a model response is executable source. The two programs
// are bundled with the app, and the bounded request is JSON over a private pipe.
function runDriver(platform, request, signal) {
  const mac = platform === 'darwin';
  const source = readFileSync(join(__dirname, 'voice', mac ? 'macos.js' : 'windows.ps1'), 'utf8');
  const env = process.env;
  const root = env.SystemRoot || 'C:\\Windows';
  const file = mac
    ? '/usr/bin/osascript'
    : win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = mac
    ? ['-l', 'JavaScript', '-e', source]
    : [
        '-NoLogo',
        '-NonInteractive',
        '-NoProfile',
        '-EncodedCommand',
        Buffer.from(source, 'utf16le').toString('base64'),
      ];
  const allowed = mac
    ? { HOME: env.HOME, TMPDIR: env.TMPDIR, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
    : {
        SystemRoot: root,
        WINDIR: root,
        TEMP: env.TEMP,
        TMP: env.TMP,
        USERPROFILE: env.USERPROFILE,
        APPDATA: env.APPDATA,
        LOCALAPPDATA: env.LOCALAPPDATA,
        ProgramFiles: env.ProgramFiles,
        'ProgramFiles(x86)': env['ProgramFiles(x86)'],
        PATH: root + '\\System32;' + root,
      };
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        windowsHide: true,
        shell: false,
        env: allowed,
        timeout: 8500,
        signal,
        maxBuffer: 16384,
      },
      (error, stdout) => {
        if (signal?.aborted) return reject(signal.reason);
        if (!error) {
          try {
            return resolve(JSON.parse(stdout.trim()));
          } catch {}
        }
        reject(
          Error(
            error?.killed
              ? '本机响应超时，请先核对操作结果。'
              : '无法连接系统辅助功能，请检查系统权限。',
          ),
        );
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(request));
  });
}

function createVoiceControl({ platform = process.platform, run = runDriver } = {}) {
  return {
    async execute(text, signal) {
      signal?.throwIfAborted();
      const command = parseCommand(text);
      if (!command || !['darwin', 'win32'].includes(platform)) return null;
      const result = await run(platform, { ...command, excludePid: process.pid }, signal);
      signal?.throwIfAborted();
      if (result?.error && Object.hasOwn(errors, result.error)) throw Error(errors[result.error]);
      if (result?.ok !== true || typeof result.app !== 'string' || !result.app.trim())
        throw Error('未能确认本机操作结果。');
      const app = result.app.slice(0, 60);
      switch (command.action) {
        case 'open':
          return '已打开' + app;
        case 'current':
          return '当前应用是' + app;
        case 'type':
          return '已向' + app + '发送文字';
        case 'key':
          return '已向' + app + '发送按键';
        case 'click':
          return '已点击「' + command.name + '」';
        case 'read': {
          const labels = Array.isArray(result.labels)
            ? result.labels
                .filter((label) => typeof label === 'string' && label.trim())
                .slice(0, 12)
            : [];
          if (!labels.length) throw Error(errors.unsupported);
          return app + ' · ' + labels.map((label) => label.slice(0, 48)).join('、');
        }
      }
    },
  };
}

module.exports = { createVoiceControl, parseCommand, runDriver };
