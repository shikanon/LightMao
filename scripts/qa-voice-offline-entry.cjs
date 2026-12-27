// Dedicated Electron process. Only the provider, key store and OS driver are
// doubles; permissions, the mic worklet, playback and the IPC path are real.
const { app, ipcMain, powerMonitor } = require('electron');
const { createDesktopPet } = require('../apps/desktop/desktop-pet.cjs');
const { installVoice } = require('../apps/desktop/voice-session.cjs');

const profile = process.env.LIGHTMAO_QA_PROFILE;
app.setPath('userData', profile);
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('mute-audio');
app.on('window-all-closed', () => {});

app.whenReady().then(() => {
  if (process.platform === 'darwin') app.setActivationPolicy('accessory');
  const stats = { modes: [], closed: 0, frames: 0, badFrames: 0, mutes: [], interrupted: 0 };
  const qa = globalThis.voiceQA = { stats };
  const voice = installVoice({
    profile, ipcMain, powerMonitor,
    safeStorage: { decryptStringAsync: async () => ({ result: 'offline' }) },
    driver: { execute: async () => '已向下滚动' },
    connect({ mode, emit }) {
      qa.emit = emit;
      stats.modes.push(mode);
      return {
        ready: Promise.resolve(),
        audio(bytes) {
          stats.frames++;
          if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 1280) stats.badFrames++;
        },
        mute(muted) { stats.mutes.push(muted); },
        cancel() { stats.interrupted++; },
        close() { stats.closed++; },
      };
    },
  });
  qa.pet = createDesktopPet({
    profile, voice, openWorkbench() {}, onChange() {}, uiSkin: () => 'default',
  });
  qa.pet.update({ enabled: true, size: 'small' });
  app.once('before-quit', () => {
    qa.pet.dispose();
    voice.dispose();
  });
});
