import { expect, test } from '@playwright/test';
import { fillFields, TEST_SHEET_AND_PART } from './zadani.ts';

test('zcela využitý zbytek se odepíše jednou až po potvrzení', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  await fillFields(page, {
    ...TEST_SHEET_AND_PART,
    'Šířka tabule 1': '1026',
    'Výška tabule 1': '320',
    'Okraj tabule 1': '10',
    Rozestup: '6',
  });
  const calc = page.getByRole('button', { name: 'Vypočítat' });
  await calc.click();
  await page.getByRole('button', { name: 'Uložit zbytky do skladu (1)' }).click();
  const stock = page.getByLabel('Počet tabulí 2 skladem');
  await expect(stock).toHaveValue('1');
  await calc.click();
  const deduct = page.getByRole('button', { name: 'Odepsat spotřebované zbytky (1)' });
  await expect(deduct).toBeEnabled();
  await expect(page.getByRole('tab').first()).toContainText('Zbytek');
  await expect(stock).toHaveValue('1');
  await deduct.click();
  await expect(deduct).toBeDisabled();
  await expect(stock).toHaveCount(0);
  await expect(page.getByText(/Odepsáno zbytků ze skladu: 1/)).toBeVisible();
  await calc.click();
  await expect(page.getByRole('button', { name: 'Uložit zbytky do skladu (1)' })).toBeEnabled();
  await expect(page.getByRole('tab').first()).not.toContainText('Zbytek');
});

test('zbytek tabule se uloží do skladu a další výpočet ho použije přednostně', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto('/');
  await page.getByRole('button', { name: '+ Přidat díl' }).click();
  await fillFields(page, TEST_SHEET_AND_PART);
  await page.getByRole('button', { name: 'Vypočítat' }).click();
  const save = page.getByRole('button', { name: /Uložit zbytky do skladu \(1\)/ });
  await save.click();
  await expect(page.getByText(/Přidáno tabulí ze zbytků: 1/)).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(page.getByLabel('Název tabule 2')).toHaveValue(/^Zbytek \d+ × \d+ z tabule 1/);
  await page.getByRole('button', { name: 'Vypočítat' }).click();
  await expect(page.getByRole('tab').first()).toContainText('Zbytek');
  expect(errors).toEqual([]);
});
