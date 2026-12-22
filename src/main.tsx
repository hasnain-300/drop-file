import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';
import { registerSW } from 'virtual:pwa-register';

// Safely manage Service Worker:
// - In production: register auto-updating SW inside try/catch
// - In development: unregister any stale SW left over from previous builds so ES modules always load fresh
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  if (import.meta.env.PROD) {
    try {
      registerSW({
        immediate: true,
        onRegisterError(err) {
          console.warn('[SW] Registration skipped:', err);
        },
      });
    } catch (err) {
      console.warn('[SW] Registration error:', err);
    }
  } else {
    navigator.serviceWorker
      .getRegistrations()
      .then((registrations) => {
        registrations.forEach((registration) => {
          registration.unregister().catch(() => {});
        });
      })
      .catch(() => {});
  }
}

// Automatically recover once if a stale hashed chunk fails to load after a deploy
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    const key = 'fs_preload_retried';
    if (sessionStorage.getItem(key) !== 'true') {
      sessionStorage.setItem(key, 'true');
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

// Clear preload retry flag once the app mounts cleanly
try {
  sessionStorage.removeItem('fs_preload_retried');
} catch {
  // Ignore storage errors
}

const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>
  );
}
