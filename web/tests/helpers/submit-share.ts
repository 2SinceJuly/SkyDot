import { type Page } from '@playwright/test';
type SharedFile = { name: string; mimeType: string; buffer: Buffer };

/** Submit a top-level, multipart navigation to the installed manifest action,
 * using the same field names and response path as an OS share target. */
export async function submitShare(
  page: Page,
  action: string,
  fields: Record<string, string>,
  files: SharedFile[] = [],
) {
  await page.waitForFunction(async (action) => {
    const reg = await navigator.serviceWorker?.getRegistration(action);
    return (
      reg?.scope === new URL('./', action).href &&
      reg.active?.state === 'activated'
    );
  }, action);
  await page.evaluate(
    ({ action, fields }) => {
      const form = document.createElement('form');
      form.id = 'test-system-share';
      form.action = action;
      form.method = 'post';
      form.enctype = 'multipart/form-data';
      for (const [key, value] of Object.entries(fields)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = key;
        input.value = value;
        form.append(input);
      }
      const input = document.createElement('input');
      input.type = 'file';
      input.name = 'images';
      input.multiple = true;
      form.append(input);
      document.body.append(form);
    },
    { action, fields },
  );
  if (files.length)
    await page
      .locator('#test-system-share input[type=file]')
      .setInputFiles(files);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.evaluate(() => {
      (
        document.getElementById('test-system-share') as HTMLFormElement
      ).requestSubmit();
    }),
  ]);
}
