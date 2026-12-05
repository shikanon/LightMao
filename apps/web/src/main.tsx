import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import {
  applyDesktopSkin,
  applyWorkspaceBackground,
  desktopSkin,
  hasDesktopSkin,
  hasWorkspaceBackground,
  workspaceBackground,
} from './desktop';
import './styles.css';
import './peach-light.css';
import './blue-pulse.css';
import './snow-garden.css';
import './desktop-page-theme.css';
import './workspace-background.css';

function render() {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

const appearance: Promise<void>[] = [];
if (hasDesktopSkin()) appearance.push(desktopSkin().then(applyDesktopSkin));
if (hasWorkspaceBackground()) appearance.push(workspaceBackground().then(applyWorkspaceBackground));
if (appearance.length) void Promise.allSettled(appearance).then(render);
else render();
