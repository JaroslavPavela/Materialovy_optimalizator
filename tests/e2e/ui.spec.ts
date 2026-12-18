import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { fillFields } from './zadani.ts';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/csv/${name}`, import.meta.url));

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

test('ruční zadání dílu, tabule a zóny → výpočet → náhled', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');

  await expect(page.getByRole('button', { name: 'Vypočítat' })).toBeDisabled();
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  await page.getByLabel('Název dílu 1').fill('Bok');
  await page.getByLabel('Šířka dílu 1').fill('720,5');
  await page.getByLabel('Šířka dílu 1').press('Enter');
  await page.getByLabel('Počet dílu 1').fill('6');
  await page.getByLabel('Počet dílu 1').press('Tab');
  await page.getByLabel('Rotace dílu 1').selectOption('locked');

  // Neplatná hodnota se označí a do store se nepropíše.
  await page.getByLabel('Počet dílu 1').fill('1,5');
  await page.getByLabel('Počet dílu 1').press('Enter');
  await expect(page.getByLabel('Počet dílu 1')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Počet dílu 1')).toHaveValue('6');
  await page.getByLabel('Počet dílu 1').fill('6');
  await page.getByLabel('Počet dílu 1').press('Enter');

  await page.getByRole('button', { name: '+ Zakázaná zóna' }).click();
  await page.getByLabel('Rozestup').fill('8');
  await page.getByLabel('Rozestup').press('Enter');

  await page.getByRole('button', { name: 'Vypočítat' }).click();
  await expect(page.getByTestId('utilization')).not.toHaveText('0,0 %');
  const plan = page.getByRole('img', { name: /Plán tabule/ });
  await expect(plan).toBeVisible();
  await expect(plan.locator('path.part')).toHaveCount(6);
  await expect(plan.locator('path.zone')).toHaveCount(1);
  await expect(plan.locator('text.part-label').first()).toHaveText('Bok');

  // Přiblížení, posun a návrat na celou tabuli mění výřez.
  const initial = await plan.getAttribute('viewBox');
  await page.getByRole('button', { name: 'Přiblížit' }).click();
  expect(await plan.getAttribute('viewBox')).not.toBe(initial);
  const box = (await plan.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 300);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40);
  await page.mouse.up();
  await page.getByRole('button', { name: 'Celá tabule' }).click();
  expect(await plan.getAttribute('viewBox')).toBe(initial);

  // Změna zadání po výpočtu se ohlásí.
  await page.getByLabel('Název dílu 1').fill('Bok levý');
  await expect(page.getByText('Zadání se od výpočtu změnilo')).toBeVisible();

  expect(errors).toEqual([]);
});

test('import CSV → více tabulí → přepínání záložkami', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');

  await page.getByLabel('Soubory s díly').setInputFiles(fixture('utf8-bom.csv'));
  await expect(page.getByRole('status').filter({ hasText: 'utf8-bom.csv' })).toBeVisible();
  await page.getByLabel('Šířka tabule 1').fill('1000');
  await page.getByLabel('Šířka tabule 1').press('Enter');
  await page.getByLabel('Výška tabule 1').fill('700');
  await page.getByLabel('Výška tabule 1').press('Enter');
  await page.getByRole('button', { name: 'Vypočítat' }).click();

  const tabs = page.getByRole('tab');
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  expect(await tabs.count()).toBeGreaterThan(1);
  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  const plan = page.getByRole('img', { name: /Plán tabule/ });
  await expect(plan.locator('path.part').first()).toBeVisible();
  await expect(page.getByText('Ďáblík – ozdoba').first()).toBeAttached();

  expect(errors).toEqual([]);
});

test('přehled všech tabulí → otevření tabule z přehledu', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');

  await page.getByLabel('Soubory s díly').setInputFiles(fixture('utf8-bom.csv'));
  await expect(page.getByRole('status').filter({ hasText: 'utf8-bom.csv' })).toBeVisible();
  await fillFields(page, { 'Šířka tabule 1': '1000', 'Výška tabule 1': '700' });
  // Bez seskupení má přehled kartu pro každou tabuli výsledku.
  await page.getByRole('button', { name: 'Vypočítat' }).click();
  await page.getByLabel('Seskupit stejné tabule').uncheck();
  const tabs = page.getByRole('tab');
  await expect(tabs.first()).toBeVisible();
  const count = await tabs.count();
  expect(count).toBeGreaterThan(1);
  const total = page.locator('.plan-toolbar .muted');
  await expect(total).toHaveText(`${count} ${count < 5 ? 'tabule' : 'tabulí'}`);

  await page.getByRole('button', { name: 'Všechny tabule' }).click();
  await expect(page.getByRole('button', { name: 'Všechny tabule' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(tabs).toHaveCount(0);
  await expect(page.getByRole('img', { name: /Plán tabule/ })).toHaveCount(0);
  const thumbs = page.getByRole('img', { name: /^Náhled tabule/ });
  await expect(thumbs).toHaveCount(count);
  // Každá tabule má skutečné tvary dílů; součet kusů odpovídá výsledku.
  const perSheet = await thumbs.evaluateAll((els) =>
    els.map((e) => e.querySelectorAll('path.part').length),
  );
  expect(perSheet.every((n) => n > 0)).toBe(true);
  const placed = await page.getByText(/^\d+ \/ \d+ ks$/).textContent();
  expect(perSheet.reduce((a, b) => a + b, 0)).toBe(Number(placed!.split(' ')[0]));

  // Kliknutí na druhou tabuli ji otevře v náhledu jedné tabule.
  await page.getByRole('button', { name: /^Otevřít tabuli 2\. / }).click();
  await expect(page.getByRole('button', { name: 'Jedna tabule' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  const plan = page.getByRole('img', { name: /Plán tabule/ });
  await expect(plan.locator('path.part')).toHaveCount(perSheet[1]!);

  expect(errors).toEqual([]);
});

test('velký soubor: průběh, zastavení a přepínání výběrem', async ({ page }) => {
  // 10 389 kusů: jeden krok MaxRects trvá několik sekund (výkon řeší krok 5.7).
  // Lokátory jsou CSS – getByRole s názvem počítá přístupná jména všech
  // 8000 polí tabulky dílů při každém pokusu a test by zbytečně zdržoval.
  test.setTimeout(180_000);
  const errors = collectErrors(page);
  await page.goto('/');
  const button = (text: string) => page.locator('button', { hasText: text });
  const byLabel = (label: string) => page.locator(`[aria-label="${label}"]`);

  await byLabel('Soubory s díly').setInputFiles(fixture('velky-1000-dilu.csv'));
  await button('Vypočítat').click();
  await expect(byLabel('Průběh výpočtu')).toBeVisible();
  // Po prvním kroku je k dispozici nejlepší dosavadní výsledek.
  const select = page.locator('select[aria-label="Tabule"]');
  // Při zátěži stroje (souběžné testy) trvá první krok i desítky sekund.
  await expect(select).toBeVisible({ timeout: 60_000 });
  await button('Zastavit a použít nejlepší').click();
  await expect(page.locator('.calculate [role="status"]')).toContainText('Výpočet zastaven', {
    timeout: 60_000,
  });
  await expect(button('Vypočítat')).toBeEnabled();

  await expect(byLabel('Předchozí tabule')).toBeDisabled();
  await byLabel('Další tabule').click();
  await expect(select).toHaveValue('1');
  await select.selectOption('5');
  await expect(page.locator('svg path.part').first()).toBeVisible();

  expect(errors).toEqual([]);
});

test('chybný CSV ukáže chyby s čísly řádků', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.getByLabel('Soubory s díly').setInputFiles(fixture('chyby.csv'));
  await expect(page.locator('.import-report .errors li').first()).toContainText(/řád/i);
  expect(errors).toEqual([]);
});

test('přidání dílu zkopíruje poslední díl a zvýší číslo v názvu', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');

  const add = page.getByRole('button', { name: '+ Přidat díl' });
  await add.click();
  await fillFields(page, {
    'Název dílu 1': 'Bok 9',
    'Šířka dílu 1': '720,5',
    'Výška dílu 1': '560',
    'Počet dílu 1': '3',
    'Materiál dílu 1': 'DTD',
  });
  await page.getByLabel('Rotace dílu 1').selectOption('locked');
  await add.click();

  await expect(page.getByLabel('Název dílu 2')).toHaveValue('Bok 10');
  await expect(page.getByLabel('Šířka dílu 2')).toHaveValue('720,5');
  await expect(page.getByLabel('Výška dílu 2')).toHaveValue('560');
  await expect(page.getByLabel('Počet dílu 2')).toHaveValue('3');
  await expect(page.getByLabel('Materiál dílu 2')).toHaveValue('DTD');
  await expect(page.getByLabel('Rotace dílu 2')).toHaveValue('locked');
  expect(errors).toEqual([]);
});

test('hromadná úprava: všechny díly, rozsah přes Shift, odebrání vybraných', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');

  const add = page.getByRole('button', { name: '+ Přidat díl' });
  for (let i = 0; i < 4; i++) await add.click();
  await fillFields(page, { 'Počet dílu 1': '1' });
  const bulk = page.getByRole('form', { name: 'Hromadná úprava dílů' });
  const apply = bulk.getByRole('button', { name: /^Použít na/ });

  // Bez výběru se úprava týká všech dílů; Enter v poli formulář odešle.
  await expect(apply).toHaveText('Použít na všechny (4)');
  await expect(apply).toBeDisabled();
  await bulk.getByLabel('Hromadně rotace').selectOption('flip');
  await bulk.getByLabel('Hromadně materiál').fill('Nerez');
  await bulk.getByLabel('Hromadně tloušťka').fill('1,5');
  await bulk.getByLabel('Hromadně tloušťka').press('Enter');
  for (let i = 1; i <= 4; i++) {
    await expect(page.getByLabel(`Rotace dílu ${i}`)).toHaveValue('flip');
    await expect(page.getByLabel(`Materiál dílu ${i}`)).toHaveValue('Nerez');
    await expect(page.getByLabel(`Tloušťka dílu ${i}`)).toHaveValue('1,5');
  }
  await expect(bulk.getByLabel('Hromadně rotace')).toHaveValue('');
  await expect(bulk.getByLabel('Hromadně tloušťka')).toHaveValue('');

  // Výběr rozsahu 2–4 Shift + klikem, změna jen u vybraných.
  await page.getByLabel('Vybrat díl 2').check();
  await page.getByLabel('Vybrat díl 4').click({ modifiers: ['Shift'] });
  await expect(page.getByLabel('Vybrat díl 3')).toBeChecked();
  await expect(apply).toHaveText('Použít na vybrané (3)');
  await bulk.getByLabel('Hromadně rotace').selectOption('locked');
  await bulk.getByLabel('Hromadně počet').fill('5');
  await apply.click();
  await expect(page.getByLabel('Rotace dílu 1')).toHaveValue('flip');
  await expect(page.getByLabel('Počet dílu 1')).toHaveValue('1');
  for (let i = 2; i <= 4; i++) {
    await expect(page.getByLabel(`Rotace dílu ${i}`)).toHaveValue('locked');
    await expect(page.getByLabel(`Počet dílu ${i}`)).toHaveValue('5');
  }

  await bulk.getByRole('button', { name: 'Odebrat vybrané' }).click();
  await expect(page.getByLabel('Rotace dílu 2')).toHaveCount(0);
  await expect(page.getByLabel('Rotace dílu 1')).toHaveValue('flip');
  await expect(page.getByLabel('Vybrat všechny díly')).not.toBeChecked();
  await expect(apply).toHaveText('Použít na všechny (1)');

  expect(errors).toEqual([]);
});
