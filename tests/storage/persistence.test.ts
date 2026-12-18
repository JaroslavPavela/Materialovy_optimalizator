import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerRoles } from '../../src/core/import/layers.ts';
import type { Sheet } from '../../src/core/model.ts';
import { PROJECT_FORMAT, type ProjectFile } from '../../src/core/project.ts';
import { resetAppStore, useAppStore } from '../../src/state/store.ts';
import type { ProjectStorage } from '../../src/storage/db.ts';
import {
  AUTOSAVE_DELAY_MS,
  initPersistence,
  MAX_RETRIES,
  RETRY_DELAY_MS,
} from '../../src/storage/persistence.ts';

/** Úložiště v paměti; počítá zápisy. */
function memoryStorage(project: unknown = null, library: unknown[] = [], roles: unknown = null) {
  const data = {
    project,
    library,
    roles,
    notesFromAll: null as unknown,
    dxfVersion: null as unknown,
    projectWrites: 0,
    libraryWrites: 0,
    rolesWrites: 0,
  };
  const storage: ProjectStorage = {
    loadLastProject: () => Promise.resolve(data.project),
    saveLastProject: (file: ProjectFile) => {
      data.project = JSON.parse(JSON.stringify(file));
      data.projectWrites++;
      return Promise.resolve();
    },
    loadSheetLibrary: () => Promise.resolve(data.library),
    saveSheetLibrary: (sheets: readonly Sheet[]) => {
      data.library = JSON.parse(JSON.stringify(sheets));
      data.libraryWrites++;
      return Promise.resolve();
    },
    loadLayerRoles: () => Promise.resolve(data.roles),
    loadNotesFromAllLayers: () => Promise.resolve(data.notesFromAll),
    loadDxfVersion: () => Promise.resolve(data.dxfVersion),
    saveDxfVersion: (v: string) => {
      data.dxfVersion = v;
      return Promise.resolve();
    },
    saveNotesFromAllLayers: (v: boolean) => {
      data.notesFromAll = v;
      return Promise.resolve();
    },
    saveLayerRoles: (r: LayerRoles) => {
      data.roles = JSON.parse(JSON.stringify([...r]));
      data.rolesWrites++;
      return Promise.resolve();
    },
  };
  return { storage, data };
}

const state = () => useAppStore.getState();

beforeEach(() => {
  resetAppStore();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('initPersistence', () => {
  it('změny se po prodlevě uloží jedním zápisem a projdou zpět do nového store', async () => {
    const { storage, data } = memoryStorage();
    const p = await initPersistence(storage, () => new Date('2026-10-12T00:00:00Z'));
    state().addPart();
    state().addPart();
    state().setParams({ spacing: 4 });
    expect(data.projectWrites).toBe(0);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    expect(data.projectWrites).toBe(1);
    expect(data.project).toMatchObject({
      format: PROJECT_FORMAT,
      savedAt: '2026-10-12T00:00:00.000Z',
    });
    const parts = state().parts;
    await p.dispose();

    resetAppStore();
    const again = await initPersistence(storage);
    expect(state().parts).toEqual(parts);
    expect(state().params.spacing).toBe(4);
    await again.dispose();
  });

  it('knihovna se ukládá zvlášť a načte se zpět', async () => {
    const { storage, data } = memoryStorage();
    const p = await initPersistence(storage);
    state().saveSheetToLibrary(state().sheets[0]!.id);
    await p.flush();
    expect(data.libraryWrites).toBe(1);
    expect(data.projectWrites).toBe(0);
    const library = state().sheetLibrary;
    await p.dispose();

    resetAppStore();
    await (await initPersistence(storage)).dispose();
    expect(state().sheetLibrary).toEqual(library);
  });

  it('změna výsledku ani průběhu se neukládá', async () => {
    const { storage, data } = memoryStorage();
    const p = await initPersistence(storage);
    state().setActiveSheet(2);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS * 2);
    expect(data.projectWrites).toBe(0);
    await p.dispose();
  });

  it('role hladin se ukládají zvlášť a načtou se zpět (neplatné položky se přeskočí)', async () => {
    const { storage, data } = memoryStorage(
      null,
      [],
      [
        ['OHYB', 'attach'],
        ['X', 'nesmysl'],
      ],
    );
    const p = await initPersistence(storage);
    expect([...state().layerRoles]).toEqual([['OHYB', 'attach']]);
    expect(data.rolesWrites).toBe(0);
    state().setLayerRoles(new Map([['DIRY', 'inner']]));
    // Bez prodlevy automatického ukládání.
    await vi.advanceTimersByTimeAsync(0);
    expect(data.rolesWrites).toBe(1);
    expect(data.projectWrites).toBe(0);
    expect(data.roles).toEqual([['DIRY', 'inner']]);
    await p.dispose();
  });

  it('volba „texty i z hladin obrysů" se uloží hned a načte zpět; jiná hodnota než true = vypnuto', async () => {
    const { storage, data } = memoryStorage();
    data.notesFromAll = true;
    const p = await initPersistence(storage);
    expect(state().notesFromAllLayers).toBe(true);
    await state().setNotesFromAllLayers(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(data.notesFromAll).toBe(false);
    expect(data.projectWrites).toBe(0);
    await p.dispose();
    resetAppStore();
    data.notesFromAll = 'ano';
    await (await initPersistence(storage)).dispose();
    expect(state().notesFromAllLayers).toBe(false);
  });

  it('verze DXF se uloží hned a načte zpět; neznámá hodnota = výchozí 2018', async () => {
    const { storage, data } = memoryStorage();
    data.dxfVersion = 'R12';
    const p = await initPersistence(storage);
    expect(state().dxfVersion).toBe('R12');
    state().setDxfVersion('2000');
    await vi.advanceTimersByTimeAsync(0);
    expect(data.dxfVersion).toBe('2000');
    await p.dispose();
    resetAppStore();
    data.dxfVersion = 'R14';
    await (await initPersistence(storage)).dispose();
    expect(state().dxfVersion).toBe('2018');
  });

  it('poškozená data v úložišti se přeskočí s varováním', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { storage } = memoryStorage({ format: 'nesmysl' }, [{ name: 'bez rozměrů' }]);
    const p = await initPersistence(storage);
    expect(warn).toHaveBeenCalledOnce();
    expect(state().sheets).toHaveLength(1);
    expect(state().sheetLibrary).toEqual([]);
    await p.dispose();
  });

  it('chyba zápisu nezastaví další ukládání', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { storage, data } = memoryStorage();
    let fail = true;
    const save = storage.saveLastProject;
    storage.saveLastProject = (f) => (fail ? Promise.reject(new Error('plno')) : save(f));
    const p = await initPersistence(storage);
    state().addPart();
    await p.flush();
    expect(warn).toHaveBeenCalledOnce();
    fail = false;
    state().addPart();
    await p.flush();
    expect(data.projectWrites).toBe(1);
    await p.dispose();
  });

  it('neúspěšný zápis se zopakuje sám, i když už žádná změna nepřijde', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { storage, data } = memoryStorage();
    let failures = 2;
    const save = storage.saveLastProject;
    storage.saveLastProject = (f) => (failures-- > 0 ? Promise.reject(new Error('plno')) : save(f));
    const p = await initPersistence(storage);
    expect(state().autosave).toBe('ready');
    state().addPart();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
    expect(state().autosave).toBe('error');
    state().setDxfVersion('R12');
    await vi.advanceTimersByTimeAsync(1);
    expect(state().autosave).toBe('error');
    expect(data.projectWrites).toBe(0);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(data.projectWrites).toBe(0);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(data.projectWrites).toBe(1);
    expect((data.project as ProjectFile).parts).toHaveLength(1);
    expect(state().autosave).toBe('ready');
    expect(warn).toHaveBeenCalledTimes(2);
    await p.dispose();
  });

  it('trvale nefunkční úložiště se nezkouší donekonečna', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { storage } = memoryStorage();
    storage.saveLastProject = () => Promise.reject(new Error('plno'));
    const p = await initPersistence(storage);
    state().addPart();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS + 20 * RETRY_DELAY_MS);
    expect(warn).toHaveBeenCalledTimes(MAX_RETRIES);
    expect(state().autosave).toBe('error');
    await p.dispose();
  });
});
