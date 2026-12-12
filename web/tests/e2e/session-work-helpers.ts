import { expect, type Page } from '@playwright/test';

/** Check the server-backed state and close the same continuity sheet a user opens. */
export async function expectSessionStatus(page: Page, status: string) {
  await page.getByRole('button', { name: '跨设备接续', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: '跨设备接续', exact: true });
  const summary = sheet.getByRole('status', {
    name: '持久执行状态',
    exact: true,
  });
  await expect(summary).toBeVisible();
  await expect(summary).toContainText(status);
  await page.keyboard.press('Escape');
  await expect(sheet).not.toBeVisible();
}
