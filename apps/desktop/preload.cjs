const { contextBridge, ipcRenderer } = require('electron');

// Render at high resolution so the taskbar can scale the digits for the display.
function setCompletionCount(count) {
  if (!Number.isSafeInteger(count) || count < 0) return;
  let icon = null;
  if (process.platform === 'win32' && count) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext('2d');
    ctx.beginPath();
    ctx.arc(32, 32, 30, 0, Math.PI * 2);
    ctx.fillStyle = '#dc3346';
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = count < 10 ? 'bold 48px Arial' : 'bold 38px Arial';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(count > 99 ? '99+' : String(count), 32, 34, 49);
    icon = canvas.toDataURL();
  }
  ipcRenderer.send('lightmao:completion-count', count, icon);
}

contextBridge.exposeInMainWorld(
  'lightmaoDesktop',
  Object.freeze({
    version: 1,
    forgetLogin: () => ipcRenderer.invoke('lightmao:forget-login'),
    androidPreview: process.argv.find((arg) => arg.startsWith('--lightmao-android-preview='))?.split('=')[1],
    card: process.platform === 'darwin' ? (input) => ipcRenderer.invoke('lightmao:card', input) : undefined,
    onCardEvent: process.platform === 'darwin' ? (handler) => {
      const listener = (_, event) => handler(event);
      ipcRenderer.on('lightmao:card-event', listener);
      return () => ipcRenderer.removeListener('lightmao:card-event', listener);
    } : undefined,
    phone: (action, host, ticket) => ipcRenderer.invoke('lightmao:phone', action, host, ticket),
    onPhoneAssistantClosed: (handler) => {
      const listener = (_, route) => handler(route);
      ipcRenderer.on('lightmao:phone-assistant-closed', listener);
      return () => ipcRenderer.removeListener('lightmao:phone-assistant-closed', listener);
    },
    onPhoneCommand: (handler) => {
      const listener = async (_, id, message) => {
        let result;
        try { result = await handler(message); }
        catch { result = { error: '请求未完成，请在电脑上检查' }; }
        ipcRenderer.send('lightmao:phone-result', id, result);
      };
      ipcRenderer.on('lightmao:phone-command', listener);
      return () => ipcRenderer.removeListener('lightmao:phone-command', listener);
    },
    updateState: () => ipcRenderer.invoke('lightmao:update-state'),
    updateInfo: () => ipcRenderer.invoke('lightmao:update-info'),
    checkForUpdates: () => ipcRenderer.invoke('lightmao:update-check'),
    prepareUpdate: () => ipcRenderer.invoke('lightmao:update-prepare'),
    rendererReady: (version) => ipcRenderer.send('lightmao:renderer-ready', version),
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
    managedEnvironment: process.argv.includes('--lightmao-managed-environment'),
    editEnvironment: (input) => ipcRenderer.invoke('lightmao:edit-environment', input),
    backendStatus: () => ipcRenderer.invoke('lightmao:backend-status'),
    probeBackend: (url, localOnly) => ipcRenderer.invoke('lightmao:probe-backend', url, localOnly),
    setBackend: (request) => ipcRenderer.invoke('lightmao:set-backend', request),
    systemPermissions: ['darwin', 'win32'].includes(process.platform)
      ? Object.freeze({
          check: () => ipcRenderer.invoke('lightmao:system-permissions', 'check'),
          settings: (pane) => ipcRenderer.invoke('lightmao:system-permissions', 'settings', pane),
          locateAndQuit: () => ipcRenderer.invoke('lightmao:system-permissions', 'locate-and-quit'),
        })
      : undefined,
    runtimeStatus: () => ipcRenderer.invoke('lightmao:runtime-status'),
    skillRecording: Object.freeze({
      show: (paused) => ipcRenderer.invoke('skill-recording:show', paused),
      hide: (discard = false) => ipcRenderer.invoke('skill-recording:hide', discard),
      narrate: (ticket) => ipcRenderer.invoke('skill-recording:narrate', ticket),
      onNarration: (callback) => {
        const listener = (_, value) => callback(value);
        ipcRenderer.on('skill-recording:narration', listener);
        return () => ipcRenderer.removeListener('skill-recording:narration', listener);
      },
      onAction: (callback) => {
        const listener = (_, action) => callback(action);
        ipcRenderer.on('skill-recording:action', listener);
        return () => ipcRenderer.removeListener('skill-recording:action', listener);
      },
    }),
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
    computerPreview: Object.freeze({
      read: (run, dismissed) => ipcRenderer.invoke('lightmao:computer-preview', 'read', run, dismissed),
      focus: (run, token) => ipcRenderer.invoke('lightmao:computer-preview', 'focus', run, token),
      subscribe: (callback) => {
        const handler = (_, run, token) => callback(run, token);
        ipcRenderer.on('lightmao:computer-preview-changed', handler);
        return () => ipcRenderer.removeListener('lightmao:computer-preview-changed', handler);
      },
    }),
    browserPanel: Object.freeze({
      skillRecording: true,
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
        if (action === 'settings' || action === 'pet' || action === 'logout') listener(action);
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
    voiceSettings: (change) => ipcRenderer.invoke('lightmao:voice-settings', { shortcut: change?.shortcut }),
    onVoiceSession: (handler) => {
      const listener = async (_, id, mode) => {
        let result;
        try { result = await handler(mode); } catch { result = { status: 0 }; }
        ipcRenderer.send('lightmao:voice-session-result', id, result);
      };
      ipcRenderer.on('lightmao:voice-session', listener);
      return () => ipcRenderer.removeListener('lightmao:voice-session', listener);
    },
    endVoiceSession: () => ipcRenderer.send('lightmao:voice-end-session'),
    openVoice: (mode) => ipcRenderer.invoke('lightmao:voice-open-panel', mode),
    onVoiceTask: (listener) => {
      const handler = (_, task) => listener(task);
      ipcRenderer.on('lightmao:voice-task', handler);
      return () => ipcRenderer.removeListener('lightmao:voice-task', handler);
    },
    voiceTaskUpdate: (value) => ipcRenderer.send('lightmao:voice-task-update', value),
    desktopPetStatus: () => ipcRenderer.invoke('lightmao:desktop-pet-status'),
    updateDesktopPet: (change) => ipcRenderer.invoke('lightmao:update-desktop-pet', change),
    signalDesktopPet: (activity) => ipcRenderer.send('lightmao:desktop-pet-activity', activity),
    setCompletionCount,
    onWindowActive: (callback) => {
      const handler = (_, active) => callback(active);
      ipcRenderer.on('lightmao:window-active', handler);
      ipcRenderer.send('lightmao:request-window-active');
      return () => ipcRenderer.removeListener('lightmao:window-active', handler);
    },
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
    copyProjectPath: (request) => ipcRenderer.invoke('lightmao:copy-project-path', request),
    previewMarkdown: process.platform === 'win32'
      ? (request) => ipcRenderer.invoke('lightmao:preview-markdown', request)
      : undefined,
    openProjectDocument: (request) => ipcRenderer.invoke('lightmao:open-project-document', request),
  }),
);
