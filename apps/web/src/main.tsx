import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/theme.css';
import './styles/dharma-light.css';
import './styles/session-rail.css';
import './styles/composer.css';
import { App } from './App';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { initPwaInstallPrompt } from './features/pwa/installPrompt';

const disposePwaInstallPrompt = initPwaInstallPrompt();
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposePwaInstallPrompt();
  });
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js?v=29', { updateViaCache: 'none' })
      .then((reg) => {
        void reg.update().catch(() => {});
        let lastCheckMs = Date.now();
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState !== 'visible') return;
          const now = Date.now();
          if (now - lastCheckMs < 60_000) return;
          lastCheckMs = now;
          void reg.update().catch(() => {});
        });
      })
      .catch(() => {});
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fullPage>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
