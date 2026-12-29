import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export type BrowserChannel = 'chrome' | 'msedge';
export type ComputerPlatform = { nativeWindows: boolean; browsers: BrowserChannel[] };

// Match Playwright's stable channel locations. Never accept executable paths
// from tool arguments, inspect personal profiles or start a browser to probe it.
export function computerPlatform(
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  exists = existsSync,
): ComputerPlatform {
  const browsers: BrowserChannel[] = [];
  if (platform === 'win32') {
    const roots = [
      env.LOCALAPPDATA,
      env.PROGRAMFILES ?? env.ProgramFiles,
      env['PROGRAMFILES(X86)'] ?? env['ProgramFiles(x86)'],
      ...(env.HOMEDRIVE
        ? [env.HOMEDRIVE + '\\Program Files', env.HOMEDRIVE + '\\Program Files (x86)']
        : []),
    ];
    const installed = (suffix: string) =>
      roots.some((root) => root && exists(win32.join(root, suffix)));
    if (installed('Microsoft/Edge/Application/msedge.exe')) browsers.push('msedge');
    if (installed('Google/Chrome/Application/chrome.exe')) browsers.push('chrome');
  } else if (platform === 'darwin' || platform === 'linux') {
    const mac = platform === 'darwin';
    if (
      exists(
        mac
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : '/opt/google/chrome/chrome',
      )
    )
      browsers.push('chrome');
    if (
      exists(
        mac
          ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
          : '/opt/microsoft/msedge/msedge',
      )
    )
      browsers.push('msedge');
  }
  const winRoot = env.SystemRoot ?? env.SYSTEMROOT;
  const nativeWindows = platform === 'darwin' ? arch === 'arm64'
    : platform === 'win32' ? !!winRoot && exists(win32.join(winRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'))
    : platform === 'linux' && !!env.DBUS_SESSION_BUS_ADDRESS && exists('/usr/bin/python3') &&
      exists('/usr/lib/python3/dist-packages/pyatspi');
  return { nativeWindows, browsers };
}
