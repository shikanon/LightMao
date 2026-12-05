import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyDesktopSkin, desktopSkin, hasDesktopSkin } from './desktop';
import './styles.css';
import './peach-light.css';
import './blue-pulse.css';
import './snow-garden.css';
import './desktop-page-theme.css';

function render() {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

if (hasDesktopSkin())
  void desktopSkin()
    .then(applyDesktopSkin)
    .catch(() => {})
    .finally(render);
else render();
