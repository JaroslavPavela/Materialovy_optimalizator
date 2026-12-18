import { useRef, useState } from 'react';
import { serializeProject } from '../core/project.ts';
import { useAppStore } from '../state/store.ts';
import { download } from './download.ts';

/** Nový projekt, uložení a načtení projektu jako JSON. */
export function ProjectPanel() {
  const importProjectFile = useAppStore((s) => s.importProjectFile);
  const newProject = useAppStore((s) => s.newProject);
  const report = useAppStore((s) => s.projectReport);
  const autosave = useAppStore((s) => s.autosave);
  const [confirming, setConfirming] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const save = () => {
    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    download(
      `narezovy-plan-${date}.json`,
      serializeProject(useAppStore.getState(), now),
      'application/json',
    );
  };

  const load = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    await importProjectFile(file);
  };

  return (
    <section className="panel">
      <h2>Projekt</h2>
      <div className="row">
        {confirming ? (
          <>
            <span>Smazat díly i tabule?</span>
            <button
              type="button"
              onClick={() => {
                newProject();
                setConfirming(false);
              }}
            >
              Ano, nový projekt
            </button>
            <button type="button" className="secondary" onClick={() => setConfirming(false)}>
              Zrušit
            </button>
          </>
        ) : (
          <>
            <button type="button" className="secondary" onClick={() => setConfirming(true)}>
              Nový projekt
            </button>
            <button type="button" className="secondary" onClick={save}>
              Uložit jako JSON
            </button>
            <button type="button" className="secondary" onClick={() => input.current?.click()}>
              Načíst JSON…
            </button>
          </>
        )}
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          aria-label="Soubor projektu JSON"
          hidden
          onChange={(e) => {
            void load(e.target.files);
            e.target.value = '';
          }}
        />
      </div>
      {autosave === 'ready' && (
        <p className="muted hint">Projekt se v prohlížeči ukládá automaticky.</p>
      )}
      {(autosave === 'unavailable' || autosave === 'error') && (
        <p className="errors" role="alert">
          {autosave === 'unavailable'
            ? 'Automatické ukládání není dostupné.'
            : 'Automatické uložení změn selhalo.'}{' '}
          Pro zálohu projektu použijte „Uložit jako JSON“.
        </p>
      )}
      {report && (
        <div
          className={!report.ok ? 'errors' : report.messages.length > 0 ? 'warnings' : ''}
          role="status"
        >
          <p>
            {report.fileName}: {report.ok ? 'projekt načten' : 'projekt nelze načíst'}.
          </p>
          {report.messages.length > 0 && (
            <ul>
              {report.messages.map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
