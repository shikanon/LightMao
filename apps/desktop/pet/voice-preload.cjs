const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lightmaoVoice', {
  start: (mode) => ipcRenderer.invoke('lightmao:voice-start', mode),
  stop: () => ipcRenderer.send('lightmao:voice-stop'),
  cancel: () => ipcRenderer.send('lightmao:voice-cancel'),
  settings: () => ipcRenderer.send('lightmao:voice-show-settings'),
  mute: (muted) => ipcRenderer.send('lightmao:voice-mute', muted),
  send: (samples) => ipcRenderer.send('lightmao:voice-audio', samples),
  onOpen: (fn) => ipcRenderer.on('lightmao:voice-open', (_, mode, toggle) => fn(mode, toggle)),
  onEvent: (fn) => ipcRenderer.on('lightmao:voice-event', (_, event) => fn(event)),
});
