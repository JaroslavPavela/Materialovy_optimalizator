import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_NESTING_PARAMS, type Sheet } from '../../src/core/model.ts';
import { nest } from '../../src/core/nesting/nest.ts';
import { serializeProject } from '../../src/core/project.ts';
import {
  nextPartName,
  resetAppStore,
  setNestingClient,
  useAppStore,
} from '../../src/state/store.ts';
import { circle, dxf, ent, line, rectPoly } from '../core/import/dxf-builder.ts';
import { NestingAbortedError, type NestingClient } from '../../src/worker/client.ts';
import { createNestingService } from '../../src/worker/service.ts';

/** Klient bez workeru – počítá synchronně v testu. */
const syncClient: NestingClient = {
  nest: (input, onProgress) => {
    const outcome = nest(input);
    if (outcome.ok && onProgress)
      onProgress({ step: 1, totalSteps: 1, fraction: 1, best: outcome.result });
    return Promise.resolve(outcome);
  },
  stop: () => Promise.resolve(),
  importDrawing: (name, data, opts) => createNestingService().importDrawing(name, data, opts),
  writeDxf: (request) => createNestingService().writeDxf(request),
  abort: () => {},
  dispose: () => {},
};

const fixture = (name: string) => {
  const buf = readFileSync(new URL(`../fixtures/csv/${name}`, import.meta.url));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
};

const state = () => useAppStore.getState();

/** Testy nezávisí na výchozí tabuli a dílu aplikace (ty si uživatel může změnit). */
const TEST_SHEET: Sheet = {
  id: 'tabule-1',
  name: 'Test 2800 × 2070',
  width: 2800,
  height: 2070,
  stock: null,
  margin: 10,
  forbiddenZones: [],
};

/** Přidá díl 500 × 300 mm, 1 ks. */
const addPart = () => {
  state().addPart();
  const id = state().parts.at(-1)!.id;
  state().updatePart(id, { width: 500, height: 300, quantity: 1 });
};

beforeEach(() => {
  resetAppStore();
  setNestingClient(syncClient);
  state().loadProject({ parts: [], sheets: [TEST_SHEET], params: DEFAULT_NESTING_PARAMS });
});

describe('store', () => {
  const buffer = (text: string) => new TextEncoder().encode(text).buffer;
  const bad = { name: 'vadny.csv', data: buffer('a;b\n1;2\n') };
  const good = { name: 'dobry.csv', data: buffer('name;width;height;quantity\nNový;100;50;2') };
  const drawingFile = {
    name: 'deska.dxf',
    data: buffer(dxf({ entities: [rectPoly(0, 0, 100, 50)] })),
  };

  it('vadný CSV zachová zadání, výkres i platnost výsledku, s platným výkresem přidá jen výkres', async () => {
    addPart();
    await state().importFiles([drawingFile]);
    await state().calculate();
    const before = state();
    await state().importFiles([bad]);
    expect(state().parts).toBe(before.parts);
    expect(state().drawings).toBe(before.drawings);
    expect(state().resultInput?.parts).toBe(state().parts);
    expect(state().importReports[0]?.errors[0]).toMatch(/^Řádek 1: Nerozpoznaná hlavička/);
    await state().importFiles([bad, drawingFile]);
    expect(state().parts).toHaveLength(3);
    expect(state().drawings).toHaveLength(2);
    await state().importFiles([bad, good]);
    expect(state().parts).toMatchObject([{ name: 'Nový' }]);
    expect(state().drawings).toEqual([]);
  });

  it('číslo řádku je ve zprávě právě jednou i pro hlavičku a varování', async () => {
    await state().importCsv(
      'a.csv',
      buffer('name;width;height;quantity;foo\nA;x;30;1;\nB;200;30;20000;'),
    );
    const report = state().importReports[0]!;
    expect(report.errors).toEqual(['Řádek 2: šířka „x" není číslo.']);
    expect(report.warnings).toEqual([
      'Řádek 1: Neznámý sloupec „foo" se ignoruje.',
      'Řádek 3: neobvykle velký počet kusů (20000).',
    ]);
  });

  it.each(['smazání', 'úprava'])(
    'stejné kopie A a A-2 po změně role otvorů zachovají %s',
    async (action) => {
      const label = (x: number) =>
        ent('TEXT', [8, 'LABEL'], [10, x], [20, 5], [30, 0], [40, 4], [1, 'A']);
      const entities = [
        rectPoly(0, 0, 100, 50),
        rectPoly(120, 0, 100, 50),
        label(5),
        label(125),
        circle(160, 20, 5, [8, 'DIRY']),
      ];
      state().setDxfMode('multi');
      await state().importFiles([{ name: 'dily.dxf', data: buffer(dxf({ entities })) }]);
      const second = state().parts[1]!.id;
      if (action === 'smazání') state().removePart(second);
      else state().updatePart(second, { quantity: 7, material: 'Nerez' });
      for (const role of ['ignore', 'outer', 'ignore', 'outer'] as const) {
        await state().setLayerRole('DIRY', role);
        const expected =
          action === 'smazání'
            ? [[1, undefined]]
            : [
                [1, undefined],
                [7, 'Nerez'],
              ];
        expect(state().parts.map((p) => [p.quantity, p.material])).toEqual(expected);
        if (action === 'úprava') {
          expect(state().parts[1]?.id).toBe(second);
          expect(state().parts[1]?.shape?.holes).toHaveLength(role === 'outer' ? 1 : 0);
        }
      }
    },
  );

  it('opožděné CSV ani JSON nedopíší staré zadání po založení projektu nebo novějším importu', async () => {
    addPart();
    const json = serializeProject(state(), new Date());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = state().importFiles([
      {
        name: 'stare.csv',
        arrayBuffer: async () => {
          await gate;
          return good.data;
        },
      },
    ]);
    state().newProject();
    const oldProject = state().importProjectFile({
      name: 'stary.json',
      text: async () => {
        await gate;
        return json;
      },
    });
    const slow = state().importFiles([
      {
        name: 'pomale.csv',
        arrayBuffer: async () => {
          await gate;
          return fixture('utf8-bom.csv');
        },
      },
    ]);
    await state().importFiles([good]);
    release();
    await Promise.all([pending, oldProject, slow]);
    expect(state().parts).toMatchObject([{ name: 'Nový' }]);
    expect(state().importReports).toMatchObject([{ fileName: 'dobry.csv' }]);
    expect(state().projectReport).toBeNull();
  });

  it('opožděná náhrada nepřepíše novější výkres, nezávislé výkresy se oba přidají', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const csv = state().importFiles([
      {
        name: 'pomaly.csv',
        arrayBuffer: async () => {
          await gate;
          return good.data;
        },
      },
    ]);
    const dxf = state().importFiles([
      {
        name: 'pomaly.dxf',
        arrayBuffer: async () => {
          await gate;
          return drawingFile.data;
        },
      },
    ]);
    await state().importFiles([drawingFile]);
    release();
    await Promise.all([csv, dxf]);
    expect(state().parts.map((p) => p.name)).toEqual(['deska', 'pomaly']);
  });

  it('chyba čtení i přetažení neznámé přípony ponechá projekt beze změny', async () => {
    addPart();
    const before = state().parts;
    await state().importFiles([
      { name: 'chyba.csv', arrayBuffer: () => Promise.reject(new Error('nelze číst')) },
      { name: 'jiny.bin', arrayBuffer: () => Promise.resolve(good.data) },
    ]);
    expect(state().parts).toBe(before);
    expect(state().importReports.map((r) => r.errors)).toEqual([
      ['nelze číst'],
      ['Nepodporovaný typ souboru.'],
    ]);
    await state().importProjectFile({
      name: 'chyba.json',
      text: () => Promise.reject(new Error('nelze číst')),
    });
    expect(state().parts).toBe(before);
    expect(state().projectReport).toMatchObject({ ok: false, messages: ['nelze číst'] });
  });
  it('import CSV nahradí díly a zapíše hlášení', async () => {
    await state().importCsv('utf8-bom.csv', fixture('utf8-bom.csv'));
    expect(state().parts.length).toBeGreaterThan(0);
    expect(state().importReports).toEqual([
      expect.objectContaining({
        fileName: 'utf8-bom.csv',
        kind: 'csv',
        partCount: state().parts.length,
      }),
    ]);
  });

  it('chybný CSV vrátí chyby s čísly řádků', async () => {
    await state().importCsv('chyby.csv', fixture('chyby.csv'));
    const errors = state().importReports[0]!.errors;
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/^Řádek \d+: /);
  });

  it('úprava dílu: undefined smaže volitelné pole', () => {
    addPart();
    const id = state().parts[0]!.id;
    state().updatePart(id, { material: 'DTD', thickness: 18 });
    expect(state().parts[0]).toMatchObject({ material: 'DTD', thickness: 18 });
    state().updatePart(id, { material: undefined, thickness: undefined });
    expect(state().parts[0]).not.toHaveProperty('material');
    expect(state().parts[0]).not.toHaveProperty('thickness');
  });

  it('nový díl je kopie posledního s dalším číslem v názvu', () => {
    state().addPart();
    expect(state().parts[0]!.name).toBe('Díl 1');
    const first = state().parts[0]!.id;
    state().updatePart(first, {
      name: 'Bok 9',
      width: 720,
      height: 560,
      quantity: 3,
      rotation: 'locked',
      material: 'DTD',
      thickness: 18,
    });
    state().addPart();
    const [a, b] = state().parts;
    expect(b).toEqual({ ...a, id: b!.id, name: 'Bok 10' });
    expect(b!.id).not.toBe(a!.id);

    // Úprava kopie nemění originál.
    state().updatePart(b!.id, { width: 100 });
    expect(state().parts[0]!.width).toBe(720);
  });

  it('kopie dílu z DXF převezme i tvar', async () => {
    const drawing = new TextEncoder().encode(
      dxf({ entities: [rectPoly(0, 0, 100, 50), circle(50, 25, 10)] }),
    ).buffer as ArrayBuffer;
    await state().importFiles([{ name: 'deska.dxf', data: drawing }]);
    expect(state().parts[0]!.shape).toBeDefined();
    state().addPart();
    const [a, b] = state().parts;
    expect(b!.shape).toEqual(a!.shape);
    expect(b!.name).toBe(a!.name);
  });

  it.each([
    ['Díl 1', 'Díl 2'],
    ['Bok 9', 'Bok 10'],
    ['A007', 'A008'],
    ['X-099', 'X-100'],
    ['Police', 'Police'],
    ['12', '13'],
    ['Díl 99999999999999999999', 'Díl 100000000000000000000'],
    ['', ''],
  ])('název kopie: %j → %j', (name, next) => {
    expect(nextPartName(name)).toBe(next);
  });

  it('hromadná úprava a odebrání mění jen díly s danými ID', () => {
    addPart();
    addPart();
    addPart();
    const [a, b, c] = state().parts.map((p) => p.id);
    state().updatePart(c!, { material: 'Plech' });
    state().updateParts([a!, c!], { rotation: 'locked', thickness: 2 });
    expect(state().parts.map((p) => p.rotation)).toEqual(['locked', 'ortho', 'locked']);
    expect(state().parts[1]).not.toHaveProperty('thickness');
    expect(state().parts[2]).toMatchObject({ material: 'Plech', thickness: 2 });
    state().updateParts([a!, b!, c!], { material: undefined });
    expect(state().parts.some((p) => 'material' in p)).toBe(false);
    state().removeParts([a!, c!, 'neexistuje']);
    expect(state().parts.map((p) => p.id)).toEqual([b]);
  });

  it('zakázaná zóna se přidá, upraví a odebere', () => {
    const sheetId = state().sheets[0]!.id;
    state().addZone(sheetId);
    const zone = state().sheets[0]!.forbiddenZones[0]!;
    expect(zone.polygon).toHaveLength(4);
    state().removeZone(sheetId, zone.id);
    expect(state().sheets[0]!.forbiddenZones).toEqual([]);
  });

  it('výpočet uloží výsledek i vstup, ze kterého vznikl', async () => {
    addPart();
    addPart();
    await state().calculate();
    const s = state();
    expect(s.status).toBe('done');
    expect(s.result?.metrics.utilization).toBeGreaterThan(0);
    expect(s.resultInput?.parts).toBe(s.parts);
    expect(s.result?.metrics.placedCount).toBe(2);
  });

  it('neplatné zadání skončí chybou s výčtem problémů', async () => {
    addPart();
    state().updateSheet(state().sheets[0]!.id, { margin: 5000 });
    await state().calculate();
    expect(state().status).toBe('error');
    expect(state().issues.length).toBeGreaterThan(0);
    expect(state().result).toBeNull();
  });

  it('aktivní tabule se po novém výpočtu omezí na počet tabulí', async () => {
    addPart();
    state().setActiveSheet(5);
    await state().calculate();
    expect(state().activeSheet).toBe(0);
  });

  it('náhled: přehled všech tabulí a otevření jedné tabule z přehledu', () => {
    expect(state().planView).toBe('single');
    state().setPlanView('all');
    expect(state().planView).toBe('all');
    state().openSheet(3);
    expect(state().planView).toBe('single');
    expect(state().activeSheet).toBe(3);
  });

  it('načtení projektu nahradí zadání a smaže výsledek', async () => {
    addPart();
    await state().calculate();
    const sheets = [{ ...state().sheets[0]!, id: 'jina', name: 'Jiná' }];
    state().loadProject({ parts: [], sheets, params: { ...DEFAULT_NESTING_PARAMS, spacing: 3 } });
    const s = state();
    expect(s.parts).toEqual([]);
    expect(s.sheets).toBe(sheets);
    expect(s.params.spacing).toBe(3);
    expect(s.result).toBeNull();
    expect(s.status).toBe('idle');
  });

  it('import JSON: platný projekt se načte, neplatný zadání nezmění', () => {
    addPart();
    const text = serializeProject(state(), new Date());
    state().newProject();
    expect(state().parts).toEqual([]);
    state().importProjectJson('p.json', text);
    expect(state().parts).toHaveLength(1);
    expect(state().projectReport).toEqual({ fileName: 'p.json', ok: true, messages: [] });

    state().importProjectJson('spatny.json', '{"format":"jiny"}');
    expect(state().parts).toHaveLength(1);
    expect(state().projectReport?.ok).toBe(false);
  });

  it('knihovna formátů: uložení, přepsání podle názvu, přidání do projektu a odebrání', () => {
    const sheetId = state().sheets[0]!.id;
    state().saveSheetToLibrary(sheetId);
    expect(state().sheetLibrary).toHaveLength(1);
    const libId = state().sheetLibrary[0]!.id;
    expect(libId).not.toBe(sheetId);

    state().updateSheet(sheetId, { margin: 25 });
    state().saveSheetToLibrary(sheetId);
    expect(state().sheetLibrary).toHaveLength(1);
    expect(state().sheetLibrary[0]).toMatchObject({ id: libId, margin: 25 });

    state().newProject();
    expect(state().sheetLibrary).toHaveLength(1);
    state().addSheetFromLibrary(libId);
    expect(state().sheets).toHaveLength(2);
    expect(state().sheets[1]).toMatchObject({ margin: 25 });
    expect(new Set(state().sheets.map((s) => s.id)).size).toBe(2);

    state().removeFromLibrary(libId);
    expect(state().sheetLibrary).toEqual([]);
  });

  it('hladiny: změna role znovu načte výkres, ruční úpravy zůstanou, role platí i pro další výkres', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const plate = (x: number) =>
      enc(
        dxf({
          entities: [
            rectPoly(x, 0, 200, 100, [8, 'OBRYS']),
            line(x + 100, 0, x + 100, 100, [8, 'OHYB']),
          ],
        }),
      );
    await state().importFiles([{ name: 'deska.dxf', data: plate(0) }]);
    // Ohyb na hladině vnějšího obrysu je neuzavřená kontura – chyba, díl bez ohybu.
    expect(state().parts).toHaveLength(1);
    expect(state().parts[0]!.shape!.marks).toBeUndefined();
    expect(state().drawings).toHaveLength(1);
    expect(state().drawings[0]!.layers.map((l) => l.name)).toEqual(['OBRYS', 'OHYB']);
    expect(state().importReports[0]!.errors.length).toBeGreaterThan(0);

    await state().setLayerRole('OHYB', 'attach');
    expect(state().layerRoles.get('OHYB')).toBe('attach');
    expect(state().parts).toHaveLength(1);
    expect(state().parts[0]!.shape!.marks).toEqual([
      { layer: 'OHYB', segments: [{ a: { x: 100, y: 0 }, b: { x: 100, y: 100 }, bulge: 0 }] },
    ]);
    expect(state().importReports).toMatchObject([
      { fileName: 'deska.dxf', partCount: 1, errors: [] },
    ]);

    const id = state().parts[0]!.id;
    state().updatePart(id, { quantity: 4, material: 'Nerez' });
    await state().setLayerRole('OHYB', 'ignore');
    expect(state().parts).toHaveLength(1);
    expect(state().parts[0]).toMatchObject({ id, quantity: 4, material: 'Nerez' });
    expect(state().parts[0]!.shape!.marks).toBeUndefined();

    // Další výkres se načte rovnou se zapamatovanou rolí.
    await state().importFiles([{ name: 'druha.dxf', data: plate(500) }]);
    expect(state().parts).toHaveLength(2);
    expect(state().drawings).toHaveLength(2);

    // Výkres, jehož díly uživatel odebral, se znovu nenačte.
    state().removePart(id);
    await state().setLayerRole('OHYB', 'attach');
    expect(state().parts).toHaveLength(1);
    expect(state().parts[0]!.shape!.marks).toHaveLength(1);
    expect(state().importReports.map((r) => r.fileName)).toEqual(['druha.dxf']);

    // CSV seznam dílů nahradí – výkresy zmizí; stejně tak smazání dílů.
    await state().importCsv('utf8-bom.csv', fixture('utf8-bom.csv'));
    expect(state().drawings).toEqual([]);
    await state().importFiles([{ name: 'deska.dxf', data: plate(0) }]);
    state().clearParts();
    expect(state().drawings).toEqual([]);
  });

  it('hladiny: načtení projektu během nového načtení výkresu staré díly nevrátí; chyba workeru se nahlásí', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const data = enc(dxf({ entities: [rectPoly(0, 0, 200, 100, [8, 'OBRYS'])] }));
    await state().importFiles([{ name: 'deska.dxf', data }]);
    expect(state().parts).toHaveLength(1);

    // Pomalý worker: nové načtení čeká, než ho test pustí.
    let release: () => void = () => {};
    let fail = false;
    setNestingClient({
      ...syncClient,
      importDrawing: (name, d, opts) =>
        new Promise((resolve, reject) => {
          release = () =>
            fail
              ? reject(new Error('worker spadl'))
              : resolve(createNestingService().importDrawing(name, d, opts));
        }),
    });
    const pending = state().setLayerRole('OBRYS', 'outer');
    state().loadProject({ parts: [], sheets: [TEST_SHEET], params: DEFAULT_NESTING_PARAMS });
    release();
    await pending;
    expect(state().parts).toEqual([]);
    expect(state().drawings).toEqual([]);

    setNestingClient(syncClient);
    await state().importFiles([{ name: 'deska.dxf', data }]);
    setNestingClient({
      ...syncClient,
      importDrawing: () => Promise.reject(new Error('worker spadl')),
    });
    fail = true;
    await state().setLayerRole('OBRYS', 'outer');
    expect(state().importReports).toEqual([
      expect.objectContaining({
        fileName: 'deska.dxf',
        errors: ['Nové načtení výkresu selhalo: worker spadl'],
      }),
    ]);
    expect(state().parts).toHaveLength(1);
  });

  it('hladiny: změna role během importu – import nepřepíše nové načtení a dávku načte s novou rolí', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const plate = (x: number) =>
      enc(
        dxf({
          entities: [
            rectPoly(x, 0, 200, 100, [8, 'OBRYS']),
            line(x + 10, 50, x + 60, 50, [8, 'GRAVIR']),
          ],
        }),
      );
    await state().importFiles([{ name: 'a.dxf', data: plate(0) }]);
    // Pomalý import druhého výkresu; mezitím uživatel změní roli hladiny.
    let release: () => void = () => {};
    let slow = true;
    setNestingClient({
      ...syncClient,
      importDrawing: (name, d, opts) =>
        name === 'b.dxf' && slow
          ? new Promise((resolve) => {
              slow = false;
              release = () => resolve(createNestingService().importDrawing(name, d, opts));
            })
          : syncClient.importDrawing(name, d, opts),
    });
    const importing = state().importFiles([{ name: 'b.dxf', data: plate(500) }]);
    await state().setLayerRole('GRAVIR', 'attach');
    expect(state().parts).toHaveLength(1);
    expect(state().parts[0]!.shape!.marks).toHaveLength(1);
    release();
    await importing;
    expect(state().parts).toHaveLength(2);
    expect(state().drawings).toHaveLength(2);
    expect(state().parts.map((p) => p.shape!.marks?.length)).toEqual([1, 1]);
  });

  it('poznámky: volba „texty i z hladin obrysů" znovu načte výkres', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const data = enc(
      dxf({
        entities: [
          rectPoly(0, 0, 200, 100, [8, 'OBRYS']),
          ent('TEXT', [8, 'OBRYS'], [10, 20], [20, 20], [30, 0], [40, 5], [1, 'POZN']),
        ],
      }),
    );
    await state().importFiles([{ name: 'deska.dxf', data }]);
    expect(state().parts[0]!.shape!.notes).toBeUndefined();
    expect(state().drawings[0]!.layers).toEqual([{ name: 'OBRYS', segments: 4, texts: 1 }]);
    await state().setNotesFromAllLayers(true);
    expect(state().notesFromAllLayers).toBe(true);
    expect(state().parts[0]!.shape!.notes!.map((n) => n.text)).toEqual(['POZN']);
    // Bez nového načtení (z úložiště při startu).
    await state().setNotesFromAllLayers(false, false);
    expect(state().parts[0]!.shape!.notes).toHaveLength(1);
  });

  it('export DXF ve zvolené verzi: výchozí 2018 (worker), 2000 a R12; jedna skupina i všechny', async () => {
    addPart();
    addPart();
    await state().calculate();
    const groups = [{ indices: [0] }];
    expect(state().dxfVersion).toBe('2018');
    const header = (t: string) => /\$ACADVER\s*\r?\n\s*1\s*\r?\n(\w+)/.exec(t)?.[1];
    const [f2018] = await state().exportDxf('plan', groups, 0);
    expect(f2018!.name).toBe('plan-tabule-01.dxf');
    expect(header(f2018!.content)).toBe('AC1032');
    state().setDxfVersion('2000');
    expect(header((await state().exportDxf('plan', groups))[0]!.content)).toBe('AC1015');
    state().setDxfVersion('R12');
    expect(header((await state().exportDxf('plan', groups))[0]!.content)).toBe('AC1009');
    // Zrušený export (ukončený worker) se tiše zahodí.
    state().setDxfVersion('2018');
    setNestingClient({ ...syncClient, writeDxf: () => Promise.reject(new NestingAbortedError()) });
    expect(await state().exportDxf('plan', groups)).toEqual([]);
    setNestingClient(syncClient);
    resetAppStore();
    expect(await state().exportDxf('plan', groups)).toEqual([]);
  });

  it('import DXF: díly se přidají, režim více dílů, dávka CSV + DXF, hlášení po souborech', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const plate = enc(
      dxf({ entities: [rectPoly(0, 0, 200, 100), circle(50, 50, 10), rectPoly(300, 0, 40, 40)] }),
    );
    addPart();
    await state().importFiles([{ name: 'plech.DXF', data: plate }]);
    expect(state().parts).toHaveLength(2);
    const dxfPart = state().parts[1]!;
    expect(dxfPart).toMatchObject({ name: 'plech', width: 200, height: 100 });
    expect(dxfPart.shape!.holes).toHaveLength(1);
    expect(state().importReports[0]).toMatchObject({ kind: 'dxf', partCount: 1 });
    expect(state().importReports[0]!.warnings.join()).toMatch(/Mimo hlavní obrys/);

    state().setDxfMode('multi');
    await state().importFiles([
      { name: 'utf8-bom.csv', data: fixture('utf8-bom.csv') },
      { name: 'plech.dxf', data: plate },
    ]);
    const names = state().parts.map((p) => p.name);
    expect(names.slice(-2)).toEqual(['plech-1', 'plech-2']);
    expect(state().parts.filter((p) => p.shape)).toHaveLength(2);
    expect(state().importReports.map((r) => r.kind)).toEqual(['csv', 'dxf']);
    expect(new Set(state().parts.map((p) => p.id)).size).toBe(state().parts.length);
  });

  it('import DWG: díly se přidají, hlášení s druhem dwg', async () => {
    const buf = readFileSync(new URL('../fixtures/dwg/vice-dilu-ac1027.dwg', import.meta.url));
    const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    state().setDxfMode('multi');
    await state().importFiles([{ name: 'vice-dilu.DWG', data }]);
    expect(state().parts.map((p) => p.name)).toEqual([
      'vice-dilu-1',
      'vice-dilu-2',
      'vice-dilu-3',
      'vice-dilu-4',
    ]);
    expect(state().parts.every((p) => p.shape)).toBe(true);
    expect(state().importReports).toMatchObject([{ kind: 'dwg', partCount: 4, errors: [] }]);
  });

  it('výpočet s díly z DXF projde validací a umístí je', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    await state().importFiles([
      {
        name: 'd.dxf',
        data: enc(dxf({ entities: [rectPoly(5, 5, 300, 200), circle(100, 100, 30)] })),
      },
    ]);
    state().updatePart(state().parts[0]!.id, { quantity: 4 });
    await state().calculate();
    expect(state().status).toBe('done');
    expect(state().result?.metrics.placedCount).toBe(4);
  });

  it('zbytky z výsledku se uloží jako tabule a při dalším výpočtu se použijí přednostně', async () => {
    addPart();
    await state().calculate();
    expect(state().saveRemnants()).toBe(1);
    const remnant = state().sheets[1]!;
    expect(remnant).toMatchObject({ remnant: true, stock: 1, margin: 0 });
    await state().calculate();
    expect(state().result!.layouts[0]!.sheetId).toBe(remnant.id);
  });

  it('zbytky se pro jeden výsledek uloží jen jednou; použité zbytkové tabule ubydou ze skladu', async () => {
    addPart();
    await state().calculate();
    expect(state().saveRemnants()).toBe(1);
    expect(state().saveRemnants()).toBe(0);
    expect(state().sheets).toHaveLength(2);
    await state().calculate();
    // Druhý výpočet použil zbytek (sklad 1) – po uložení nových zbytků zmizí.
    const usedId = state().result!.layouts[0]!.sheetId;
    expect(state().sheets.find((s) => s.id === usedId)?.remnant).toBe(true);
    state().saveRemnants();
    expect(state().sheets.some((s) => s.id === usedId)).toBe(false);
  });

  it('zbytky nejdou uložit za běhu výpočtu a průběžné plány téhož běhu je nezdvojí', async () => {
    addPart();
    let finish: () => void = () => {};
    let progress: () => void = () => {};
    setNestingClient({
      ...syncClient,
      nest: (input, onProgress) =>
        new Promise((resolve) => {
          const outcome = nest(input);
          if (!outcome.ok) throw new Error('neplatný vstup');
          // Každý průběžný plán je nový objekt, jako po přenosu z workeru.
          progress = () =>
            onProgress?.({ step: 1, totalSteps: 2, fraction: 0.5, best: { ...outcome.result } });
          finish = () => resolve(outcome);
        }),
    });
    const running = state().calculate();
    progress();
    expect(state().result).not.toBeNull();
    expect(state().saveRemnants()).toBe(0);
    expect(state().sheets).toHaveLength(1);
    finish();
    await running;
    expect(state().saveRemnants()).toBe(1);
    expect(state().saveRemnants()).toBe(0);
    expect(state().sheets).toHaveLength(2);
  });

  it('průběh a výsledek zrušeného výpočtu se do nově načteného projektu nezapíšou', async () => {
    addPart();
    let progress: () => void = () => {};
    let finish: () => void = () => {};
    setNestingClient({
      ...syncClient,
      nest: (input, onProgress) =>
        new Promise((resolve) => {
          const outcome = nest(input);
          if (!outcome.ok) throw new Error('neplatný vstup');
          progress = () =>
            onProgress?.({ step: 1, totalSteps: 2, fraction: 0.5, best: outcome.result });
          finish = () => resolve(outcome);
        }),
    });
    const running = state().calculate();
    state().loadProject({ parts: [], sheets: [TEST_SHEET], params: DEFAULT_NESTING_PARAMS });
    progress();
    expect(state().result).toBeNull();
    expect(state().progress).toBeNull();
    finish();
    await running;
    expect(state()).toMatchObject({ status: 'idle', result: null, resultInput: null });
  });

  it('import: výkres před CSV v dávce zůstane, selhání jednoho výkresu nezahodí ostatní', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const plate = enc(dxf({ entities: [rectPoly(0, 0, 200, 100)] }));
    addPart();
    await state().importFiles([
      { name: 'plech.dxf', data: plate },
      { name: 'utf8-bom.csv', data: fixture('utf8-bom.csv') },
    ]);
    // CSV nahradil ručně přidaný díl, výkres ze stejné dávky se přidal za něj.
    expect(state().parts.at(-1)).toMatchObject({ name: 'plech' });
    expect(state().parts.filter((p) => p.shape)).toHaveLength(1);
    expect(state().parts.some((p) => p.id.startsWith('dil-'))).toBe(false);
    expect(state().drawings.map((d) => d.fileName)).toEqual(['plech.dxf']);
    expect(state().importReports.map((r) => r.kind)).toEqual(['csv', 'dxf']);

    setNestingClient({
      ...syncClient,
      importDrawing: (name, d, opts) =>
        name === 'vadny.dxf'
          ? Promise.reject(new Error('worker spadl'))
          : syncClient.importDrawing(name, d, opts),
    });
    const before = state().parts.length;
    await state().importFiles([
      { name: 'vadny.dxf', data: plate },
      { name: 'dobry.dxf', data: plate },
    ]);
    expect(state().parts).toHaveLength(before + 1);
    expect(state().importReports).toMatchObject([
      { fileName: 'vadny.dxf', partCount: 0, errors: ['Načtení výkresu selhalo: worker spadl'] },
      { fileName: 'dobry.dxf', partCount: 1, errors: [] },
    ]);
  });

  it('import rozběhnutý před načtením jiného projektu se do něj nepřidá', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const plate = enc(dxf({ entities: [rectPoly(0, 0, 200, 100)] }));
    let release: () => void = () => {};
    setNestingClient({
      ...syncClient,
      importDrawing: (name, d, opts) =>
        new Promise((resolve) => {
          release = () => resolve(createNestingService().importDrawing(name, d, opts));
        }),
    });
    const pending = state().importFiles([{ name: 'plech.dxf', data: plate }]);
    state().loadProject({ parts: [], sheets: [TEST_SHEET], params: DEFAULT_NESTING_PARAMS });
    release();
    await pending;
    expect(state()).toMatchObject({ parts: [], drawings: [], importReports: [] });

    // Worker ukončený zrušením výpočtu: import skončí tiše, bez chyby.
    setNestingClient({
      ...syncClient,
      importDrawing: () => Promise.reject(new NestingAbortedError()),
    });
    await expect(
      state().importFiles([{ name: 'plech.dxf', data: plate }]),
    ).resolves.toBeUndefined();
    expect(state()).toMatchObject({ parts: [], importReports: [] });
  });

  it('nové načtení výkresů zachová hlášení CSV; výkres bez dílů v zadání se uvolní', async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    state().setDxfMode('multi');
    await state().importFiles([
      { name: 'utf8-bom.csv', data: fixture('utf8-bom.csv') },
      {
        name: 'dva.dxf',
        data: enc(
          dxf({
            entities: [rectPoly(0, 0, 200, 100, [8, 'A']), rectPoly(300, 0, 50, 50, [8, 'A'])],
          }),
        ),
      },
    ]);
    await state().setLayerRole('A', 'outer');
    expect(state().importReports.map((r) => r.kind)).toEqual(['csv', 'dxf']);

    const fromDrawing = state().parts.filter((p) => p.shape);
    expect(fromDrawing).toHaveLength(2);
    state().removePart(fromDrawing[0]!.id);
    expect(state().drawings).toHaveLength(1);
    state().removeParts([fromDrawing[1]!.id]);
    expect(state().drawings).toEqual([]);
  });
});
