const { ipcRenderer } = require('electron');
// No navigation, user-provided HTML, exported callbacks, or shared IPC channel.
const el = (id) => document.getElementById(id);
const send = (action, value) => ipcRenderer.send('computer:request', action, value);
const descriptions = {
  open: ['请求访问', '允许读取这个窗口吗？', '允许本次访问'],
  action: ['操作确认', '允许执行这一步吗？', '允许这一次'],
  screenshot: ['截图确认', '允许把截图发给当前模型吗？', '允许本次截图'],
  handoff: ['等待你操作', '需要你完成一步', '我已处理，继续'],
  download: ['浏览器下载', '允许下载这个文件吗？', '允许下载一次'],
  permissions: ['系统权限', '设置电脑操作权限', '完成'],
};
let selected;
let request;
function select(yes) {
  if (yes && el('allow').disabled) return;
  selected = yes;
  el('allow').setAttribute('aria-checked', String(yes === true));
  el('stop').setAttribute('aria-checked', String(yes === false));
  el('confirm').disabled = yes === undefined;
}
function refresh(status, failed) {
  const guide = request.kind === 'permissions';
  for (const key of ['accessibility', 'screen']) {
    const row = el(key);
    row.hidden = !guide && key !== request.permission;
    row.classList.toggle('ready', status[key]);
    row.querySelector('.status').textContent = status[key] ? '已开启' : '未开启';
    row.querySelector('.settings').hidden = !!status[key];
  }
  const blocked = !guide && !status[request.permission];
  if (blocked) el('permissions').hidden = false;
  el('help').hidden = !failed && !blocked && (!guide || (status.accessibility && status.screen));
  el('help').textContent =
    (failed ? '请打开“系统设置 → 隐私与安全”。' : '') +
    '为 LightMao 打开开关。若列表中没有它，点“+”添加当前应用。返回后重新检测，如系统提示重启，请重启后再试。';
  if (blocked && (!el('allow').disabled || selected === true)) {
    el('allow').disabled = true;
    select(undefined);
  } else if (!blocked && el('allow').disabled) {
    el('allow').disabled = false;
    if (selected === undefined) select(true);
  }
}
ipcRenderer.once('computer:show', (_, data) => {
  request = data;
  const { kind, detail, target, permission, permissions, native, resume } = data;
  const [label, title, yes] = descriptions[kind];
  const guide = kind === 'permissions';
  document.body.dataset.kind = kind;
  el('type').textContent = label;
  el('title').textContent = resume === 'panel' ? '请在右侧浏览器中操作'
    : kind === 'open' && !permission ? '允许打开独立网页吗？' : title;
  el('target').hidden = !target;
  el('target').textContent = target || '';
  const next = {
    interactive: '请直接在下方原网页操作，核对账号后收起敏感信息，再点击继续。',
    panel: '请先收起敏感信息。点击继续后，LightMao 会接回当前标签页，核对结果并继续任务。',
    window: '请先收起敏感信息。点击继续后，LightMao 会接回原窗口，核对结果并继续任务。',
    unbound: '继续后会按当前权限连接目标窗口，请先收起敏感信息。',
    browser: '后台网页已关闭。请在自己的浏览器打开目标页，继续后会重新连接窗口。',
  };
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    next.browser = '独立网页已关闭，继续后只能重新打开公开网页，无法接管你的登录窗口。';
    next.unbound = '继续后仅支持独立网页，无法接管已有窗口。';
  }
  el('detail').textContent = {
    open: permission
      ? '当前模型将看到窗口列表或目标窗口的控件文字。' +
        (data.fullAccess ? '开启系统权限后，按全部权限自动执行。' : '截图和操作会单独询问。')
      : detail,
    action: detail,
    screenshot: '仅截取目标窗口或网页可见区域。请先收起密码、验证码等敏感信息。',
    download:
      detail +
      '\n' +
      (native
        ? 'Chrome 将处理下载。完成后请选择刚下载的文件供核验。'
        : '由浏览器接收文件，再由你选择保存位置。不会覆盖已有文件。'),
    handoff: detail + '\n' + next[resume],
    permissions: '按需开启 macOS 权限。独立网页无需这两项权限。',
  }[kind];
  el('choices').hidden = guide;
  el('hint').textContent = guide
    ? '权限由 macOS 管理'
    : kind === 'handoff'
      ? '等待期间不会读取窗口或操作电脑'
      : '按 1 / 2 选择，Esc 取消';
  el('allow-text').textContent = yes;
  el('stop-text').textContent = kind === 'handoff' ? '停止任务' : '不允许，停止电脑操作';
  el('submit').textContent = guide ? '完成' : '提交';
  if (guide) el('dismiss').setAttribute('aria-label', '关闭');
  select(true);
  if (permissions) {
    el('permissions').hidden = !guide && permissions[permission];
    for (const key of ['accessibility', 'screen']) {
      el(key).querySelector('.settings').onclick = () => send('settings', key);
    }
    refresh(permissions);
    ipcRenderer.on('computer:permissions', (_, fresh, failed) => refresh(fresh, failed));
    el('refresh').onclick = () => {
      send('refresh');
      el('feedback').textContent = '· 已刷新';
      setTimeout(() => {
        el('feedback').textContent = '';
      }, 1500);
    };
  }
  const flush = resume === 'interactive' ? showLivePage() : undefined;
  const submit = async () => {
    if (selected === undefined) return;
    if (selected && flush) await flush();
    send(selected ? 'allow' : 'cancel');
  };
  el('allow').onclick = () => select(true);
  el('stop').onclick = () => select(false);
  el('confirm').onclick = submit;
  el('dismiss').onclick = () => send('cancel');
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (e.key === 'Escape') send('cancel');
    else if (!guide && ['1', 'ArrowUp', '2', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      select(e.key === '1' || e.key === 'ArrowUp');
      el('confirm').focus();
    } else if (e.key === 'Enter' && (e.target === document.body || e.target.closest('.choice'))) {
      e.preventDefault();
      submit();
    }
  });
  const main = document.querySelector('main');
  new ResizeObserver(() => send('size', main.getBoundingClientRect().height)).observe(main);
});

// This is the only keyboard/mouse bridge. It is scoped to the sandboxed
// approval window, bound to one paused run, and destroyed on resume.
function showLivePage() {
  const surface = el('live');
  surface.hidden = false;
  el('hint').textContent = '画面和输入仅供本机接管使用，Agent 已暂停';
  let queue = Promise.resolve();
  const forward = input => {
    queue = queue.then(() => ipcRenderer.invoke('computer:interactive', input)).catch(() => undefined);
    return queue;
  };
  let moving = false;
  for (const event of ['down', 'move', 'up']) {
    surface.addEventListener('pointer' + event, async e => {
      if (event === 'move' && (!e.buttons || moving)) return;
      if (event === 'down') {
        surface.focus();
        surface.setPointerCapture(e.pointerId);
      }
      const bounds = surface.getBoundingClientRect();
      if (event === 'move') moving = true;
      await forward({ type: 'pointer', event, x: (e.clientX - bounds.left) / bounds.width,
        y: (e.clientY - bounds.top) / bounds.height });
      if (event === 'move') moving = false;
    });
  }
  surface.onwheel = e => {
    e.preventDefault();
    void forward({ type: 'scroll', x: e.deltaX, y: e.deltaY });
  };
  surface.onpaste = e => {
    e.preventDefault();
    void forward({ type: 'text', value: e.clipboardData.getData('text/plain') });
  };
  surface.onkeydown = e => {
    e.stopPropagation();
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') return;
    e.preventDefault();
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey)
      void forward({ type: 'text', value: e.key });
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a')
      void forward({ type: 'key', value: 'ControlOrMeta+a' });
    else if (/^(?:Tab|Enter|Escape|Backspace|Delete|Arrow(?:Up|Down|Left|Right)|Home|End)$/.test(e.key))
      void forward({ type: 'key', value: e.key });
  };
  async function refreshPage() {
    const frame = await forward({ type: 'frame' });
    if (frame?.data) {
      surface.src = 'data:image/jpeg;base64,' + frame.data;
      el('target').textContent = frame.origin;
    } else el('target').textContent = '正在重新连接原网页…';
    setTimeout(refreshPage, 400);
  }
  void refreshPage();
  return () => queue;
}
