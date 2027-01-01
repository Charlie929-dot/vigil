import './styles/layers.css';
import { LauncherLookWindow } from './components/LauncherLookWindow';
import { AppearanceProvider } from './components/Appearance';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/app.css';
import { App } from './App';
import './styles/workbench.css';
import './styles/interactions.css';
import './styles/design-system.css';
import './styles/views-polish.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {window.launcherEditor ? <LauncherLookWindow/> : <AppearanceProvider><App /></AppearanceProvider>}
  </StrictMode>,
);
