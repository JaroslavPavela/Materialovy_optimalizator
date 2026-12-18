import DxfParser from 'dxf-parser';
import {
  affineDeterminant,
  applyAffine,
  compose,
  IDENTITY,
  isSimilarity,
  maxScale,
  rotation,
  scaling,
  translation,
  type Affine,
} from '../geometry/affine.ts';
import { approximateSegment } from '../geometry/contour.ts';
import { EPS } from '../geometry/eps.ts';
import type { Point } from '../geometry/types.ts';

/**
 * Úsečka (`bulge` = 0) nebo kruhový oblouk z `a` do `b` v mm, ve světových
 * souřadnicích výkresu. `bulge` = tan(θ/4), kladný = CCW (jako LWPOLYLINE).
 */
export interface DxfSegment {
  readonly a: Point;
  readonly b: Point;
  readonly bulge: number;
  readonly layer: string;
}

export interface DxfUnits {
  /** Hodnota $INSUNITS (0 = neuvedeno). */
  readonly code: number;
  readonly name: string;
  /** Násobek pro převod na mm. */
  readonly toMm: number;
}

/**
 * Řádek textu ve WCS jako TEXT v DXF R12: bod `at` podle zarovnání
 * (`halign` 0 vlevo, 1 na střed, 2 vpravo; `valign` 0 účaří, 1 dole,
 * 2 uprostřed, 3 nahoře), natočení ve stupních, výška velkých písmen v mm.
 */
export interface DxfTextLine {
  readonly text: string;
  readonly at: Point;
  readonly rotation: number;
  readonly height: number;
  readonly widthFactor: number;
  readonly halign: 0 | 1 | 2;
  readonly valign: 0 | 1 | 2 | 3;
  /** Text pozpátku (zrcadlený podél své osy). */
  readonly backwards: boolean;
}

/** Text výkresu (TEXT, MTEXT) – pro pojmenování dílů a textové poznámky. */
export interface DxfText {
  /** Text bez formátovacích kódů (řádky MTEXT spojené mezerou). */
  readonly text: string;
  /** Přibližný střed textu v mm (WCS). */
  readonly at: Point;
  /** Výška písma v mm. */
  readonly height: number;
  readonly layer: string;
  /** Řádky s polohou – formátování MTEXT (písmo, barvy, zlomky…) se ztrácí. */
  readonly lines: readonly DxfTextLine[];
  /** MTEXT měl formátování, které se do řádků nepřeneslo. */
  readonly formatted: boolean;
}

export interface DxfReadResult {
  /** Známé vrcholy vyřazených křivek pro kontrolu potenciálně chybějících otvorů. */
  readonly invalidPolylines?: readonly { points: readonly Point[]; layer: string }[];
  /** `false` = soubor nejde přečíst (viz `errors`), segmenty jsou prázdné. */
  readonly ok: boolean;
  readonly segments: readonly DxfSegment[];
  /** Viditelné texty modelového prostoru včetně textů v blocích. */
  readonly texts: readonly DxfText[];
  readonly units: DxfUnits;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

export interface DxfReadOptions {
  /** Chordální tolerance aproximace elips a splajnů v mm (výchozí 0,01). */
  readonly curveTolerance?: number;
}

export const DEFAULT_CURVE_TOLERANCE = 0.01;

/** Nejhlubší vnoření bloků (ochrana proti cyklům). */
const MAX_BLOCK_DEPTH = 8;

/** $INSUNITS → název a převod na mm. */
const UNITS: Readonly<Record<number, readonly [string, number]>> = {
  1: ['palce', 25.4],
  2: ['stopy', 304.8],
  4: ['mm', 1],
  5: ['cm', 10],
  6: ['m', 1000],
  8: ['mikropalce', 25.4e-6],
  9: ['mily', 0.0254],
  10: ['yardy', 914.4],
  13: ['mikrometry', 1e-3],
  14: ['dm', 100],
};

/** Entity bez geometrie dílu – tiše se přeskočí a jen se spočítají. */
const IGNORED = new Set([
  'TEXT',
  'MTEXT',
  'DIMENSION',
  'HATCH',
  'POINT',
  'LEADER',
  'MLEADER',
  'MULTILEADER',
  'ATTDEF',
  'ATTRIB',
  'SOLID',
  '3DFACE',
  'IMAGE',
  'WIPEOUT',
  'VIEWPORT',
  'TOLERANCE',
  'ACAD_TABLE',
  'XLINE',
  'RAY',
  'OLE2FRAME',
  'SHAPE',
  'TRACE',
]);

/** Typy, které dxf-parser umí bez vlastní obsluhy (VERTEX a SEQEND patří k POLYLINE). */
const PARSER_TYPES = [
  '3DFACE',
  'ARC',
  'ATTDEF',
  'CIRCLE',
  'DIMENSION',
  'ELLIPSE',
  'INSERT',
  'LINE',
  'LWPOLYLINE',
  'MTEXT',
  'POINT',
  'POLYLINE',
  'SOLID',
  'SPLINE',
  'TEXT',
];
const STRUCTURE = new Set(['BLOCK', 'ENDBLK', 'ENDSEC', 'VERTEX', 'SEQEND', 'EOF']);

/** Nejvíc segmentů z jednoho výkresu – ochrana před zahlcením paměti. */
export const MAX_SEGMENTS = 2_000_000;
/** Nejvíc instancí jednoho pole vložení (INSERT se sloupci × řádky). */
const MAX_ARRAY = 100_000;
/** Rozsah chordální tolerance (mm) – menší by dal miliony bodů. */
const MIN_CURVE_TOL = 1e-4;
const MAX_CURVE_TOL = 10;
/**
 * Největší souřadnice v mm (1 000 km). Dál už nestačí přesnost čísel na
 * tolerance spojování a Clipper má omezený rozsah celých čísel.
 */
export const MAX_COORD = 1e9;
/**
 * Největší výška oblouku (vzdálenost středu oblouku od tětivy) v mm. Počet
 * úseček aproximace roste s √(výška / tolerance) – oblouk vysoký kilometry
 * (chybná data) by vyčerpal paměť, i když má konce blízko u sebe.
 */
export const MAX_SAGITTA = 1e6;
/** Normála se bere jako ±Z, liší-li se x, y nejvýš o tento relativní podíl. */
const NORMAL_EPS = 1e-6;

// ---------------------------------------------------------------------------
// Vlastní obsluha entit pro dxf-parser: CIRCLE a ELLIPSE bez ní ztratí směr
// extruze (zrcadlené kružnice z rozvinů), SPLINE váhy (kód 41), POLYLINE bez
// SEQEND parser zacyklí a entity bez obsluhy by parser hlásil do konzole.

interface Group {
  readonly code: number;
  readonly value: unknown;
}

interface Scanner {
  next(): Group;
  isEOF(): boolean;
  /** Poslední přečtená skupina (po `readGroups` ta s kódem 0). */
  readonly lastReadGroup: Group;
}

/** Načte skupiny entity až po další skupinu s kódem 0 (ta zůstane přečtená). */
function readGroups(scanner: Scanner): Group[] {
  const groups: Group[] = [];
  let g = scanner.next();
  while (!scanner.isEOF() && g.code !== 0) {
    groups.push(g);
    g = scanner.next();
  }
  return groups;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Body ze skupin `base` (x), `base+10` (y) v pořadí výskytu. */
function pointsOf(groups: readonly Group[], base: number): Point[] {
  const out: { x: number; y: number }[] = [];
  for (const g of groups) {
    if (g.code === base) out.push({ x: num(g.value), y: 0 });
    else if (g.code === base + 10 && out.length > 0) out[out.length - 1]!.y = num(g.value);
  }
  return out;
}

const valuesOf = (groups: readonly Group[], code: number) =>
  groups.filter((g) => g.code === code).map((g) => num(g.value));

function commonProps(groups: readonly Group[]) {
  const layer = groups.find((g) => g.code === 8)?.value;
  return {
    layer: typeof layer === 'string' ? layer : '0',
    inPaperSpace: groups.some((g) => g.code === 67 && g.value !== 0),
    visible: !groups.some((g) => g.code === 60 && g.value === 1),
    extrusionZ: groups.find((g) => g.code === 230)?.value,
    extrusionX: groups.find((g) => g.code === 210)?.value,
    extrusionY: groups.find((g) => g.code === 220)?.value,
  };
}

function groupHandler(name: string, build: (groups: Group[]) => object) {
  return class {
    readonly ForEntityName = name;
    parseEntity(scanner: Scanner, curr: Group) {
      const groups = readGroups(scanner);
      return { type: curr.value, ...commonProps(groups), ...build(groups) };
    }
  };
}

const CircleHandler = groupHandler('CIRCLE', (g) => ({
  center: pointsOf(g, 10)[0],
  radius: valuesOf(g, 40)[0],
}));

const EllipseHandler = groupHandler('ELLIPSE', (g) => ({
  center: pointsOf(g, 10)[0],
  majorAxisEndPoint: pointsOf(g, 11)[0],
  axisRatio: valuesOf(g, 40)[0],
  startParam: valuesOf(g, 41)[0],
  endParam: valuesOf(g, 42)[0],
}));

const SplineHandler = groupHandler('SPLINE', (g) => ({
  controlPoints: pointsOf(g, 10),
  fitPoints: pointsOf(g, 11),
  knots: valuesOf(g, 40),
  weights: valuesOf(g, 41),
  degree: valuesOf(g, 71)[0],
  flags: valuesOf(g, 70)[0] ?? 0,
}));

/**
 * POLYLINE s vrcholy až po SEQEND. Obsluha dxf-parseru se zacyklí, chybí-li
 * SEQEND (za posledním VERTEX rovnou další entita) – tady polyline ukončí
 * jakákoli jiná entita.
 */
class PolylineHandler {
  readonly ForEntityName = 'POLYLINE';
  parseEntity(scanner: Scanner, curr: Group) {
    const groups = readGroups(scanner);
    const flags = valuesOf(groups, 70)[0] ?? 0;
    const vertices: object[] = [];
    while (!scanner.isEOF() && scanner.lastReadGroup.value === 'VERTEX') {
      const v = readGroups(scanner);
      const p = pointsOf(v, 10)[0];
      if (!p) continue;
      vertices.push({
        ...p,
        bulge: valuesOf(v, 42)[0] ?? 0,
        splineControlPoint: ((valuesOf(v, 70)[0] ?? 0) & 16) !== 0,
      });
    }
    if (!scanner.isEOF() && scanner.lastReadGroup.value === 'SEQEND') readGroups(scanner);
    return {
      type: curr.value,
      ...commonProps(groups),
      shape: (flags & 1) !== 0,
      is3dPolyline: (flags & 8) !== 0,
      is3dPolygonMesh: (flags & 16) !== 0,
      isPolyfaceMesh: (flags & 64) !== 0,
      vertices,
    };
  }
}

/**
 * LWPOLYLINE: vrcholy (10, 20) s bulge (42) v pořadí výskytu. Obsluha
 * dxf-parseru vyhodí výjimku, chybí-li počet vrcholů (kód 90), a s ní by
 * padl celý výkres.
 */
const LwPolylineHandler = groupHandler('LWPOLYLINE', (groups) => {
  const vertices: { x: number; y: number; bulge: number }[] = [];
  let invalid = false;
  for (const g of groups) {
    const last = vertices.at(-1);
    if (g.code === 10) vertices.push({ x: finite(g.value, NaN), y: NaN, bulge: 0 });
    else if (g.code === 20) {
      if (!last || !Number.isNaN(last.y) || !Number.isFinite(g.value)) invalid = true;
      else last.y = Number(g.value);
    } else if (g.code === 42 && last) last.bulge = finite(g.value, NaN);
  }
  // Počet vrcholů (kód 90) sám o sobě nezaručuje úplné dvojice X, Y.
  const declared = valuesOf(groups, 90)[0] ?? 0;
  return {
    vertices,
    shape: ((valuesOf(groups, 70)[0] ?? 0) & 1) !== 0,
    incomplete: vertices.length < declared,
    invalidVertex: invalid || vertices.some((v) => !isPoint(v) || !Number.isFinite(v.bulge)),
  };
});

const ignoredHandlers = [...IGNORED]
  .filter((t) => !['TEXT', 'MTEXT', 'DIMENSION', 'POINT', 'ATTDEF', 'SOLID', '3DFACE'].includes(t))
  .map((t) => groupHandler(t, () => ({})));

function createParser(): DxfParser {
  const parser = new DxfParser();
  type HandlerClass = Parameters<DxfParser['registerEntityHandler']>[0];
  for (const h of [
    CircleHandler,
    EllipseHandler,
    SplineHandler,
    PolylineHandler,
    LwPolylineHandler,
    TextHandler,
    MTextHandler,
    ...ignoredHandlers,
  ]) {
    parser.registerEntityHandler(h as unknown as HandlerClass);
  }
  return parser;
}

// ---------------------------------------------------------------------------
// Převod entit na segmenty.

/** Volné typy entit z parseru – pole čteme opatrně, výkresy bývají neúplné. */
type Entity = Record<string, unknown> & { readonly type: string };
interface Block {
  readonly entities?: Entity[];
  readonly position?: Point;
  /** Příznaky bloku (4 = externí reference). */
  readonly type?: number;
}

const isPoint = (p: unknown): p is Point =>
  typeof p === 'object' &&
  p !== null &&
  Number.isFinite((p as Point).x) &&
  Number.isFinite((p as Point).y);

const finite = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

/**
 * TEXT: první bod (10), druhý bod zarovnání (11), výška (40), text (1),
 * otočení (50), šířkový faktor (41), zrcadlení (71: 2 = pozpátku, 4 = vzhůru
 * nohama), vodorovné (72) a svislé (73) zarovnání. Vlastní obsluha –
 * dxf-parser u TEXT nečte směr extruze.
 */
const TextHandler = groupHandler('TEXT', (g) => ({
  startPoint: pointsOf(g, 10)[0],
  endPoint: pointsOf(g, 11)[0],
  textHeight: valuesOf(g, 40)[0],
  text: g.find((x) => x.code === 1)?.value,
  rotation: valuesOf(g, 50)[0] ?? 0,
  widthFactor: valuesOf(g, 41)[0] ?? 1,
  generation: valuesOf(g, 71)[0] ?? 0,
  halign: valuesOf(g, 72)[0] ?? 0,
  valign: valuesOf(g, 73)[0] ?? 0,
}));

/** MTEXT: text je v kódech 3 (začátek po 250 znacích) a 1 (konec). */
const MTextHandler = groupHandler('MTEXT', (g) => ({
  position: pointsOf(g, 10)[0],
  direction: pointsOf(g, 11)[0],
  height: valuesOf(g, 40)[0],
  text: g
    .filter((x) => x.code === 3 || x.code === 1)
    .sort((a, b) => b.code - a.code)
    .map((x) => String(x.value))
    .join(''),
  rotation: valuesOf(g, 50)[0] ?? 0,
  attachmentPoint: valuesOf(g, 71)[0] ?? 1,
  // Šířka rámečku (zalamování řádků); 0 = bez zalamování.
  boxWidth: valuesOf(g, 41)[0] ?? 0,
}));

/** Bod ve tvaru {x, y, z} z parseru (210/220/230 u některých entit). */
function extrusionOf(e: Entity): { x: number; y: number; z: number } {
  const p = e.extrusionDirection as { x?: number; y?: number; z?: number } | undefined;
  if (p) return { x: finite(p.x, 0), y: finite(p.y, 0), z: finite(p.z, 1) };
  return {
    x: finite(e.extrusionDirectionX ?? e.extrusionX, 0),
    y: finite(e.extrusionDirectionY ?? e.extrusionY, 0),
    z: finite(e.extrusionDirectionZ ?? e.extrusionZ, 1),
  };
}

/**
 * OCS → WCS pro rovinné entity. Podporujeme normálu ±Z (algoritmus
 * libovolné osy dá pro (0, 0, −1) zrcadlení osy X); jiná normála = `null`
 * (průmět entity z natočené roviny do XY by nebyl skutečný tvar dílu).
 */
function ocsMatrix(e: Entity): Affine | null {
  const n = extrusionOf(e);
  const len = Math.hypot(n.x, n.y, n.z);
  if (len === 0) return IDENTITY;
  if (Math.abs(n.x / len) > NORMAL_EPS || Math.abs(n.y / len) > NORMAL_EPS) return null;
  return n.z < 0 ? scaling(-1, 1) : IDENTITY;
}

/** Bulge oblouku se středovým úhlem `sweep` (rad, kladný = CCW). */
const bulgeOf = (sweep: number) => Math.tan(sweep / 4);

class Collector {
  readonly invalidPolylines: { points: Point[]; layer: string }[] = [];
  readonly segments: DxfSegment[] = [];
  readonly texts: DxfText[] = [];
  readonly warnings: string[] = [];
  readonly errors: string[] = [];
  readonly ignored = new Map<string, number>();
  readonly unsupported = new Map<string, number>();
  hidden = 0;
  /** Překročen MAX_SEGMENTS – další segmenty se zahazují. */
  overflow = false;
  private readonly warned = new Set<string>();

  private readonly tol: number;

  constructor(tol: number) {
    this.tol = tol;
  }

  warnOnce(message: string) {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    this.warnings.push(message);
  }

  errorOnce(message: string) {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    this.errors.push(message);
  }

  count(map: Map<string, number>, type: string) {
    map.set(type, (map.get(type) ?? 0) + 1);
  }

  /** Tolerance v místních souřadnicích entity, aby po transformaci platila `tol`. */
  localTol(m: Affine) {
    const s = maxScale(m);
    return s > 0 ? this.tol / s : this.tol;
  }

  /** Segment v místních souřadnicích → transformovaný do mm. */
  segment(a: Point, b: Point, bulge: number, m: Affine, layer: string) {
    // Dřív než aproximace: obří oblouk by měl miliony úseček.
    if (Math.abs(bulge) * Math.hypot(b.x - a.x, b.y - a.y) * maxScale(m) > 2 * MAX_SAGITTA) {
      this.warnOnce('Oblouk vyšší než 1 km (nejspíš chybná data) byl přeskočen.');
      return;
    }
    if (bulge !== 0 && !isSimilarity(m)) {
      // Nestejnoměrné měřítko bloku: z oblouku je elipsa – aproximace úsečkami.
      let prev = a;
      for (const p of approximateSegment(a, b, bulge, this.localTol(m))) {
        this.segment(prev, p, 0, m, layer);
        prev = p;
      }
      return;
    }
    if (this.overflow) return;
    const A = applyAffine(m, a);
    const B = applyAffine(m, b);
    // Negace zachytí i NaN z neplatných dat entity.
    if (!(Math.max(Math.abs(A.x), Math.abs(A.y), Math.abs(B.x), Math.abs(B.y)) <= MAX_COORD)) {
      this.warnOnce(
        'Geometrie s neplatnými souřadnicemi nebo dál než 1 000 km od počátku byla přeskočena.',
      );
      return;
    }
    if (!Number.isFinite(bulge)) {
      this.warnOnce('Oblouk s neplatným vyboulením (bulge) byl přeskočen.');
      return;
    }
    if (Math.hypot(B.x - A.x, B.y - A.y) <= 1e-9) return;
    if (this.segments.length >= MAX_SEGMENTS) {
      this.overflow = true;
      return;
    }
    this.segments.push({ a: A, b: B, bulge: affineDeterminant(m) < 0 ? -bulge : bulge, layer });
  }

  /** Lomená čára (body už aproximované) jako úsečky. */
  polyline(points: readonly Point[], closed: boolean, m: Affine, layer: string) {
    for (let i = 0; i + 1 < points.length; i++)
      this.segment(points[i]!, points[i + 1]!, 0, m, layer);
    if (closed && points.length > 2) this.segment(points.at(-1)!, points[0]!, 0, m, layer);
  }
}

/** Nejvíc textů z jednoho výkresu. */
const MAX_TEXTS = 100_000;
/** Průměrná šířka znaku jako podíl výšky písma – jen pro odhad středu textu. */
const CHAR_WIDTH = 0.6;
/** Rozteč řádků MTEXT jako násobek výšky písma. */
const LINE_SPACING = 5 / 3;

const SPECIAL: Readonly<Record<string, string>> = { c: 'Ø', d: '°', p: '±', '%': '%' };

/**
 * Formátovací kódy MTEXT v jednom průchodu zleva: \\ \{ \} (znaky), \P \X \~
 * (mezera), \Sa^b; (zlomek, horní či dolní index), \L \l \O \o \K \k \N
 * (přepínače), \H2.5; \fArial; apod. (kód s parametrem do středníku)
 * a závorky skupin { }.
 */
const MTEXT_CODE =
  /\\([\\{}])|\\[PX~]|\\S([^;]*?)[\^#/]([^;]*);|\\[LlOoKkNn]|\\[ACcFfHQTWp][^;]*;|[{}]/g;

/**
 * Znaky \U+XXXX (DXF do verze 2004 je tak zapisuje mimo kódovou stránku,
 * i v názvech vrstev) jako znaky.
 */
export function decodeDxfUnicode(s: string): string {
  return s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h: string) =>
    String.fromCharCode(parseInt(h, 16)),
  );
}

/**
 * Text bez formátování: kódy MTEXT, speciální znaky %%c, %%d, %%p, %%nnn,
 * podtržení %%u, %%o, řídicí znaky ^J ^I ^M a \U+XXXX (DXF R12).
 */
export function plainDxfText(raw: string, mtext: boolean): string {
  let t = decodeDxfUnicode(raw);
  if (mtext) {
    t = t.replace(MTEXT_CODE, (m, escaped?: string, num?: string, den?: string) => {
      if (escaped !== undefined) return escaped;
      if (num !== undefined) {
        // \S2^; je horní index, \S^2; dolní – bez zlomkové čáry.
        if (!num || !den) return num || den || '';
        return ` ${num}/${den}`;
      }
      return /^\\[PX~]$/.test(m) ? ' ' : '';
    });
  }
  t = t.replace(/\^[JIM]/g, ' ');
  t = t.replace(/%%([cdp%])/gi, (_, c: string) => SPECIAL[c.toLowerCase()]!);
  t = t.replace(/%%(\d{3})/g, (_, n: string) => String.fromCharCode(Number(n)));
  t = t.replace(/%%[uok]/gi, '');
  return t.replace(/\s+/g, ' ').trim();
}

/** Řádky MTEXT (\P), escapované \\P konec řádku není. */
function mtextLines(raw: string): string[] {
  const lines: string[] = [];
  let last = 0;
  for (const m of raw.matchAll(/\\\\|\\P/g)) {
    if (m[0] !== '\\P') continue;
    lines.push(raw.slice(last, m.index));
    last = m.index + 2;
  }
  lines.push(raw.slice(last));
  return lines;
}

/** Bod `local` posunutý o (dx, dy) v souřadnicích otočených o `deg`. */
function offsetRotated(p: Point, dx: number, dy: number, deg: number): Point {
  const r = (deg * Math.PI) / 180;
  return {
    x: p.x + dx * Math.cos(r) - dy * Math.sin(r),
    y: p.y + dx * Math.sin(r) + dy * Math.cos(r),
  };
}

/** Přibližný střed TEXT v OCS podle zarovnání (šířka z počtu znaků). */
function textCenter(e: Entity, text: string, h: number): Point | null {
  const p10 = isPoint(e.startPoint) ? e.startPoint : null;
  const p11 = isPoint(e.endPoint) ? e.endPoint : null;
  const ha = finite(e.halign, 0);
  const va = finite(e.valign, 0);
  const rot = finite(e.rotation, 0);
  const gen = finite(e.generation, 0);
  if ((ha === 3 || ha === 5) && p10 && p11) {
    // Zarovnaný / přizpůsobený text: mezi body 10 a 11, výška nad účaří.
    const deg = (Math.atan2(p11.y - p10.y, p11.x - p10.x) * 180) / Math.PI;
    const up = (gen & 4) !== 0 ? -h / 2 : h / 2;
    return offsetRotated({ x: (p10.x + p11.x) / 2, y: (p10.y + p11.y) / 2 }, 0, up, deg);
  }
  if (ha === 4 && p11) return p11;
  const anchor = ha === 0 && va === 0 ? p10 : (p11 ?? p10);
  if (!anchor) return null;
  const factor = finite(e.widthFactor, 1);
  const w = text.length * CHAR_WIDTH * h * (factor > 0 ? factor : 1);
  let dx = ha === 1 ? 0 : ha === 2 ? -w / 2 : w / 2;
  let dy = va === 2 ? 0 : va === 3 ? -h / 2 : h / 2;
  // Text pozpátku běží od bodu vložení doleva, vzhůru nohama dolů.
  if ((gen & 2) !== 0) dx = -dx;
  if ((gen & 4) !== 0) dy = -dy;
  return offsetRotated(anchor, dx, dy, rot);
}

/**
 * Přibližný střed MTEXT ve WCS podle bodu připojení 1–9 a počtu řádků.
 * Osa X textu = směr (11, WCS) nebo úhel 50 v OCS; osa Y = normála × X,
 * u normály −Z tedy míří opačně než u +Z.
 */
function mtextCenter(e: Entity, raw: string, h: number, ocs: Affine): Point | null {
  if (!isPoint(e.position)) return null;
  // Stejné zalomení podle šířky rámečku jako u poznámek (`mtextLinesAt`).
  const box = finite(e.boxWidth, 0);
  const lines = mtextLines(raw).flatMap((l) => wrapLine(plainDxfText(l, true), box, h));
  const w = lines.reduce((n, l) => Math.max(n, l.length), 0) * CHAR_WIDTH * h;
  const H = h + (lines.length - 1) * h * LINE_SPACING;
  const a = Math.min(9, Math.max(1, Math.round(finite(e.attachmentPoint, 1))));
  const col = (a - 1) % 3;
  const row = Math.floor((a - 1) / 3);
  const r = (finite(e.rotation, 0) * Math.PI) / 180;
  let X = isPoint(e.direction) ? e.direction : applyAffine(ocs, { x: Math.cos(r), y: Math.sin(r) });
  const len = Math.hypot(X.x, X.y);
  if (!(len > 0)) return null;
  X = { x: X.x / len, y: X.y / len };
  const s = extrusionOf(e).z < 0 ? -1 : 1;
  const Y = { x: -s * X.y, y: s * X.x };
  const dx = col === 0 ? w / 2 : col === 2 ? -w / 2 : 0;
  const dy = row === 0 ? -H / 2 : row === 2 ? H / 2 : 0;
  return {
    x: e.position.x + dx * X.x + dy * Y.x,
    y: e.position.y + dx * X.y + dy * Y.y,
  };
}

/**
 * Řádek v souřadnicích textu (osa X podél textu, Y nahoru, jednotky výkresu)
 * převedený do WCS transformací `m`: natočení podle obrazu osy X, výška podle
 * zvětšení kolmo k ní, šířkový faktor podle poměru zvětšení. Zrcadlení
 * (blok s mínus měřítkem) obrátí text pozpátku.
 */
function textLine(
  m: Affine,
  text: string,
  at: Point,
  h: number,
  widthFactor: number,
  halign: 0 | 1 | 2,
  valign: 0 | 1 | 2 | 3,
  backwards: boolean,
): DxfTextLine | null {
  const X = { x: m.a, y: m.b };
  const sx = Math.hypot(X.x, X.y);
  const det = affineDeterminant(m);
  const sy = sx > 0 ? Math.abs(det) / sx : 0;
  if (!(sx > 0) || !(sy > 0)) return null;
  const p = applyAffine(m, at);
  // Zrcadlení: TEXT s natočením θ a pozpátku je R(θ)·S(−1, 1), takže osa X
  // textu se zobrazí na −(směr natočení) – natočení = úhel obrazu −X.
  const flip = det < 0;
  const rotation = (Math.atan2(flip ? -X.y : X.y, flip ? -X.x : X.x) * 180) / Math.PI;
  const line = {
    text,
    at: p,
    rotation: ((rotation % 360) + 360) % 360,
    height: h * sy,
    widthFactor: (widthFactor > 0 ? widthFactor : 1) * (sx / sy),
    halign,
    valign,
    backwards: backwards !== flip,
  };
  return Number.isFinite(p.x) && Number.isFinite(p.y) && line.height > 0 ? line : null;
}

/** Řádky TEXT v souřadnicích OCS → WCS (zarovnání podle kódů 72/73). */
function textLines(e: Entity, text: string, h: number, mo: Affine): DxfTextLine[] {
  const p10 = isPoint(e.startPoint) ? e.startPoint : null;
  const p11 = isPoint(e.endPoint) ? e.endPoint : null;
  const ha = finite(e.halign, 0);
  const va = finite(e.valign, 0);
  let rot = finite(e.rotation, 0);
  const gen = finite(e.generation, 0);
  const wf = finite(e.widthFactor, 1);
  let anchor = ha === 0 && va === 0 ? p10 : (p11 ?? p10);
  let halign: 0 | 1 | 2 = ha === 1 || ha === 4 ? 1 : ha === 2 ? 2 : 0;
  let valign: 0 | 1 | 2 | 3 = va === 1 || va === 2 || va === 3 ? va : 0;
  if ((ha === 3 || ha === 5) && p10 && p11) {
    // Zarovnaný / přizpůsobený text: na střed úsečky 10–11, na účaří;
    // roztažení na délku úsečky se nepřenáší.
    anchor = { x: (p10.x + p11.x) / 2, y: (p10.y + p11.y) / 2 };
    rot = (Math.atan2(p11.y - p10.y, p11.x - p10.x) * 180) / Math.PI;
    halign = 1;
    valign = 0;
  } else if (ha === 4) {
    halign = 1;
    valign = 2;
  }
  if (!anchor) return [];
  // Vzhůru nohama = otočení o 180° a pozpátku.
  const upside = (gen & 4) !== 0;
  const frame = compose(mo, translation(anchor.x, anchor.y), rotation(upside ? rot + 180 : rot));
  const line = textLine(
    frame,
    text,
    { x: 0, y: 0 },
    h,
    wf,
    halign,
    valign,
    ((gen & 2) !== 0) !== upside,
  );
  return line ? [line] : [];
}

/** Řádky MTEXT: bod připojení 1–9, řádky po rozteči LINE_SPACING, zarovnání nahoru. */
function mtextLinesAt(e: Entity, raw: string, h: number, ocs: Affine, m: Affine): DxfTextLine[] {
  if (!isPoint(e.position)) return [];
  const box = finite(e.boxWidth, 0);
  const lines = mtextLines(raw).flatMap((l) => wrapLine(plainDxfText(l, true), box, h));
  const a = Math.min(9, Math.max(1, Math.round(finite(e.attachmentPoint, 1))));
  const col = (a - 1) % 3;
  const row = Math.floor((a - 1) / 3);
  const r = (finite(e.rotation, 0) * Math.PI) / 180;
  let X = isPoint(e.direction) ? e.direction : applyAffine(ocs, { x: Math.cos(r), y: Math.sin(r) });
  const len = Math.hypot(X.x, X.y);
  if (!(len > 0)) return [];
  X = { x: X.x / len, y: X.y / len };
  const s = extrusionOf(e).z < 0 ? -1 : 1;
  const frame = compose(m, {
    a: X.x,
    b: X.y,
    c: -s * X.y,
    d: s * X.x,
    e: e.position.x,
    f: e.position.y,
  });
  const H = h + (lines.length - 1) * h * LINE_SPACING;
  const top = row === 0 ? 0 : row === 1 ? H / 2 : H;
  const halign = col as 0 | 1 | 2;
  const out: DxfTextLine[] = [];
  lines.forEach((text, i) => {
    if (!text) return;
    const at = { x: 0, y: top - i * h * LINE_SPACING };
    const line = textLine(frame, text, at, h, 1, halign, 3, false);
    if (line) out.push(line);
  });
  return out;
}

/**
 * Řádek MTEXT zalomený podle šířky rámečku (`width` > 0) s odhadem šířky
 * znaku CHAR_WIDTH × výška – po slovech, příliš dlouhé slovo zůstane celé.
 */
function wrapLine(text: string, width: number, h: number): string[] {
  const max = width > 0 ? Math.max(1, Math.floor(width / (CHAR_WIDTH * h))) : Infinity;
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(' ')) {
    if (cur && cur.length + 1 + word.length > max) {
      out.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  out.push(cur);
  return out;
}

/** TEXT nebo MTEXT → střed, výška a řádky v mm (WCS). */
function addText(e: Entity, m: Affine, out: Collector, layer: string) {
  if (out.texts.length >= MAX_TEXTS) {
    out.warnOnce(
      `Výkres má víc než ${MAX_TEXTS.toLocaleString('cs-CZ')} textů – další se nepoužijí (názvy dílů, poznámky).`,
    );
    return;
  }
  const mtext = e.type === 'MTEXT';
  const raw = typeof e.text === 'string' ? e.text : String(e.text ?? '');
  const text = plainDxfText(raw, mtext);
  const h = finite(mtext ? e.height : e.textHeight, 0);
  if (!text || !(h > 0)) return;
  // TEXT je v OCS; MTEXT ve WCS, ale i u něj musí normála mířit v ose Z.
  const ocs = ocsMatrix(e);
  if (!ocs) return;
  const local = mtext ? mtextCenter(e, raw, h, ocs) : textCenter(e, text, h);
  if (!local) return;
  const mo = mtext ? m : compose(m, ocs);
  const at = applyAffine(mo, local);
  const height = h * Math.sqrt(Math.abs(affineDeterminant(mo)));
  if (!Number.isFinite(at.x) || !Number.isFinite(at.y) || !(height > 0)) return;
  const lines = mtext ? mtextLinesAt(e, raw, h, ocs, m) : textLines(e, text, h, mo);
  // Formátování MTEXT kromě zalomení řádků (\P) a escapovaných znaků.
  const formatted = mtext && /\\[^PUX~\\{}]|[{}]/.test(raw.replace(/\\[\\{}]/g, ''));
  out.texts.push({ text, at, height, layer, lines, formatted });
}

/** Vzdálenost bodu od úsečky. */
function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * Body křivky f(t) na [t0, t1]: `initial` stejných dílů, každý se dělí, dokud
 * se body ve ¼, ½ a ¾ parametru odchylují od tětivy o víc než `tol`/2. Samotný
 * střed nestačí – u esovité kubiky se inflexí vynuluje. Vrací i oba konce.
 */
export function approximateCurve(
  f: (t: number) => Point,
  t0: number,
  t1: number,
  tol: number,
  initial = 8,
): Point[] {
  const pts: Point[] = [f(t0)];
  const refine = (ta: number, pa: Point, tb: number, pb: Point, depth: number) => {
    const tm = (ta + tb) / 2;
    const pm = f(tm);
    const dev = Math.max(
      distToSegment(pm, pa, pb),
      distToSegment(f((ta + tm) / 2), pa, pb),
      distToSegment(f((tm + tb) / 2), pa, pb),
    );
    // Polovina tolerance: kontrolní body nepokryjí celý úsek, rezerva drží skutečnou odchylku pod tol.
    if (depth < 20 && dev > tol / 2) {
      refine(ta, pa, tm, pm, depth + 1);
      refine(tm, pm, tb, pb, depth + 1);
    } else {
      pts.push(pb);
    }
  };
  let ta = t0;
  let pa = pts[0]!;
  for (let i = 1; i <= initial; i++) {
    const tb = i === initial ? t1 : t0 + ((t1 - t0) * i) / initial;
    const pb = f(tb);
    refine(ta, pa, tb, pb, 0);
    ta = tb;
    pa = pb;
  }
  return pts;
}

/**
 * Bod NURBS křivky stupně `p` (de Boorův algoritmus v homogenních
 * souřadnicích). `knots` má délku n + p + 1, n = počet řídicích bodů.
 */
export function nurbsPoint(
  p: number,
  knots: readonly number[],
  ctrl: readonly Point[],
  weights: readonly number[] | null,
  t: number,
): Point {
  const n = ctrl.length;
  let k = p;
  while (k < n - 1 && knots[k + 1]! <= t) k++;
  const d = Array.from({ length: p + 1 }, (_, j) => {
    const c = ctrl[j + k - p]!;
    const w = weights ? weights[j + k - p]! : 1;
    return { x: c.x * w, y: c.y * w, w };
  });
  for (let r = 1; r <= p; r++) {
    for (let j = p; j >= r; j--) {
      const lo = knots[j + k - p]!;
      const hi = knots[j + 1 + k - r]!;
      const alpha = hi - lo > 0 ? (t - lo) / (hi - lo) : 0;
      const a = d[j - 1]!;
      const b = d[j]!;
      d[j] = {
        x: (1 - alpha) * a.x + alpha * b.x,
        y: (1 - alpha) * a.y + alpha * b.y,
        w: (1 - alpha) * a.w + alpha * b.w,
      };
    }
  }
  const r = d[p]!;
  return { x: r.x / r.w, y: r.y / r.w };
}

interface Context {
  readonly blocks: Readonly<Record<string, Block>>;
  readonly out: Collector;
  /** Vrstvy vypnuté nebo zamrzlé – jejich entity se nečtou. */
  readonly hiddenLayers: ReadonlySet<string>;
}

function addArc(e: Entity, m: Affine, out: Collector, full: boolean) {
  const layer = String(e.layer ?? '0');
  const radius = finite(e.radius, 0);
  if (!isPoint(e.center) || !(radius > 0)) {
    out.warnOnce(`${e.type} s nulovým nebo neplatným poloměrem byl přeskočen.`);
    return;
  }
  const c = e.center;
  if (full) {
    // Kružnice = dva půloblouky CCW.
    const p0 = { x: c.x + radius, y: c.y };
    const p1 = { x: c.x - radius, y: c.y };
    out.segment(p0, p1, 1, m, layer);
    out.segment(p1, p0, 1, m, layer);
    return;
  }
  // dxf-parser vrací úhly ARC v radiánech. Modulo (ne smyčka) i pro obří hodnoty.
  const TAU = 2 * Math.PI;
  const start = finite(e.startAngle, 0) % TAU;
  const sweep = (((finite(e.endAngle, 0) - finite(e.startAngle, 0)) % TAU) + TAU) % TAU;
  // Stejný počátek a konec = plný kruh; mezera do EPS také (jinak by oblouk zmizel).
  if (sweep * radius <= 1e-9 || (TAU - sweep) * radius <= EPS) {
    addArc(e, m, out, true);
    return;
  }
  const at = (ang: number) => ({
    x: c.x + radius * Math.cos(ang),
    y: c.y + radius * Math.sin(ang),
  });
  out.segment(at(start), at(start + sweep), bulgeOf(sweep), m, layer);
}

function addPolyline(e: Entity, m: Affine, out: Collector) {
  const layer = String(e.layer ?? '0');
  if (e.isPolyfaceMesh || e.is3dPolygonMesh) {
    out.count(out.unsupported, 'POLYLINE (síť)');
    return;
  }
  if (e.incomplete === true || e.invalidVertex === true) {
    const points = (e.vertices as unknown[])
      .filter(isPoint)
      .map((v) => applyAffine(m, v))
      .filter(isPoint);
    out.invalidPolylines.push({ points, layer });
    const p = points[0];
    const where = p ? ` u bodu (${p.x.toFixed(2)}, ${p.y.toFixed(2)})` : '';
    const problem =
      e.incomplete === true ? 'méně vrcholů, než sama uvádí' : 'neúplný nebo neplatný vrchol';
    out.errorOnce(`LWPOLYLINE na hladině „${layer}“${where} má ${problem} – křivka vynechána.`);
    return;
  }
  type V = { x?: number; y?: number; bulge?: number; splineControlPoint?: boolean };
  const raw = (Array.isArray(e.vertices) ? (e.vertices as V[]) : []).filter(
    (v) => !v.splineControlPoint && Number.isFinite(v.x) && Number.isFinite(v.y),
  );
  const verts = raw.map((v) => ({ x: v.x!, y: v.y!, bulge: finite(v.bulge, 0) }));
  if (verts.length < 2) {
    out.warnOnce(`${e.type} s méně než dvěma vrcholy byla přeskočena.`);
    return;
  }
  const closed = e.shape === true;
  const n = verts.length;
  const count = closed ? n : n - 1;
  for (let i = 0; i < count; i++) {
    const v = verts[i]!;
    const w = verts[(i + 1) % n]!;
    out.segment(v, w, v.bulge, m, layer);
  }
}

function addEllipse(e: Entity, m: Affine, out: Collector) {
  const layer = String(e.layer ?? '0');
  const ratio = finite(e.axisRatio, 0);
  const axis = isPoint(e.majorAxisEndPoint) ? e.majorAxisEndPoint : { x: 0, y: 0 };
  if (!isPoint(e.center) || !(Math.hypot(axis.x, axis.y) > 0) || !(ratio > 0)) {
    out.warnOnce('ELLIPSE s neplatnými parametry byla přeskočena.');
    return;
  }
  const c = e.center;
  const M = axis;
  // Vedlejší osa = poměr · (N × M); pro N = (0, 0, ±1) je to ±(−My, Mx).
  const nz = extrusionOf(e).z < 0 ? -1 : 1;
  const minor = { x: -nz * ratio * M.y, y: nz * ratio * M.x };
  const TAU = 2 * Math.PI;
  const major = Math.hypot(M.x, M.y);
  let t0 = finite(e.startParam, 0) % TAU;
  const span = (((finite(e.endParam, TAU) - finite(e.startParam, 0)) % TAU) + TAU) % TAU;
  let t1 = t0 + span;
  const full = span * major <= 1e-9 || (TAU - span) * major <= EPS;
  if (full) {
    t0 = 0;
    t1 = 2 * Math.PI;
  }
  const f = (t: number) => ({
    x: c.x + M.x * Math.cos(t) + minor.x * Math.sin(t),
    y: c.y + M.y * Math.cos(t) + minor.y * Math.sin(t),
  });
  const pts = approximateCurve(f, t0, t1, out.localTol(m), 16);
  if (full) pts.pop();
  out.polyline(pts, full, m, layer);
}

function addSpline(e: Entity, m: Affine, out: Collector) {
  const layer = String(e.layer ?? '0');
  const ctrl = (e.controlPoints as Point[] | undefined) ?? [];
  const knots = (e.knots as number[] | undefined) ?? [];
  const fit = (e.fitPoints as Point[] | undefined) ?? [];
  const p = Math.round(finite(e.degree, 3));
  const closed = (finite(e.flags, 0) & 1) !== 0;
  const n = ctrl.length;
  if (n >= 2 && p >= 1 && knots.length === n + p + 1) {
    const w = e.weights as number[] | undefined;
    const weights = w && w.length === n && w.every((x) => x > 0) ? w : null;
    if (!weights && (finite(e.flags, 0) & 4) !== 0) {
      out.warnOnce('Racionální SPLINE nemá platné váhy – vyhodnocen jako neracionální.');
    }
    const pts: Point[] = [];
    // Každý nenulový úsek uzlového vektoru zvlášť (spojitost se v uzlech může lámat).
    for (let k = p; k < n; k++) {
      const a = knots[k]!;
      const b = knots[k + 1]!;
      if (!(b > a)) continue;
      const span = approximateCurve(
        (t) => nurbsPoint(p, knots, ctrl, weights, t),
        a,
        b,
        out.localTol(m),
        4,
      );
      // Bez rozbalení do argumentů – úsek může mít statisíce bodů.
      for (let i = pts.length > 0 ? 1 : 0; i < span.length; i++) pts.push(span[i]!);
    }
    if (pts.length >= 2) {
      out.polyline(pts, false, m, layer);
      return;
    }
  }
  if (fit.length >= 2) {
    out.warnOnce('SPLINE bez platných řídicích bodů – použity body proložení (fit points).');
    out.polyline(fit, closed, m, layer);
    return;
  }
  out.warnOnce('SPLINE s neplatnými daty byl přeskočen.');
}

/**
 * Projde entity s transformací `m`. `inherited` = vrstva nadřazeného INSERT:
 * entity bloku na vrstvě „0" ji přebírají (jako v AutoCADu).
 */
function walk(
  entities: readonly Entity[],
  m: Affine,
  ctx: Context,
  stack: readonly string[],
  inherited: string | null,
) {
  const { out } = ctx;
  for (const raw of entities) {
    if (out.overflow) return;
    if (raw.inPaperSpace === true) continue;
    const type = String(raw.type);
    const own = decodeDxfUnicode(String(raw.layer ?? '0'));
    const layer = own === '0' && inherited !== null ? inherited : own;
    if (IGNORED.has(type)) {
      out.count(out.ignored, type);
      const shown = raw.visible !== false && !ctx.hiddenLayers.has(layer);
      if ((type === 'TEXT' || type === 'MTEXT') && shown) addText(raw, m, out, layer);
      continue;
    }
    if (raw.visible === false || ctx.hiddenLayers.has(layer)) {
      out.hidden++;
      continue;
    }
    const e: Entity = layer === raw.layer ? raw : { ...raw, layer };
    // Souřadnice rovinných entit jsou v OCS; ELLIPSE a SPLINE jsou ve WCS,
    // ale i u nich musí normála mířit v ose Z, jinak průmět není tvar dílu.
    const ocs = type === 'LINE' || e.is3dPolyline === true ? IDENTITY : ocsMatrix(e);
    if (!ocs) {
      out.warnOnce(`${type} leží v rovině mimo XY (natočená normála) – přeskočeno.`);
      continue;
    }
    const planar = ['ARC', 'CIRCLE', 'LWPOLYLINE', 'POLYLINE', 'INSERT'].includes(type);
    const mo = planar ? compose(m, ocs) : m;
    switch (type) {
      case 'LINE': {
        const v = e.vertices as Point[] | undefined;
        if (v && isPoint(v[0]) && isPoint(v[1])) out.segment(v[0], v[1], 0, m, layer);
        else out.warnOnce('LINE s neplatnými daty byla přeskočena.');
        break;
      }
      case 'ARC':
        addArc(e, mo, out, false);
        break;
      case 'CIRCLE':
        addArc(e, mo, out, true);
        break;
      case 'LWPOLYLINE':
      case 'POLYLINE':
        addPolyline(e, mo, out);
        break;
      case 'ELLIPSE':
        addEllipse(e, m, out);
        break;
      case 'SPLINE':
        addSpline(e, m, out);
        break;
      case 'INSERT':
        addInsert(e, mo, ctx, stack, layer);
        break;
      default:
        out.count(out.unsupported, type);
    }
  }
}

function addInsert(e: Entity, m: Affine, ctx: Context, stack: readonly string[], layer: string) {
  const name = String(e.name ?? '');
  // Jen vlastní klíče – blok „constructor" by jinak našel vlastnost prototypu.
  const block = Object.hasOwn(ctx.blocks, name) ? ctx.blocks[name] : undefined;
  if (!block) {
    ctx.out.warnOnce(`Blok „${name}" ve výkresu chybí – vložení přeskočeno.`);
    return;
  }
  if ((finite(block.type, 0) & 4) !== 0) {
    ctx.out.warnOnce(`Blok „${name}" je externí reference (XREF) – její obsah se nenačte.`);
    return;
  }
  if (stack.includes(name) || stack.length >= MAX_BLOCK_DEPTH) {
    ctx.out.warnOnce(`Blok „${name}" je vnořen příliš hluboko nebo sám do sebe – přeskočen.`);
    return;
  }
  const pos = isPoint(e.position) ? e.position : { x: 0, y: 0 };
  const base = isPoint(block.position) ? block.position : { x: 0, y: 0 };
  const sx = finite(e.xScale, 1);
  const sy = finite(e.yScale, 1);
  const rot = finite(e.rotation, 0);
  const cols = Math.max(1, Math.round(finite(e.columnCount, 1)));
  const rows = Math.max(1, Math.round(finite(e.rowCount, 1)));
  const dc = finite(e.columnSpacing, 0);
  const dr = finite(e.rowSpacing, 0);
  if (cols * rows > MAX_ARRAY) {
    ctx.out.warnOnce(
      `Pole vložení bloku „${name}" má ${cols} × ${rows} kopií (víc než ${MAX_ARRAY}) – přeskočeno.`,
    );
    return;
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // Pole: posun ve směru otočeného bloku, před měřítkem.
      const t = compose(
        m,
        translation(pos.x, pos.y),
        rotation(rot),
        translation(c * dc, r * dr),
        scaling(sx, sy),
        translation(-base.x, -base.y),
      );
      walk(block.entities ?? [], t, ctx, [...stack, name], layer);
    }
  }
}

/** Text DXF z bajtů: UTF-8 (AutoCAD 2007+), jinak Windows-1250. */
function decode(data: string | ArrayBuffer | Uint8Array): string {
  if (typeof data === 'string') return data;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1250').decode(bytes);
  }
}

/** Typy entit, které parser přeskočí bez obsluhy (dxf-parser je nehlásí). */
function unhandledTypes(text: string): Map<string, number> {
  const known = new Set([...PARSER_TYPES, ...IGNORED, 'CIRCLE', 'ELLIPSE', 'SPLINE']);
  const lines = text.split(/\r\n|\r|\n/);
  const counts = new Map<string, number>();
  let section = '';
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = lines[i]!.trim();
    const value = lines[i + 1]!.trim();
    if (code === '0' && value === 'SECTION') {
      section = lines[i + 3]?.trim() ?? '';
      i += 2;
      continue;
    }
    if (code !== '0' || (section !== 'ENTITIES' && section !== 'BLOCKS')) continue;
    if (value === '' || STRUCTURE.has(value) || known.has(value)) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

/** Výkres končí dvojicí 0/EOF (za ní smí být jen prázdné řádky). */
const HAS_EOF = /(^|[\r\n])[ \t]*0[ \t]*(\r\n|\r|\n)[ \t]*EOF\s*$/;

/** Useknutý výkres se doplňuje, jen vypadá-li jako DXF (má aspoň začátek sekce). */
const HAS_SECTION = /(^|[\r\n])[ \t]*0[ \t]*(\r\n|\r|\n)[ \t]*SECTION[ \t]*(\r|\n)/;

/**
 * Doplnění useknutého výkresu: za celou dvojicí, za osamělým kódem 0 a za
 * kódem bez hodnoty – vždy mimo sekci, uvnitř sekce (chybí i ENDSEC)
 * a uvnitř bloku (chybí i ENDBLK).
 */
const EOF_ENDINGS = ['0\n', '', '0\n0\n'].flatMap((start) =>
  ['EOF\n', 'ENDSEC\n0\nEOF\n', 'ENDBLK\n0\nENDSEC\n0\nEOF\n'].map((end) => start + end),
);

/** Sekce, uvnitř které text výkresu končí (bez ENDSEC), jinak prázdný řetězec. */
function openSection(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  let section = '';
  for (let i = 0; i + 1 < lines.length; i += 2) {
    if (lines[i]!.trim() !== '0') continue;
    const value = lines[i + 1]!.trim();
    if (value === 'SECTION') section = lines[i + 3]?.trim() ?? '';
    else if (value === 'ENDSEC') section = '';
  }
  return section;
}

const formatList = (map: ReadonlyMap<string, number>) =>
  [...map].map(([t, n]) => `${t} (${n})`).join(', ');

/**
 * Přečte DXF a převede geometrii na segmenty v mm (WCS). Rozvine bloky
 * (INSERT včetně polí), převede OCS, elipsy a splajny aproximuje úsečkami.
 * Texty, kóty, šrafy apod. přeskočí (hlásí ve varování).
 */
export function readDxf(
  data: string | ArrayBuffer | Uint8Array,
  opts: DxfReadOptions = {},
): DxfReadResult {
  const mm: DxfUnits = { code: 4, name: 'mm', toMm: 1 };
  const text = decode(data);
  if (text.startsWith('AutoCAD Binary DXF')) {
    return fail(mm, 'Binární DXF není podporované – uložte výkres jako ASCII DXF.');
  }
  if (text.trim() === '') return fail(mm, 'Soubor je prázdný.');
  const warnings: string[] = [];
  let dxf: ReturnType<DxfParser['parseSync']> | undefined;
  // Výkres bez ukončení (0/EOF) dxf-parser odmítne celý: zkusit ho doplnit –
  // i za kódem, kterému chybí hodnota (soubor useknutý uprostřed dvojice).
  let failure = '';
  const parse = (source: string) => {
    try {
      dxf = createParser().parseSync(source);
    } catch (e) {
      failure ||= e instanceof Error ? e.message : String(e);
    }
  };
  // Sekce, ve které soubor bez ukončení končí – zjistit před čtením.
  const section = HAS_EOF.test(text) ? '' : openSection(text.trimEnd());
  // Konec v hlavičce nebo tabulkách se nedoplňuje: geometrie tam není
  // a dxf-parser se na doplněném konci uvnitř tabulky hladin zacyklí.
  // Konec uvnitř bloků také ne – neúplný blok by dal tiše jiný díl.
  if (section !== '' && section !== 'ENTITIES' && section !== 'OBJECTS') {
    return fail(
      mm,
      section === 'BLOCKS'
        ? 'Soubor je useknutý uprostřed bloků (chybí ukončení EOF) – výkres je neúplný a nelze ho načíst.'
        : 'Soubor DXF nelze přečíst: soubor je neúplný.',
    );
  }
  parse(text);
  const errors: string[] = [];
  if (!dxf && !HAS_EOF.test(text) && HAS_SECTION.test(text)) {
    const body = text.trimEnd();
    for (const end of EOF_ENDINGS) {
      parse(`${body}\n${end}`);
      if (dxf) break;
    }
    const parsed = dxf as ReturnType<DxfParser['parseSync']> | undefined;
    if (parsed && section === 'ENTITIES') {
      // Konec uprostřed entit: poslední entita je nejspíš neúplná (uzavřená
      // křivka bez části vrcholů by dala tiše jiný díl) – vynechat.
      parsed.entities?.pop();
      errors.push(
        'Soubor je useknutý uprostřed výkresu (chybí ukončení EOF) – poslední entita byla vynechána a další část výkresu chybí.',
      );
    } else if (parsed) {
      warnings.push('Soubor nemá ukončení (EOF) – je nejspíš neúplný, část výkresu může chybět.');
    }
  }
  if (!dxf) {
    const reason = /after EOF|EOF group not read/i.test(failure) ? 'soubor je neúplný' : failure;
    return fail(mm, `Soubor DXF nelze přečíst${reason ? `: ${reason}` : '.'}`);
  }

  const code = Number(dxf.header?.$INSUNITS ?? 0);
  let units: DxfUnits;
  const known = UNITS[code];
  if (known) {
    units = { code, name: known[0], toMm: known[1] };
  } else if (code === 0 || !Number.isFinite(code)) {
    units = { code: 0, name: 'mm', toMm: 1 };
    warnings.push('Výkres nemá uvedené jednotky ($INSUNITS) – předpokládám milimetry.');
  } else {
    units = { code, name: 'mm', toMm: 1 };
    warnings.push(`Nepodporované jednotky výkresu ($INSUNITS = ${code}) – předpokládám milimetry.`);
  }

  const tol = opts.curveTolerance;
  const out = new Collector(
    typeof tol === 'number' && Number.isFinite(tol)
      ? Math.min(MAX_CURVE_TOL, Math.max(MIN_CURVE_TOL, tol))
      : DEFAULT_CURVE_TOLERANCE,
  );
  const blocks = (dxf.blocks ?? {}) as unknown as Record<string, Block>;
  const layers = (dxf.tables?.layer?.layers ?? {}) as Record<
    string,
    { frozen?: boolean; visible?: boolean }
  >;
  const hiddenLayers = new Set(
    Object.entries(layers)
      .filter(([, l]) => l.frozen === true || l.visible === false)
      .map(([name]) => decodeDxfUnicode(name)),
  );
  walk(
    (dxf.entities ?? []) as unknown as Entity[],
    scaling(units.toMm),
    { blocks, out, hiddenLayers },
    [],
    null,
  );

  if (out.overflow) {
    return fail(
      units,
      `Výkres je příliš rozsáhlý (víc než ${MAX_SEGMENTS.toLocaleString('cs-CZ')} segmentů) – import přerušen.`,
    );
  }
  warnings.push(...out.warnings);
  if (out.hidden > 0) {
    warnings.push(
      `Přeskočeny skryté entity (neviditelné nebo na vypnuté či zamrzlé vrstvě): ${out.hidden}.`,
    );
  }
  const unknown = unhandledTypes(text);
  if (unknown.size > 0) {
    warnings.push(
      `Nepodporované entity přeskočeny – rozložte je v CADu na čáry a oblouky: ${formatList(unknown)}.`,
    );
  }
  if (out.ignored.size > 0)
    warnings.push(`Přeskočeny entity bez geometrie dílu: ${formatList(out.ignored)}.`);
  if (out.unsupported.size > 0)
    warnings.push(`Nepodporované entity přeskočeny: ${formatList(out.unsupported)}.`);
  errors.push(...out.errors);
  if (out.segments.length === 0) errors.push('Výkres neobsahuje žádnou geometrii dílu.');
  return {
    ok: true,
    segments: out.segments,
    texts: out.texts,
    units,
    warnings,
    errors,
    ...(out.invalidPolylines.length && { invalidPolylines: out.invalidPolylines }),
  };
}

function fail(units: DxfUnits, message: string): DxfReadResult {
  return { ok: false, segments: [], texts: [], units, warnings: [], errors: [message] };
}
