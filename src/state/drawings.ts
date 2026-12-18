import type { DxfPartMode } from '../core/import/dxf-parts.ts';
import { matchCopies, type DrawingLayer } from '../core/import/layers.ts';
import type { Part } from '../core/model.ts';

/** Díl z posledního importu výkresu a jeho poloha ve výkresu (klíč spárování). */
export interface ImportedPart {
  /** Díl tak, jak ho vrátil import (s ID v seznamu dílů). */
  readonly part: Part;
  readonly origin: string;
}

/** Pole dílu, která uživatel může v tabulce změnit a která nové načtení nepřepíše. */
const EDITABLE = ['name', 'quantity', 'rotation', 'material', 'thickness'] as const;
type Editable = (typeof EDITABLE)[number];

/** Ruční úpravy dílu: změněná pole (hodnota `undefined` = pole smazané). */
export type PartEdits = { readonly [K in Editable]?: Part[K] | undefined };

/**
 * Co si výkres pamatuje o dílech, které v posledním importu nejsou: díl
 * odebraný uživatelem (`removed`) se nevrátí, díl, který zmizel kvůli roli
 * hladiny, se po návratu obnoví i s ručními úpravami.
 */
export type PartMemory = ReadonlyMap<string, PartEdits | 'removed'>;

/**
 * Načtený výkres DXF/DWG, který zůstává v paměti, aby se po změně rolí hladin
 * dal načíst znovu bez nového nahrání souboru. Neukládá se do projektu.
 */
export interface LoadedDrawing {
  readonly fileName: string;
  readonly data: ArrayBuffer;
  readonly kind: 'dxf' | 'dwg';
  /** Režim, ve kterém byl výkres načten (při novém načtení se nemění). */
  readonly mode: DxfPartMode;
  readonly layers: readonly DrawingLayer[];
  /** Díly posledního importu – podle nich se poznají ruční úpravy. */
  readonly imported: readonly ImportedPart[];
  readonly memory: PartMemory;
}

/** Je výkres ještě v zadání? Výkres bez dílů zůstává (role hladin ho mohou opravit). */
export function drawingInUse(drawing: LoadedDrawing, parts: readonly Part[]): boolean {
  if (drawing.imported.length === 0) return true;
  const ids = new Set(drawing.imported.map((p) => p.part.id));
  return parts.some((p) => ids.has(p.id));
}

/** Pole, ve kterých se díl v seznamu liší od importu. */
function editsOf(current: Part, before: Part): PartEdits {
  const out: Record<string, unknown> = {};
  for (const k of EDITABLE) if (current[k] !== before[k]) out[k] = current[k];
  return out as PartEdits;
}

function applyEdits(part: Part, edits: PartEdits): Part {
  const out: Record<string, unknown> = { ...part };
  for (const k of EDITABLE) {
    if (!Object.hasOwn(edits, k)) continue;
    const v = edits[k];
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out as unknown as Part;
}

/**
 * Nahradí díly výkresu v seznamu `parts` novým načtením `fresh`. Díly se
 * párují po jednotlivých kopiích podle polohy s tolerancí uzavřené mezery:
 * - spárovaný díl převezme nový tvar a rozměry, ale zachová ID a ručně
 *   změněná pole (název, počet, natočení, materiál, tloušťku); rozdělí-li se
 *   sloučený díl, dostanou úpravy všechny části (další s novým ID),
 * - díl, který uživatel ze seznamu odebral, se nevrátí,
 * - díl, který zmizel kvůli roli hladiny, se zapamatuje i s úpravami,
 * - nový díl se přidá.
 * Díly jsou na místě prvního dílu výkresu, jinak na konci.
 */
export function mergeReimport(
  parts: readonly Part[],
  drawing: Pick<LoadedDrawing, 'imported' | 'memory'>,
  fresh: readonly ImportedPart[],
): { parts: Part[]; imported: ImportedPart[]; memory: PartMemory } {
  const memory = new Map(drawing.memory);
  const current = new Map(parts.map((p) => [p.id, p]));
  const byId = new Set<string>();
  const owners = new Map<string, string>();
  for (const { part, origin } of drawing.imported) {
    byId.add(part.id);
    const live = current.get(part.id);
    const edits = live ? editsOf(live, part) : 'removed';
    for (const key of origin.split('|')) {
      memory.set(key, edits);
      if (live) owners.set(key, part.id);
    }
  }

  const copies = fresh.map((f) => f.origin.split('|'));
  const matches = matchCopies(memory.keys(), new Set(copies.flat()));
  const merged: Part[] = [];
  const imported: ImportedPart[] = [];
  const used = new Set(parts.filter((p) => !byId.has(p.id)).map((p) => p.id));
  fresh.forEach(({ part }, i) => {
    type Group = { origins: string[]; edits: PartEdits; owner?: string };
    const groups = new Map<string | PartEdits, Group>();
    for (const key of copies[i]!) {
      const old = matches.get(key);
      const edits = old === undefined ? {} : memory.get(old)!;
      if (old !== undefined) memory.delete(old);
      if (edits === 'removed') {
        memory.set(key, 'removed');
        continue;
      }
      // Ruční počet platí pro celou původní skupinu. Dva samostatně
      // zadané počty proto nesmějí splynout ani při stejné hodnotě.
      const signature =
        edits.quantity !== undefined ? edits : JSON.stringify(Object.entries(edits));
      let group = groups.get(signature);
      if (!group) {
        group = { origins: [], edits };
        groups.set(signature, group);
      }
      group.origins.push(key);
      const owner = old === undefined ? undefined : owners.get(old);
      if (owner && !used.has(owner)) group.owner ??= owner;
    }
    let suffix = 0;
    for (const { origins, edits, owner } of groups.values()) {
      let id = owner ?? part.id;
      while (used.has(id)) id = `${part.id}-${++suffix}`;
      used.add(id);
      const quantity = origins.length === copies[i]!.length ? part.quantity : origins.length;
      const base = { ...part, id, quantity };
      merged.push(applyEdits(base, edits));
      imported.push({ part: base, origin: origins.join('|') });
    }
  });

  const inDrawing = (p: Part) => byId.has(p.id);
  const first = parts.findIndex(inDrawing);
  const rest = parts.filter((p) => !inDrawing(p));
  const at = first < 0 ? rest.length : parts.slice(0, first).filter((p) => !inDrawing(p)).length;
  return { parts: [...rest.slice(0, at), ...merged, ...rest.slice(at)], imported, memory };
}
