import { expect, test } from '@playwright/test';
import { DEFAULT_NESTING_PARAMS } from '../../src/core/model.ts';
import { serializeProject } from '../../src/core/project.ts';
import { AUTOSAVE_DELAY_MS } from '../../src/storage/persistence.ts';
import { fillFields, TEST_SHEET_AND_PART } from './zadani.ts';

test('po Enteru i kliknutí na výpočet se obnoví hodnoty použité v plánu', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  await fillFields(page, TEST_SHEET_AND_PART);
  const count = page.getByLabel('Počet dílu 1');
  await count.fill('-3');
  await count.press('Enter');
  await expect(count).toHaveValue('1');
  const width = page.getByLabel('Šířka dílu 1');
  await width.fill('chyba');
  await page.getByRole('button', { name: 'Vypočítat' }).click();
  await expect(width).toHaveValue('500');
  await expect(page.getByText('1 / 1 ks', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'CSV seznam dílů' })).toBeEnabled();
});

test('chybný CSV nepřepíše ani automaticky uloženou kopii', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  const part = page.getByLabel('Název dílu 1');
  await part.fill('Původní');
  await part.press('Tab');
  await page.waitForTimeout(AUTOSAVE_DELAY_MS + 250);
  await page.reload();
  await expect(part).toHaveValue('Původní');
  await page.getByLabel('Soubory s díly').setInputFiles({
    name: 'chyba.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('name;width;height;quantity\nA;x;30;1'),
  });
  await expect(page.locator('.import-report .errors')).toHaveText('Řádek 2: šířka „x" není číslo.');
  await expect(part).toHaveValue('Původní');
  await page.waitForTimeout(AUTOSAVE_DELAY_MS + 250);
  await page.reload();
  await expect(part).toHaveValue('Původní');
});

for (const type of ['csv', 'json'] as const) {
  test('nový projekt zruší nedokončené čtení ' + type, async ({ page }) => {
    await page.addInitScript(() => {
      const gate = new Promise<void>((resolve) =>
        window.addEventListener('finish-read', () => resolve(), { once: true }),
      );
      for (const method of ['arrayBuffer', 'text'] as const) {
        const original = File.prototype[method];
        Object.defineProperty(File.prototype, method, {
          value: async function (this: File) {
            const data = await original.bind(this)();
            document.body.dataset.reading = 'yes';
            await gate;
            document.body.dataset.reading = 'done';
            return data;
          },
        });
      }
    });
    await page.goto('/');
    const json = serializeProject(
      {
        parts: [{ id: 'a', name: 'Starý', width: 100, height: 50, quantity: 1, rotation: 'ortho' }],
        sheets: [
          {
            id: 's',
            name: 'S',
            width: 500,
            height: 300,
            stock: null,
            margin: 0,
            forbiddenZones: [],
          },
        ],
        params: DEFAULT_NESTING_PARAMS,
      },
      new Date(),
    );
    const csv = type === 'csv';
    await page.getByLabel(csv ? 'Soubory s díly' : 'Soubor projektu JSON').setInputFiles({
      name: 'stary.' + type,
      mimeType: csv ? 'text/csv' : 'application/json',
      buffer: Buffer.from(csv ? 'Starý;100;50;1' : json),
    });
    await expect(page.locator('body')).toHaveAttribute('data-reading', 'yes');
    await page.getByRole('button', { name: 'Nový projekt' }).click();
    await page.getByRole('button', { name: 'Ano, nový projekt' }).click();
    await page.evaluate(() => window.dispatchEvent(new Event('finish-read')));
    await expect(page.locator('body')).toHaveAttribute('data-reading', 'done');
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(page.getByLabel('Název dílu 1')).toHaveCount(0);
    await expect(page.getByText(/stary\.(csv|json)/)).toHaveCount(0);
  });
}

test('při nedostupnosti IndexedDB zůstane varování i možnost uložit JSON', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
  await page.goto('/');
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  await expect(page.getByRole('alert')).toContainText('Automatické ukládání není dostupné');
  await expect(page.getByText(/ukládá automaticky/)).toHaveCount(0);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Uložit jako JSON' }).click();
  expect((await download).suggestedFilename()).toMatch(/\.json$/);
});

test('po chybě zápisu do IndexedDB varování zmizí až po úspěšném zápisu', async ({ page }) => {
  await page.addInitScript(() => {
    const original = IDBObjectStore.prototype.put;
    let fail = true;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'projects' && fail) {
        fail = false;
        throw new DOMException('Plno', 'QuotaExceededError');
      }
      return original.apply(this, args);
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  await expect(page.getByRole('alert')).toContainText('Automatické uložení změn selhalo');
  await expect(page.getByText(/ukládá automaticky/)).toHaveCount(0);
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  await expect(page.getByText(/ukládá automaticky/)).toBeVisible({ timeout: 8000 });
  await page.reload();
  await expect(page.getByLabel('Název dílu 2')).toBeVisible();
});

test('nedostupný worker se po chybě spustí znovu až dalším kliknutím', async ({ page }) => {
  let requests = 0;
  await page.route(/\/nesting\.worker-[^/]+\.js$/, async (route) => {
    requests++;
    if (requests === 1) await route.abort();
    else await route.continue();
  });
  await page.goto('/');
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  const calculate = page.getByRole('button', { name: 'Vypočítat' });
  await calculate.click();
  await expect(page.getByRole('alert')).toContainText('Výpočetní vlákno selhalo');
  await page.waitForTimeout(500);
  expect(requests).toBe(1);
  await calculate.click();
  await expect(page.getByTestId('utilization')).toBeVisible();
  expect(requests).toBe(2);
});
