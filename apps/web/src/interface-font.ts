// Keep the family id stable when replacing the bundled font with a larger character set.
const key = 'lightmao.interface-font';
export type InterfaceFont = 'system' | 'mao-hand';

export function currentInterfaceFont(): InterfaceFont {
  return document.documentElement.dataset.lightmaoFont === 'mao-hand' ? 'mao-hand' : 'system';
}

function applyFont(font: InterfaceFont) {
  const { dataset } = document.documentElement;
  if (font === 'system') delete dataset.lightmaoFont;
  else dataset.lightmaoFont = font;
}

export function restoreInterfaceFont() {
  try {
    applyFont(localStorage.getItem(key) === 'mao-hand' ? 'mao-hand' : 'system');
  } catch {
    applyFont('system');
  }
}

export function saveInterfaceFont(font: InterfaceFont) {
  if (font === 'system') localStorage.removeItem(key);
  else localStorage.setItem(key, font);
  applyFont(font);
}
