import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import './app/styles.css';
import { createDexieStorage } from './storage/db.ts';
import { initPersistence } from './storage/persistence.ts';
import { useAppStore } from './state/store.ts';

const root = document.getElementById('root');
if (!root) throw new Error('Chybí kořenový element #root.');

const render = () =>
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

// Bez IndexedDB (např. zakázané úložiště) aplikace běží dál, jen neukládá.
Promise.resolve()
  .then(() => initPersistence(createDexieStorage()))
  .then((persistence) => {
    window.addEventListener('pagehide', () => void persistence.flush());
    // Na mobilu a při zavření panelu `pagehide` nemusí přijít – ukládat už při skrytí.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void persistence.flush();
    });
  })
  .catch((e: unknown) => {
    useAppStore.setState({ autosave: 'unavailable' });
    console.warn('Úložiště není dostupné, projekt se nebude ukládat:', e);
  })
  .finally(render);
