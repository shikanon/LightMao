/** Files required by the native renderer and its owned audio recorder. */
export const BROWSER_RUNTIME_FILES = {
  desktopMain: 'apps/desktop/main.cjs',
  desktopPlaytest: 'apps/desktop/playtest-worker.cjs',
  browserPanel: 'apps/desktop/browser-panel.cjs',
  browserUpload: 'apps/desktop/browser-upload.cjs',
  browserPermissions: 'apps/desktop/browser-permissions.cjs',
  browserProfiles: 'apps/desktop/browser-profiles.cjs',
  browserLinkPreload: 'apps/desktop/browser-link-preload.cjs',
  builtInBrowser: 'apps/desktop/builtin-browser.cjs',
  playtestInputCommand: 'apps/desktop/browser-input-command.cjs',
  playtestPreload: 'apps/desktop/playtest-observer-preload.cjs',
  playtestAudioRecorder: 'apps/desktop/playtest-audio-recorder.cjs',
  playtestAudioPreload: 'apps/desktop/playtest-audio-preload.cjs',
  playtestAudioPage: 'apps/desktop/playtest-audio-recorder.html',
  playtestVideoRecorder: 'apps/desktop/playtest-video-recorder.cjs',
  playtestVideoPreload: 'apps/desktop/playtest-video-preload.cjs',
  playtestVideoPage: 'apps/desktop/playtest-video-recorder.html',
} as const;
