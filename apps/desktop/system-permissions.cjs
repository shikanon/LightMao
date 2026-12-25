// Query only. Opening Settings or quitting requires a separate user action.
const privacyPanes = Object.freeze({
  accessibility: 'Privacy_Accessibility',
  screen: 'Privacy_ScreenCapture',
  microphone: 'Privacy_Microphone',
  files: 'Privacy_FilesAndFolders',
});

function privacyURL(key) {
  if (typeof key !== 'string' || !Object.hasOwn(privacyPanes, key)) throw Error('不支持的系统设置');
  return 'x-apple.systempreferences:com.apple.preference.security?' + privacyPanes[key];
}

function read(check) {
  try {
    return check();
  } catch {
    return 'unknown';
  }
}

function macPermissions(preferences) {
  return {
    platform: 'darwin',
    accessibility: read(() =>
      preferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied',
    ),
    screen: read(() => preferences.getMediaAccessStatus('screen')),
    microphone: read(() => preferences.getMediaAccessStatus('microphone')),
  };
}

function windowsPermissions(app, agentPid) {
  // Membership in Administrators doesn't tell us if this running instance
  // was elevated. Check the two actual processes, never the renderer.
  const metrics = read(() => app.getAppMetrics());
  const level = (pid) => {
    if (!pid || !Array.isArray(metrics)) return 'unknown';
    const value = metrics.find((item) => item.pid === pid)?.integrityLevel;
    return ['high', 'medium', 'low', 'untrusted'].includes(value) ? value : 'unknown';
  };
  return {
    platform: 'win32',
    main: level(process.pid),
    agent: level(agentPid),
    installed: app.isPackaged,
  };
}

// Finish the single instance before the user starts a new one through Windows.
function createExitGuide({ app, win, dialog, shell, busy, prepare, recheck }) {
  let confirming = false;
  return async () => {
    if (confirming || busy()) return 'busy';
    confirming = true;
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        message: '退出轻喵并在文件夹中显示应用？',
        detail:
          '请先保存工作。等待托盘图标消失后，右键点击选中的程序，选择“以管理员身份运行”，并确认 Windows 提示。下次打开将重新检查权限。',
        buttons: ['取消', '定位并退出'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1) return 'cancel';
      if (busy()) return 'busy';
      try {
        await prepare();
      } catch (error) {
        if (error.status === 409) return 'busy';
        throw error;
      }
      // Once prepared the local Agent is shutting down. Always complete exit.
      try {
        recheck();
      } catch {
        console.warn('未能保存下次启动权限检查设置');
      }
      try {
        shell.showItemInFolder(app.getPath('exe'));
      } finally {
        app.quit();
      }
      return 'quitting';
    } finally {
      confirming = false;
    }
  };
}

module.exports = { privacyURL, macPermissions, windowsPermissions, createExitGuide };
