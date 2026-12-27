import assert from 'node:assert/strict';

// Only source-based QA runs load the isolated entry. Packaged smoke tests
// launch the product with its normal arguments and window lifecycle.
export const hidden = !process.argv.includes('--headed') && !process.argv.includes('--packaged');
export const desktopEntry = ['scripts/qa-desktop-entry.cjs', ...(hidden ? ['--lightmao-qa-hidden'] : [])];

export async function checkHidden(desktop) {
  if (!hidden) return;
  const silent = await desktop.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    return windows.length > 0 && windows.every(win => !win.isVisible() && !win.isFocused());
  });
  assert(silent, 'Expected background QA to run without showing or focusing a window');
}
