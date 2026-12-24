// Isolated world. Never expose the app bridge to a page. The host enables
// new-tab routing for human browsing only, never during Agent input.
const { ipcRenderer } = require('electron');
let routing = false;
ipcRenderer.on('lightmao:route-links', (_, enabled) => {
  routing = enabled;
});
window.addEventListener('click', (event) => {
  if (!routing || !event.isTrusted || event.defaultPrevented || event.button !== 0) return;
  const anchor = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  if (!anchor?.href || anchor.hasAttribute('download')) return;
  const target = new URL(anchor.href);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return;
  if (
    target.origin === location.origin &&
    target.pathname === location.pathname &&
    target.search === location.search
  )
    return;
  event.preventDefault();
  ipcRenderer.send('lightmao:follow-link', target.href);
});
