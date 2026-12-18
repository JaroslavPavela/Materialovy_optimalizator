import { describe, expect, it } from 'vitest';
import { writeSheetDxfModern } from '../../../src/core/export/dxf-acad.ts';
import { writeSheetDxf } from '../../../src/core/export/dxf-writer.ts';
import { readDxf } from '../../../src/core/import/dxf.ts';
import { partsFromDxf } from '../../../src/core/import/dxf-parts.ts';
import { DEFAULT_NESTING_PARAMS, type Sheet } from '../../../src/core/model.ts';
import { nest } from '../../../src/core/nesting/nest.ts';
import { circle, dxf, ent, line, lwpoly, rectPoly, type G } from './dxf-builder.ts';

const multi = (entities: G[][]) =>
  partsFromDxf('dily.dxf', dxf({ entities }), {
    mode: 'multi',
    rotation: 'locked',
    layerRoles: new Map([
      ['GRAVIR', 'attach'],
      ['DIRY', 'inner'],
      ['SKRYTE', 'ignore'],
    ]),
  });

describe('gravírování u zářezu', () => {
  const shape = lwpoly([
    [0, 0],
    [100, 0],
    [100, 100],
    [40, 100],
    [40, 75],
    [35, 50],
    [25, 50],
    [20, 75],
    [20, 100],
    [0, 100],
  ]);
  const mark = (y: number) => line(5, y, 95, y, [8, 'GRAVIR']);

  it.each([74, 75, 76])(
    'úsečku mimo díl včetně průchodu přes oba vrcholy vynechá (y = %i)',
    (y) => {
      const r = multi([shape, mark(y)]);
      expect(r.parts).toHaveLength(1);
      expect(r.parts[0]!.shape?.marks ?? []).toEqual([]);
      expect(r.warnings.join(' ')).toContain('GRAVIR');
    },
  );

  it('ani rámeček textu se nesmí protáhnout ven přes vrcholy', () => {
    const notch = lwpoly([
      [0, 0],
      [100, 0],
      [100, 100],
      [45, 100],
      [40, 85],
      [40, 75],
      [35, 50],
      [25, 50],
      [20, 75],
      [20, 85],
      [15, 100],
      [0, 100],
    ]);
    const label = ent('TEXT', [8, 'GRAVIR'], [10, 5], [20, 75], [40, 10], [1, 'ABCDEFGHIJKLMNO']);
    const r = multi([notch, label]);
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]!.shape?.notes ?? []).toEqual([]);
    expect(r.warnings.join(' ')).toContain('GRAVIR');
  });

  it('ponechá úsečku s dotykem podél dna zářezu', () => {
    const r = multi([shape, mark(50)]);
    expect(r.parts[0]?.shape?.marks?.[0]?.segments).toHaveLength(1);
  });

  it('po vložení druhého dílu do zářezu žádná verze DXF neobsahuje cizí značku', () => {
    const { parts } = multi([shape, mark(75), rectPoly(120, 0, 10, 35)]);
    const sheet: Sheet = {
      id: 's',
      name: 'S',
      width: 100,
      height: 100,
      margin: 0,
      stock: 1,
      forbiddenZones: [],
    };
    const out = nest({
      parts,
      sheets: [sheet],
      params: { ...DEFAULT_NESTING_PARAMS, mode: 'shape', spacing: 2, timeLimitMs: 1000 },
    });
    if (!out.ok) throw new Error(JSON.stringify(out.issues));
    const layout = out.result.layouts[0]!;
    expect(layout.placements).toHaveLength(2);
    for (const text of [
      writeSheetDxf(sheet, layout, parts),
      writeSheetDxfModern(sheet, layout, parts, '2000'),
      writeSheetDxfModern(sheet, layout, parts, '2018'),
    ]) {
      const read = readDxf(text);
      expect(read.ok).toBe(true);
      expect(read.segments.filter((s) => s.layer === 'DIL').length).toBeGreaterThanOrEqual(14);
      expect(read.segments.filter((s) => s.layer === 'GRAVIR')).toEqual([]);
    }
  });
});

describe('poškozená LWPOLYLINE', () => {
  function broken(layer: string, invalid?: number) {
    const poly = rectPoly(10, 20, 20, 30, [8, layer]);
    const secondY = poly.findIndex(([code]) => code === 20) + 2;
    if (invalid === undefined) poly.splice(secondY, 1);
    else poly[secondY] = [20, invalid];
    return poly;
  }

  it.each([undefined, NaN, Infinity])(
    'nepoužije nulové Y místo vadného vrcholu %s, zachová souseda',
    (bad) => {
      const r = multi([broken('DIL', bad), rectPoly(200, 20, 70, 30)]);
      expect(r.errors.join(' ')).toMatch(/vrchol/);
      expect(r.parts).toMatchObject([{ width: 70, height: 30 }]);
    },
  );

  it('vyřadí i díl s poškozeným otvorem, ale ignorovaná hladina jej neovlivní', () => {
    const plate = rectPoly(0, 0, 100, 100);
    expect(multi([plate, broken('DIRY')]).parts).toEqual([]);
    expect(multi([plate, broken('SKRYTE')]).parts).toHaveLength(1);
  });

  it('chybějící X ani dvě Y po sobě nejsou platný vrchol', () => {
    const poly = rectPoly(10, 20, 100, 50);
    poly.splice(poly.findIndex(([c]) => c === 10) + 2, 1);
    const r = multi([poly]);
    expect(r.errors.join(' ')).toMatch(/LWPOLYLINE.*DIL.*vrchol/);
    expect(r.parts).toEqual([]);
  });

  it('bez jediného úplného bodu nelze vyloučit chybějící otvor, hladinu lze vypnout', () => {
    const plate = rectPoly(0, 0, 100, 100);
    const bad = rectPoly(10, 20, 10, 10, [8, 'DIRY']).filter(([c]) => c !== 20);
    const r = multi([plate, bad]);
    expect(r.parts).toEqual([]);
    expect(r.errors.join(' ')).toContain('Polohu vadné křivky');
    expect(r.layers.map((l) => l.name)).toContain('DIRY');
    const ignored = partsFromDxf('d.dxf', dxf({ entities: [plate, bad] }), {
      layerRoles: new Map([['DIRY', 'ignore']]),
    });
    expect(ignored.parts).toHaveLength(1);
  });
});

describe('vnitřní obrysy přesahující materiál', () => {
  it('dvě dlouhé hrany vnitřního obrysu mohou přeříznout desku i při všech vrcholech mimo ni', () => {
    const frame = lwpoly(
      [
        [-20, -20],
        [120, -20],
        [120, 120],
        [55, 120],
        [55, -10],
        [45, -10],
        [45, 120],
        [-20, 120],
      ],
      [8, 'DIRY'],
    );
    const r = multi([rectPoly(0, 0, 100, 100), frame]);
    expect(r.parts).toEqual([]);
    expect(r.errors.join(' ')).toContain('přesahuje');
  });
  it('otvor vyčnívající do zářezu vyřadí také sousední díl v zářezu', () => {
    const u = lwpoly([
      [0, 0],
      [100, 0],
      [100, 100],
      [60, 100],
      [60, 20],
      [40, 20],
      [40, 100],
      [0, 100],
    ]);
    const r = multi([u, rectPoly(43, 30, 14, 50), rectPoly(30, 40, 20, 20, [8, 'DIRY'])]);
    expect(r.parts).toEqual([]);
    expect(r.errors.filter((e) => e.includes('přesahuje'))).toHaveLength(2);
  });
  it('vyřadí oba zasažené díly, třetí zůstane', () => {
    const r = multi([
      rectPoly(0, 0, 100, 100),
      rectPoly(110, 0, 100, 100),
      circle(105, 50, 20, [8, 'DIRY']),
      rectPoly(300, 0, 50, 50),
    ]);
    expect(r.parts).toMatchObject([{ width: 50 }]);
    expect(r.errors.filter((e) => e.includes('přesahuje'))).toHaveLength(2);
  });
  it('otvor Ø6 na hraně velkého dílu není mimo materiál', () => {
    const r = multi([rectPoly(0, 0, 1000, 1000), circle(1000, 500, 3, [8, 'DIRY'])]);
    expect(r.parts).toEqual([]);
    expect(r.errors.join(' ')).toContain('přesahuje');
  });
  it('otvor zcela mimo a rámeček kolem desky se ignorují', () => {
    const r = multi([
      rectPoly(0, 0, 100, 100),
      circle(110, 50, 3, [8, 'DIRY']),
      rectPoly(-30, -30, 180, 180, [8, 'DIRY']),
    ]);
    expect(r.parts).toHaveLength(1);
    expect(r.errors).toEqual([]);
  });
});
