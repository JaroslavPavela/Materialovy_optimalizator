import * as Comlink from 'comlink';
import type { NestingInput } from '../core/model.ts';
import type { NestOutcome, NestProgress } from '../core/nesting/nest.ts';
import type { DxfPartsResult } from '../core/import/dxf-parts.ts';
import type { ExportFile } from '../core/export/files.ts';
import type { DxfExportRequest, DxfImportOptions, NestingService } from './service.ts';

/** Klient pro UI: výpočet vždy ve Web Workeru, nikdy v UI vlákně. */
export interface NestingClient {
  nest(input: NestingInput, onProgress?: (p: NestProgress) => void): Promise<NestOutcome>;
  /** Zastaví výpočet; `nest` se vrátí s nejlepším dosavadním výsledkem. */
  stop(): Promise<void>;
  /** Díly z DXF nebo DWG – čtení probíhá ve workeru. */
  importDrawing(
    fileName: string,
    data: ArrayBuffer,
    opts: DxfImportOptions,
  ): Promise<DxfPartsResult>;
  /** DXF 2000/2018 – zápis probíhá ve workeru. */
  writeDxf(request: DxfExportRequest): Promise<ExportFile[]>;
  /** Okamžitě ukončí worker. Nový vznikne až při dalším požadavku. */
  abort(): void;
  /** Ukončí worker natrvalo. */
  dispose(): void;
}

export class NestingAbortedError extends Error {
  constructor() {
    super('Výpočet byl zrušen.');
    this.name = 'NestingAbortedError';
  }
}

export function createNestingClient(): NestingClient {
  type Remote = Comlink.Remote<NestingService>;
  let active: { worker: Worker; remote: Remote } | null = null;
  let disposed = false;
  const pending = new Set<(reason: Error) => void>();

  const shutdown = (error: Error) => {
    const previous = active;
    active = null;
    previous?.worker.terminate();
    for (const reject of pending) reject(error);
    pending.clear();
  };

  const connect = (): Remote => {
    if (disposed) throw new NestingAbortedError();
    if (active) return active.remote;
    const worker = new Worker(new URL('./nesting.worker.ts', import.meta.url), { type: 'module' });
    // Chybějící skript se nesmí znovu načítat ve smyčce bez zásahu uživatele.
    const crashed = (e: Event) => {
      if (worker !== active?.worker) return;
      const detail = e instanceof ErrorEvent && e.message ? ` (${e.message})` : '';
      shutdown(new Error(`Výpočetní vlákno selhalo${detail}. Zkuste akci zopakovat.`));
    };
    worker.addEventListener('error', crashed);
    worker.addEventListener('messageerror', crashed);
    active = { worker, remote: Comlink.wrap<NestingService>(worker) };
    return active.remote;
  };

  const tracked = <T>(call: (remote: Remote) => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const result = call(connect());
      pending.add(reject);
      result.then(resolve, reject).finally(() => pending.delete(reject));
    });

  return {
    nest(input, onProgress) {
      return tracked<NestOutcome>((remote) =>
        remote.nest(input, onProgress ? Comlink.proxy(onProgress) : undefined),
      );
    },
    async stop() {
      // Při pádu se chyba zobrazí z běžícího nest(). Stop nesmí spustit další worker.
      if (active) await tracked((remote) => remote.stop()).catch(() => undefined);
    },
    importDrawing(fileName, data, opts) {
      return tracked((remote) => remote.importDrawing(fileName, data, opts));
    },
    writeDxf(request) {
      return tracked((remote) => remote.writeDxf(request));
    },
    abort() {
      shutdown(new NestingAbortedError());
    },
    dispose() {
      disposed = true;
      shutdown(new NestingAbortedError());
    },
  };
}
