// Isolated preload emits a small vocabulary, never free-form instructions.
// Keep all browser recording state in memory and in the selected manual tab.
const roles = {
  button: '按钮',
  link: '链接',
  tab: '标签',
  menuitem: '菜单项',
  switch: '开关',
  radio: '单选项',
  checkbox: '复选框',
  combobox: '下拉框',
  textbox: '输入框',
  form: '表单',
};
const durationMs = 30 * 60 * 1000;
function describe(input) {
  if (!input || typeof input.role !== 'string' || !Object.hasOwn(roles, input.role)) return;
  const { role, name, action, checked } = input;
  if (
    typeof name !== 'string' ||
    name.length > 32 ||
    !/^[\p{L} ·-]*$/u.test(name) ||
    /token|password|secret|credential|[a-z]{17}/i.test(name)
  )
    return;
  const control = (name ? '「' + name + '」' : '') + roles[role];
  if (action === 'click') return '点击' + control;
  if (action === 'submit' && role === 'form') return '提交' + control;
  if (action !== 'change') return;
  if (role === 'textbox') return '按本次要求填写' + control;
  if (role === 'combobox') return '在' + control + '中选择本次需要的选项';
  if (['radio', 'checkbox'].includes(role) && typeof checked === 'boolean')
    return (checked ? '选中' : '取消选中') + control;
}

function createBrowserRecorder({ send, visible }) {
  let active;
  let revision = 0;
  const available = (r) =>
    r && !r.child && r.key && visible(r) && /^https?:\/\//i.test(r.view.webContents.getURL());
  const publish = (run, state, reason) =>
    send({
      type: 'recording',
      token: run.record.token,
      state,
      steps: run.steps,
      reason,
    });
  function sync(run) {
    const wc = run.record.view?.webContents;
    if (wc && !wc.isDestroyed())
      wc.send(
        'lightmao:record-mode',
        active === run ? { revision: run.revision, paused: run.paused } : null,
      );
  }
  function stop(record, reason, discard = false) {
    const run = active;
    if (!run || (record && record !== run.record)) return;
    active = undefined;
    clearTimeout(run.timer);
    if (discard) run.steps = [];
    sync(run);
    publish(run, 'stopped', reason);
  }
  function command(record, op) {
    if (op === 'record-stop' || op === 'record-discard') {
      if (record)
        stop(
          record,
          op === 'record-stop' && !active?.steps.length
            ? '没有记录到网页操作。请在页面上操作后再结束。'
            : undefined,
          op === 'record-discard',
        );
      return;
    }
    if (!available(record)) throw Error('请在可见的手动网页标签中录制。');
    if (op === 'record-start') {
      if (active) throw Error('请先结束正在进行的网页录制。');
      active = {
        record,
        started: performance.now(),
        paused: false,
        steps: [],
        timer: setTimeout(() => stop(record, '已录制 30 分钟。'), durationMs),
      };
    } else {
      if (active?.record !== record || !['record-pause', 'record-resume'].includes(op))
        throw Error('当前网页没有正在进行的录制。');
      active.paused = op === 'record-pause';
    }
    active.revision = ++revision;
    sync(active);
    publish(active, active.paused ? 'paused' : 'recording');
  }
  function attach(record) {
    if (record.child || !record.key) return;
    const wc = record.view.webContents;
    const arm = () => {
      if (active?.record !== record) return;
      if (!available(record)) return stop(record, '网页已离开录制范围。');
      active.revision = ++revision;
      sync(active);
    };
    wc.on('dom-ready', arm);
    wc.ipc.on('lightmao:record-restored', (event) => {
      if (event.senderFrame === wc.mainFrame) arm();
    });
    wc.ipc.on('lightmao:record-step', (event, id, input) => {
      const run = active;
      if (
        !run ||
        run.record !== record ||
        run.paused ||
        id !== run.revision ||
        !available(record) ||
        event.sender !== wc ||
        event.senderFrame !== wc.mainFrame
      )
        return;
      const note = describe(input);
      if (!note) return;
      const atMs = Math.round(performance.now() - run.started);
      if (atMs > durationMs) return stop(record, '已录制 30 分钟。');
      // A submit button produces both click and submit. Treat the form effect
      // as part of the same step so the resulting skill won't submit it twice.
      const previous = run.steps.at(-1);
      if (
        input.action === 'submit' &&
        previous?.note.endsWith('按钮') &&
        atMs - previous.atMs <= 250
      )
        previous.note += '，' + note;
      else run.steps.push({ atMs, note });
      if (run.steps.length >= 60) stop(record, '已记录 60 步。');
      else publish(run, 'recording');
    });
  }
  return { attach, command, stop };
}

module.exports = { createBrowserRecorder };
