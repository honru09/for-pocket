import React from 'react';
import { createRoot } from 'react-dom/client';
import '@telegram-apps/telegram-ui/dist/styles.css';
import './styles.css';
import './account-styles.css';
import './pocket-layout.css';
import './mascot.css';
import './refinements.css';
import './ui-polish.css';
import './popup-materials.css';
import './secondary-motion.css';
import './journal-materials.css';
import './type-system.css';
import './keypad-motion.css';
import App from './App.jsx';

// Report frontend crashes to the server log (deduped, capped) so a dead page
// on someone's phone leaves evidence instead of silence.
{
  const seen = new Set();
  const report = (message, stack) => {
    const key = String(message || '').slice(0, 120);
    if (!key || seen.has(key) || seen.size >= 5) return;
    seen.add(key);
    try {
      fetch('/api/client-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: key, stack: String(stack || '').slice(0, 800) }), keepalive: true }).catch(() => {});
    } catch { /* reporting must never break the app */ }
  };
  window.addEventListener('error', event => report(event.message, event.error?.stack));
  window.addEventListener('unhandledrejection', event => report(event.reason?.message || event.reason, event.reason?.stack));
}

createRoot(document.getElementById('root')).render(<App />);
