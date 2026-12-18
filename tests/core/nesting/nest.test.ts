import { describe, expect, it } from 'vitest';
import { DEFAULT_NESTING_PARAMS, type NestingInput } from '../../../src/core/model.ts';
import { nestRects } from '../../../src/core/nesting/maxrects.ts';
import { parseProject, serializeProject } from '../../../src/core/project.ts';
import { createNestingService } from '../../../src/worker/service.ts';
import { nest, nestSteps, rectResultToNesting } from '../../../src/core/nesting/nest.ts';
import { rectInvariantViolations, shapeInvariantViolations } from './invariants.ts';

const input: NestingInput = {
  parts: [
    { id: 'a', name: 'A', width: 300, height: 200, quantity: 7, rotation: 'ortho' },
    { id: 'b', name: 'B', width: 450, height: 120, quantity: 5, rotation: 'locked' },
  ],
  sheets: [
    { id: 's', name: 'S', width: 1200, height: 800, stock: null, margin: 5, forbiddenZones: [] },
  ],
  params: { ...DEFAULT_NESTING_PARAMS, spacing: 4 },
};

describe('nestSteps', () => {
  it.each([45, 60, 180, 360])(
    'krok %i° platí v průběhu, při zastavení i v konečném plánu',
    async (freeRotationStep) => {
      const job: NestingInput = {
        parts: [{ ...input.parts[0]!, width: 100, height: 50, rotation: 'free', quantity: 1 }],
        sheets: [{ ...input.sheets[0]!, width: 50, height: 100, margin: 0, stock: 1 }],
        params: { ...input.params, spacing: 0, mode: 'shape', freeRotationStep },
      };
      const expected = freeRotationStep === 45 ? [90] : [];
      const steps = nestSteps(job);
      let next = steps.next();
      expect(next.done).toBe(false);
      while (!next.done) {
        expect(next.value.best.layouts.flatMap((l) => l.placements.map((p) => p.rotation))).toEqual(
          expected,
        );
        next = steps.next();
      }
      if (!next.value.ok) throw new Error(JSON.stringify(next.value.issues));
      expect(next.value.result.metrics.placedCount).toBe(expected.length);
      expect(next.value.result.layouts.flatMap((l) => l.placements.map((p) => p.rotation))).toEqual(
        expected,
      );
      const service = createNestingService(async () => {});
      const stopped = await service.nest(job, () => service.stop());
      expect(stopped).toMatchObject({
        ok: true,
        stopped: true,
        result: { metrics: { placedCount: expected.length } },
      });
    },
  );

  it.each([
    [15, 15, 80, false],
    [5, 5, 80, false],
    [15, 15, 20, false],
    [88, 88, 10, true],
  ] as const)(
    'druhý otvor z JSON (%i, %i, %i) smí do výpočtu pouze bez průniku',
    (x, y, size, valid) => {
      const box = (x: number, y: number, n: number) => [
        { x, y, bulge: 0 },
        { x: x + n, y, bulge: 0 },
        { x: x + n, y: y + n, bulge: 0 },
        { x, y: y + n, bulge: 0 },
      ];
      const shape = {
        outer: box(0, 0, 100),
        holes: [box(5, 5, 80).reverse(), box(x, y, size).reverse()],
      };
      const job = {
        ...input,
        parts: [{ ...input.parts[0]!, width: 100, height: 100, quantity: 1, shape }],
      };
      const parsed = parseProject(serializeProject(job, new Date()));
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
      const first = nestSteps(parsed.project).next();
      expect(first.done).toBe(!valid);
      if (!valid)
        expect(first.value).toMatchObject({
          ok: false,
          issues: [{ message: expect.stringContaining('překrývají') }],
        });
    },
  );

  it('hlásí 16 kroků a výsledek je stejný jako nestRects s metrikami', () => {
    const steps = nestSteps(input);
    const progress = [];
    let next = steps.next();
    while (!next.done) {
      progress.push(next.value);
      next = steps.next();
    }
    expect(progress.map((p) => p.step)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    expect(progress.every((p) => p.totalSteps === 16)).toBe(true);
    const outcome = next.value;
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.stopped).toBe(false);
    expect(outcome.result).toEqual(rectResultToNesting(input, nestRects(input)));
    expect(progress[15]!.best).toEqual(outcome.result);
    expect(rectInvariantViolations(input, outcome.result)).toEqual([]);
    expect(outcome.result.metrics.utilization).toBeGreaterThan(0);
  });

  it('nejlepší dosavadní výsledek se mezi kroky nezhoršuje (méně neumístěných, menší plocha)', () => {
    let prevSheets = Infinity;
    for (const p of { [Symbol.iterator]: () => nestSteps(input) }) {
      const used = p.best.layouts.length;
      expect(used).toBeLessThanOrEqual(prevSheets);
      prevSheets = used;
    }
  });

  it('neplatný vstup vrátí chyby bez výpočtu', () => {
    const bad = { ...input, sheets: [] };
    const steps = nestSteps(bad);
    const first = steps.next();
    expect(first.done).toBe(true);
    expect(first.value).toEqual({
      ok: false,
      issues: [{ field: 'sheets', message: 'Není zadána žádná tabule.' }],
    });
  });

  it('nest() = celý generátor', () => {
    const r = nest(input);
    expect(r.ok && r.result.metrics.placedCount).toBe(12);
  });
});

describe('tvarový režim', () => {
  const lPart = {
    id: 'l',
    name: 'L',
    width: 100,
    height: 100,
    quantity: 2,
    rotation: 'ortho' as const,
    shape: {
      outer: [
        { x: 0, y: 0, bulge: 0 },
        { x: 100, y: 0, bulge: 0 },
        { x: 100, y: 30, bulge: 0 },
        { x: 30, y: 30, bulge: 0 },
        { x: 30, y: 100, bulge: 0 },
        { x: 0, y: 100, bulge: 0 },
      ],
      holes: [],
    },
  };
  const shapeInput: NestingInput = {
    parts: [lPart],
    sheets: [
      { id: 's', name: 'S', width: 170, height: 150, stock: null, margin: 0, forbiddenZones: [] },
    ],
    params: { ...DEFAULT_NESTING_PARAMS, spacing: 0, mode: 'shape' },
  };

  it('zaklesnuté tvary L: tvarově 1 tabule, přes obalové obdélníky 2', () => {
    const shape = nest(shapeInput, { ga: { maxGenerations: 3, populationSize: 4 } });
    const rect = nest({ ...shapeInput, params: { ...shapeInput.params, mode: 'rect' } });
    if (!shape.ok || !rect.ok) throw new Error('výpočet selhal');
    expect(rect.result.layouts).toHaveLength(2);
    expect(shape.result.layouts).toHaveLength(1);
    expect(shapeInvariantViolations(shapeInput, shape.result)).toEqual([]);
  });

  it('obdélníky, pak optimalizátor; průběh neklesá a nepřekročí 1; nikdy horší než obdélníkový režim', () => {
    const shapeMode = { ...input, params: { ...input.params, mode: 'shape' as const } };
    // Pevné hodiny: žádné tiky ani časový limit – počet kroků je dán generacemi.
    const steps = nestSteps(shapeMode, {
      now: () => 0,
      ga: { maxGenerations: 2, populationSize: 4 },
    });
    const fractions: number[] = [];
    let next = steps.next();
    while (!next.done) {
      fractions.push(next.value.fraction);
      next = steps.next();
    }
    // 16 kombinací MaxRects + 4 jedinci počáteční populace + 2 generace po 3 potomcích.
    expect(fractions).toHaveLength(16 + 4 + 2 * 3);
    expect(fractions.every((f, i) => f >= (fractions[i - 1] ?? 0) && f <= 1)).toBe(true);
    const rect = nest(input);
    if (!next.value.ok || !rect.ok) throw new Error('výpočet selhal');
    expect(next.value.result.metrics.utilization).toBeGreaterThanOrEqual(
      rect.result.metrics.utilization - 1e-12,
    );
    expect(shapeInvariantViolations(shapeMode, next.value.result)).toEqual([]);
  });

  it('časový limit ukončí optimalizátor', () => {
    let t = 0;
    const shapeMode = {
      ...input,
      params: { ...input.params, mode: 'shape' as const, timeLimitMs: 5 },
    };
    const steps = nestSteps(shapeMode, { now: () => (t += 1) });
    let n = 0;
    let next = steps.next();
    while (!next.done) {
      n++;
      next = steps.next();
    }
    expect(next.value.ok).toBe(true);
    expect(n).toBeLessThan(16 + 10);
  });

  it('limit vyprší uprostřed výchozího jedince: tiky během skládání, průběh ≤ 99 %, výsledek tvarový', () => {
    let t = 0;
    // Každé čtení hodin posune čas o 100 ms – limit 5 ms vyprší hned po obdélnících.
    const steps = nestSteps(
      { ...shapeInput, params: { ...shapeInput.params, timeLimitMs: 5 } },
      { now: () => (t += 100) },
    );
    const fractions: number[] = [];
    let next = steps.next();
    while (!next.done) {
      fractions.push(next.value.fraction);
      next = steps.next();
    }
    // Po 16 krocích MaxRects přišly tiky uprostřed skládání (vyhodnocení nehotové).
    expect(fractions.length).toBeGreaterThan(16 + 1);
    expect(fractions.every((f) => f <= 0.99)).toBe(true);
    if (!next.value.ok) throw new Error('výpočet selhal');
    // Výchozí jedinec doběhl i přes vypršený limit: L do sebe zapadnou na 1 tabuli.
    expect(next.value.result.layouts).toHaveLength(1);
    expect(shapeInvariantViolations(shapeInput, next.value.result)).toEqual([]);
  });
});
