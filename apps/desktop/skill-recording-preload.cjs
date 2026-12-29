const { contextBridge, ipcRenderer } = require('electron');
const el = (id) => document.getElementById(id);

if (process.argv.includes('--skill-recording-bar')) {
  contextBridge.exposeInMainWorld('skillNarration', {
    onControl(callback) {
      const listener = (_, value) => callback(value);
      ipcRenderer.on('skill-narration:control', listener);
      return () => ipcRenderer.removeListener('skill-narration:control', listener);
    },
    sendAudio: (bytes) => ipcRenderer.send('skill-narration:audio', bytes),
    sendState: (value) => ipcRenderer.send('skill-narration:state', value),
  });
  let marked;
  ipcRenderer.on('skill-recording:state', (_, paused) => {
    clearTimeout(marked);
    el('bar').hidden = false;
    el('bar').classList.toggle('paused', paused);
    el('status').textContent = paused ? '已暂停' : '录制中';
    el('pause').textContent = paused ? '继续' : '暂停';
    el('mark').disabled = paused;
    el('pause').onclick = () =>
      ipcRenderer.send('skill-recording:control', paused ? 'resume' : 'pause');
    el('mark').onclick = () => {
      ipcRenderer.send('skill-recording:control', 'mark');
      el('status').textContent = '标记中';
      clearTimeout(marked);
      marked = setTimeout(() => {
        el('status').textContent = '录制中';
      }, 900);
    };
    el('stop').onclick = () => ipcRenderer.send('skill-recording:control', 'stop');
  });
} else {
  ipcRenderer.once('skill-recording:choices', (_, sources, denied, shareOrigin) => {
    if (shareOrigin) {
      document.querySelector('#picker h1').textContent = '选择要共享给 ' + shareOrigin + ' 的画面';
      el('hint').textContent = '未找到可共享的窗口或屏幕。请检查系统录屏权限。';
      el('share').textContent = '开始共享';
      el('sources').setAttribute('aria-label', '共享来源');
    }
    const select = (index) => ipcRenderer.send('skill-recording:select', index);
    el('picker').hidden = false;
    el('settings').hidden = !denied;
    el('settings').onclick = () => select('settings');
    el('cancel').onclick = () => select(null);
    window.onkeydown = (event) => {
      if (event.key === 'Escape') select(null);
    };
    const groups = [false, true].filter((screen) => sources.some((s) => screen === s.screen));
    const selectGroup = (screen) => {
      el('sources').replaceChildren();
      el('share').disabled = true;
      el('share').onclick = null;
      el('hint').textContent = screen
        ? shareOrigin ? '对方也会看到屏幕上的通知和其他窗口。' : '整个屏幕上的通知和其他窗口也会被录入。'
        : shareOrigin ? '只共享所选窗口的画面，不采集系统声音。' : '只录制所选窗口的画面，不采集系统声音。';
      el('windows').setAttribute('aria-pressed', String(!screen));
      el('screens').setAttribute('aria-pressed', String(screen));
      sources.forEach((source, index) => {
        if (source.screen !== screen) return;
        const label = document.createElement('label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'source';
        radio.onchange = () => {
          el('share').disabled = false;
          el('share').onclick = () => select(index);
        };
        const badge = document.createElement('span');
        badge.className = 'badge';
        if (source.icon) {
          const img = document.createElement('img');
          img.src = source.icon;
          img.alt = '';
          badge.append(img);
        } else badge.textContent = screen ? '屏幕' : '窗口';
        const title = document.createElement('span');
        title.className = 'name';
        title.dir = 'auto';
        label.title = title.textContent = source.name || (screen ? '未命名屏幕' : '未命名窗口');
        label.append(radio, badge, title);
        el('sources').append(label);
      });
      el('sources').scrollTop = 0;
    };
    el('groups').hidden = groups.length < 2;
    el('windows').onclick = () => selectGroup(false);
    el('screens').onclick = () => selectGroup(true);
    if (groups.length) selectGroup(groups[0]);
  });
}
