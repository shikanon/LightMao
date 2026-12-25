import { SystemPermissionCheck } from './features/SystemPermissions';
import React from 'react';
import { version } from '../../../package.json';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { WindowsCaption } from './components/WindowsCaption';
import { LogoFilters } from './components/UI';
import { desktopAppearance, hasDesktopSkin } from './desktop';
import { applyAppearance } from './appearance';
import { restoreInterfaceFont } from './interface-font';
import './styles.css';
import './peach-light.css';
import './blue-pulse.css';
import './cool-skins.css';
import './desktop-page-theme.css';
import './skin-artwork.css';

function UpdateConfirmation() {
  React.useEffect(() => {
    window.lightmaoDesktop?.rendererReady?.(version);
  }, []);
  return null;
}

function render() {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <UpdateConfirmation />
      <LogoFilters />
      <SystemPermissionCheck first />
      {window.lightmaoDesktop?.showWindowMenu ? (
        <WindowsCaption showMenu={window.lightmaoDesktop.showWindowMenu}>
          <App />
        </WindowsCaption>
      ) : <App />}
    </React.StrictMode>,
  );
}

restoreInterfaceFont();
if (hasDesktopSkin()) void desktopAppearance().then(applyAppearance).then(render, render);
else render();
