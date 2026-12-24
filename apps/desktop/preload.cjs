const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld(
  'lightmaoDesktop',
  Object.freeze({
    version: 1,
    productionLabel: process.argv.includes('--lightmao-custom-backend') ? '自定义环境' : '生产环境',
    profile: process.argv.includes('--lightmao-developer') ? 'developer' : 'personal',
    switchProfile: process.argv.includes('--lightmao-profiles')
      ? (profile) => ipcRenderer.invoke('lightmao:switch-profile', profile) : undefined,
    updateState: () => ipcRenderer.invoke('lightmao:update-state'),
    startUpdate: (release) => ipcRenderer.invoke('lightmao:update-start', release),
    onUpdateProgress: (callback) => {
      const listener = (_, state) => callback(state);
      ipcRenderer.on('lightmao:update-progress', listener);
      return () => ipcRenderer.removeListener('lightmao:update-progress', listener);
    },
    target: process.platform + '-' + process.arch,
    showWindowMenu: process.platform === 'win32'
      ? (label, left, bottom) => ipcRenderer.invoke('lightmao:show-window-menu', label, left, bottom)
      : undefined,
    onDesktopShortcut: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_, action) => {
        if (action === 'focus-composer' || action === 'new-session') listener(action);
      };
      ipcRenderer.on('lightmao:desktop-shortcut', handler);
      return () => ipcRenderer.removeListener('lightmao:desktop-shortcut', handler);
    },
    backendStatus: () => ipcRenderer.invoke('lightmao:backend-status'),
    probeBackend: (url) => ipcRenderer.invoke('lightmao:probe-backend', url),
    setBackend: (request) => ipcRenderer.invoke('lightmao:set-backend', request),
    runtimeStatus: () => ipcRenderer.invoke('lightmao:runtime-status'),
    previewVideo: {
      info: url => ipcRenderer.invoke('preview-export:info', url),
      save: input => ipcRenderer.invoke('preview-export:save', input),
      control: (id, action) => ipcRenderer.invoke('preview-export:control', id, action),
      onProgress: callback => {
        const listener = (_, id, phase) => callback(id, phase);
        ipcRenderer.on('preview-export:progress', listener);
        return () => ipcRenderer.removeListener('preview-export:progress', listener);
      },
    },
    browserPanel: Object.freeze({
      command: (op, token, value) => ipcRenderer.invoke('lightmao:browser-panel', op, token, value),
      subscribe: (callback) => {
        const handler = (_, event) => callback(event);
        ipcRenderer.on('lightmao:browser-event', handler);
        return () => ipcRenderer.removeListener('lightmao:browser-event', handler);
      },
    }),
    openWebUrl: (url) => ipcRenderer.invoke('lightmao:open-web-url', url),
    setBackground: (enabled) => ipcRenderer.invoke('lightmao:set-background', enabled),
    onFileMenuAction: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_, action) => {
        if (action === 'settings' || action === 'logout') listener(action);
      };
      ipcRenderer.on('lightmao:file-menu-action', handler);
      ipcRenderer.send('lightmao:workspace-menu-ready', true);
      return () => {
        ipcRenderer.removeListener('lightmao:file-menu-action', handler);
        ipcRenderer.send('lightmao:workspace-menu-ready', false);
      };
    },
    appearance: () => ipcRenderer.invoke('lightmao:appearance'),
    setAppearance: (value) => ipcRenderer.invoke('lightmao:set-appearance', value),
    desktopPetStatus: () => ipcRenderer.invoke('lightmao:desktop-pet-status'),
    updateDesktopPet: (change) => ipcRenderer.invoke('lightmao:update-desktop-pet', change),
    signalDesktopPet: (activity) => ipcRenderer.send('lightmao:desktop-pet-activity', activity),
    onDesktopPetChange: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_, preferences) => listener(preferences);
      ipcRenderer.on('lightmao:desktop-pet-changed', handler);
      return () => ipcRenderer.removeListener('lightmao:desktop-pet-changed', handler);
    },
    selectProjectDirectory: (request) =>
      ipcRenderer.invoke('lightmao:select-project-directory', request),
    selectMcpFile: (request) => ipcRenderer.invoke('lightmao:select-mcp-file', request),
    selectSkillDirectory: (request) =>
      ipcRenderer.invoke('lightmao:select-skill-directory', request),
    revealProjectPath: (request) => ipcRenderer.invoke('lightmao:reveal-project-path', request),
    previewMarkdown: process.platform === 'win32'
      ? (request) => ipcRenderer.invoke('lightmao:preview-markdown', request)
      : undefined,
    openProjectDocument: (request) => ipcRenderer.invoke('lightmao:open-project-document', request),
  }),
);
