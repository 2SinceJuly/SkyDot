import { expect, type Page } from '@playwright/test';

/** Read a named status from the same handoff sheet used on both devices. */
export async function expectSessionStatus(
  page: Page,
  text: string,
  connection = false,
) {
  await page.getByRole('button', { name: '跨设备接续', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: '跨设备接续' });
  if (connection)
    await expect(sheet.getByText(text, { exact: true })).toBeVisible();
  else
    await expect(
      sheet.getByRole('status', { name: '持久执行状态' }),
    ).toContainText(text);
  await page.keyboard.press('Escape');
  await expect(sheet).not.toBeVisible();
}
