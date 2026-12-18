import { isDxfVersion } from '../core/export/dxf-writer.ts';
import { layerRolesFromJson } from '../core/import/layers.ts';
import type { Sheet } from '../core/model.ts';
import { projectFromJson, sheetFromJson, toProjectFile } from '../core/project.ts';
import { useAppStore } from '../state/store.ts';
import type { ProjectStorage } from './db.ts';

/** Prodleva automatického uložení po poslední změně (ms). */
export const AUTOSAVE_DELAY_MS = 400;
/** Prodleva nového pokusu po neúspěšném zápisu (ms) a nejvyšší počet pokusů v řadě. */
export const RETRY_DELAY_MS = 5000;
export const MAX_RETRIES = 3;

export interface Persistence {
  /** Okamžitě zapíše čekající změny. */
  flush(): Promise<void>;
  /** Odhlásí sledování store (čekající změny zapíše). */
  dispose(): Promise<void>;
}

/**
 * Načte poslední projekt, knihovnu formátů a role hladin do store a dál
 * automaticky ukládá jejich změny. Neplatná data v úložišti se přeskočí
 * s varováním v konzoli (u rolí hladin jen neplatné položky).
 */
export async function initPersistence(
  storage: ProjectStorage,
  now: () => Date = () => new Date(),
): Promise<Persistence> {
  const store = useAppStore;
  const [lastProject, library, roles, notesFromAll, dxfVersion] = await Promise.all([
    storage.loadLastProject(),
    storage.loadSheetLibrary(),
    storage.loadLayerRoles(),
    storage.loadNotesFromAllLayers(),
    storage.loadDxfVersion(),
  ]);
  if (lastProject !== null && lastProject !== undefined) {
    const r = projectFromJson(lastProject);
    if (r.ok) store.getState().loadProject(r.project);
    else console.warn('Uložený projekt nelze načíst:', r.errors);
  }
  const sheets = library.map(sheetFromJson).filter((s): s is Sheet => s !== null);
  store.getState().setSheetLibrary(sheets);
  store.getState().setLayerRoles(layerRolesFromJson(roles));
  await store.getState().setNotesFromAllLayers(notesFromAll === true, false);
  if (isDxfVersion(dxfVersion)) store.getState().setDxfVersion(dxfVersion);
  store.setState({ autosave: 'ready' });

  // Úspěšný zápis nastavení nesmí skrýt dřívější chybu uložení projektu.
  const failedWrites = new Set<keyof ProjectStorage>();
  const attempt = async (
    key: keyof ProjectStorage,
    task: () => Promise<void>,
    retry?: () => void,
  ) => {
    try {
      await task();
      failedWrites.delete(key);
      return true;
    } catch (e) {
      failedWrites.add(key);
      retry?.();
      console.warn('Automatické uložení selhalo:', key, e);
      return false;
    } finally {
      const autosave = failedWrites.size ? 'error' : 'ready';
      if (store.getState().autosave !== autosave) store.setState({ autosave });
    }
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let projectDirty = false;
  let libraryDirty = false;
  let writing: Promise<void> = Promise.resolve();
  let disposed = false;

  /** Neúspěšné zápisy v řadě – po `MAX_RETRIES` se čeká na další změnu. */
  let failures = 0;

  const write = () => {
    timer = null;
    const s = store.getState();
    const tasks: (() => Promise<boolean>)[] = [];
    // Po neúspěchu zůstane změna označená k uložení.
    if (projectDirty) {
      projectDirty = false;
      const file = toProjectFile(s, now());
      tasks.push(() =>
        attempt(
          'saveLastProject',
          () => storage.saveLastProject(file),
          () => {
            projectDirty = true;
          },
        ),
      );
    }
    if (libraryDirty) {
      libraryDirty = false;
      const library = s.sheetLibrary;
      tasks.push(() =>
        attempt(
          'saveSheetLibrary',
          () => storage.saveSheetLibrary(library),
          () => {
            libraryDirty = true;
          },
        ),
      );
    }
    writing = writing
      .then(() => Promise.all(tasks.map((t) => t())))
      .then((ok) => {
        if (ok.every(Boolean)) {
          if (ok.length > 0) failures = 0;
          return;
        }
        failures++;
        if (failures < MAX_RETRIES && timer === null && !disposed) {
          timer = setTimeout(write, RETRY_DELAY_MS);
        }
      });
    return writing;
  };

  const unsubscribe = store.subscribe((s, prev) => {
    const projectChanged =
      s.parts !== prev.parts || s.sheets !== prev.sheets || s.params !== prev.params;
    const libraryChanged = s.sheetLibrary !== prev.sheetLibrary;
    if (projectChanged) projectDirty = true;
    if (libraryChanged) libraryDirty = true;
    // Role hladin se mění zřídka (výběrem v seznamu) – uložit hned, bez prodlevy.
    if (s.layerRoles !== prev.layerRoles) {
      const roles = s.layerRoles;
      writing = writing.then(async () => {
        await attempt('saveLayerRoles', () => storage.saveLayerRoles(roles));
      });
    }
    if (s.notesFromAllLayers !== prev.notesFromAllLayers) {
      const value = s.notesFromAllLayers;
      writing = writing.then(async () => {
        await attempt('saveNotesFromAllLayers', () => storage.saveNotesFromAllLayers(value));
      });
    }
    if (s.dxfVersion !== prev.dxfVersion) {
      const version = s.dxfVersion;
      writing = writing.then(async () => {
        await attempt('saveDxfVersion', () => storage.saveDxfVersion(version));
      });
    }
    if ((projectChanged || libraryChanged) && timer === null) {
      timer = setTimeout(write, AUTOSAVE_DELAY_MS);
    }
  });

  const flush = () => {
    if (timer !== null) clearTimeout(timer);
    return write();
  };
  return {
    flush,
    async dispose() {
      disposed = true;
      unsubscribe();
      await flush();
    },
  };
}
