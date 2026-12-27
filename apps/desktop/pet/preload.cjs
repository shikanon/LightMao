const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lightmaoPet', {
  openWorkbench: () => ipcRenderer.send('lightmao:pet-action', 'open'),
  openVoice: () => ipcRenderer.send('lightmao:pet-action', 'voice'),
  onVoice: (listener) => ipcRenderer.on('lightmao:pet-voice', (_, visible) => listener(visible)),
  hide: () => ipcRenderer.send('lightmao:pet-action', 'hide'),
  onMotion: (listener) => {
    if (typeof listener === 'function')
      ipcRenderer.on('lightmao:pet-motion', (_, motion, startedAt) => listener(motion, startedAt));
  },
  onSkin: (listener) => {
    if (typeof listener === 'function')
      ipcRenderer.on('lightmao:pet-skin', (_, skin) => listener(skin));
  },
  onActivity: (listener) => {
    if (typeof listener === 'function')
      ipcRenderer.on('lightmao:pet-activity', (_, activity) => listener(activity));
  },
  onLook: (listener) => {
    if (typeof listener === 'function')
      ipcRenderer.on('lightmao:pet-look', (_, direction) => listener(direction));
  },
});
