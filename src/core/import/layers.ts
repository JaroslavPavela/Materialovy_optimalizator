/**
 * Role hladiny výkresu při importu dílů:
 * - `outer` – vnější obrysy; otvory se v nich poznají podle vnoření (výchozí),
 * - `inner` – jen otvory (kontura mimo materiál dílu se ignoruje),
 * - `attach` – geometrie se přidá k dílu, ve kterém leží (gravírování, ohyby),
 * - `ignore` – hladina se nepoužije.
 */
export type LayerRole = 'outer' | 'inner' | 'attach' | 'ignore';

export const LAYER_ROLES: readonly LayerRole[] = ['outer', 'inner', 'attach', 'ignore'];

/** Role podle názvu hladiny; hladina, která v mapě chybí, má roli `outer`. */
export type LayerRoles = ReadonlyMap<string, LayerRole>;

export const DEFAULT_LAYER_ROLE: LayerRole = 'outer';

export function layerRole(roles: LayerRoles | undefined, layer: string): LayerRole {
  return roles?.get(layer) ?? DEFAULT_LAYER_ROLE;
}

export function isLayerRole(v: unknown): v is LayerRole {
  return typeof v === 'string' && (LAYER_ROLES as readonly string[]).includes(v);
}

/**
 * Role z dat neznámého původu (úložiště): seznam dvojic [hladina, role].
 * Neplatné položky se přeskočí.
 */
export function layerRolesFromJson(v: unknown): Map<string, LayerRole> {
  const out = new Map<string, LayerRole>();
  if (!Array.isArray(v)) return out;
  for (const item of v) {
    if (Array.isArray(item) && typeof item[0] === 'string' && isLayerRole(item[1])) {
      out.set(item[0], item[1]);
    }
  }
  return out;
}

/** Hladina s geometrií nebo texty ve výkresu. */
export interface DrawingLayer {
  readonly name: string;
  /** Počet segmentů (úseček a oblouků po rozložení entit). */
  readonly segments: number;
  /** Počet textů (TEXT, MTEXT). */
  readonly texts: number;
}

/** Hladiny se segmenty nebo texty, seřazené podle názvu. */
export function drawingLayers(
  segments: readonly { readonly layer: string }[],
  texts: readonly { readonly layer: string }[] = [],
  invalid: readonly { readonly layer: string }[] = [],
): DrawingLayer[] {
  const count = new Map<string, { segments: number; texts: number }>();
  const at = (layer: string) => {
    let c = count.get(layer);
    if (!c) count.set(layer, (c = { segments: 0, texts: 0 }));
    return c;
  };
  for (const s of segments) at(s.layer).segments++;
  for (const t of texts) at(t.layer).texts++;
  // I hladinu jen s vadnou geometrií lze v tabulce vypnout.
  for (const entity of invalid) at(entity.layer);
  return [...count]
    .map(([name, c]) => ({ name, ...c }))
    .sort((a, b) => a.name.localeCompare(b.name, 'cs'));
}

/**
 * Tolerance klíče polohy dílu = GAP_TOL + JOIN_TOL z contours.ts (o tolik se
 * může posunout vrchol při uzavření mezery). Tady jako číslo, aby UI nemuselo
 * načítat sestavení kontur s Clipperem; shodu hlídá test.
 */
export const ORIGIN_TOL = 0.11;

/** Páruje jednotlivé kopie. Přesná shoda má přednost i před dřívějším blízkým sousedem. */
export function matchCopies(
  previous: Iterable<string>,
  incoming: ReadonlySet<string>,
): Map<string, string> {
  const tol = ORIGIN_TOL + 1e-9;
  const matches = new Map<string, string>();
  const parse = (key: string) => key.split(',').map(Number);
  const cell = (v: number) => Math.floor(v / tol);
  type Entry = { key: string; coords: number[]; used: boolean };
  const grid = new Map<string, Entry[]>();
  for (const key of previous) {
    if (incoming.has(key)) {
      matches.set(key, key);
      continue;
    }
    const coords = parse(key);
    const bucket = `${cell(coords[0]!)},${cell(coords[1]!)}`;
    const group = grid.get(bucket) ?? [];
    group.push({ key, coords, used: false });
    grid.set(bucket, group);
  }
  if (!grid.size) return matches;
  for (const key of incoming) {
    if (matches.has(key)) continue;
    const coords = parse(key);
    const x = cell(coords[0]!);
    const y = cell(coords[1]!);
    let best: Entry | undefined;
    let distance = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const group = grid.get(`${x + dx},${y + dy}`);
        if (!group) continue;
        for (const other of group) {
          if (other.used || other.coords.length !== coords.length) continue;
          const d = Math.max(...coords.map((v, i) => Math.abs(v - other.coords[i]!)));
          if (d <= tol && d < distance) {
            distance = d;
            best = other;
          }
        }
      }
    }
    if (best) {
      best.used = true;
      matches.set(key, best.key);
    }
  }
  return matches;
}

/** Mají dva klíče polohy alespoň jednu společnou kopii? */
export function originsMatch(a: string, b: string): boolean {
  return matchCopies(a.split('|'), new Set(b.split('|'))).size > 0;
}
