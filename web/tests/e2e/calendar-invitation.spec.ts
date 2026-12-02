import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('turns just the chosen calendar meeting into an editable task in its chosen Dot', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const dot = await f.json<{ jid: string }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '会议助理',
        avatar_shape: 'clover',
        avatar_color: '#10b981',
      }),
    );
    const year = new Date().getUTCFullYear() + 2;
    const novemberSunday =
      1 + ((7 - new Date(Date.UTC(year, 10, 1)).getUTCDay()) % 7);
    const start = new Date(Date.UTC(year, 10, novemberSunday, 6, 15));
    const icsStart = start
      .toISOString()
      .replace(/[-:]/g, '')
      .replace('.000', '');
    for (const [width, height, timezoneId] of [
      [1440, 900, 'America/New_York'],
      [390, 844, 'Asia/Shanghai'],
    ] as const) {
      const ctx = await browser.newContext({
        viewport: { width, height },
        timezoneId,
      });
      try {
        await ctx.addInitScript(() =>
          localStorage.setItem('skydot-theme', 'system'),
        );
        expect(
          (
            await ctx.request.post(f.origin + '/api/auth/login', {
              data: f.credentials,
            })
          ).ok(),
        ).toBe(true);
        const page = await ctx.newPage();
        await page.goto(f.origin + '/tasks');
        const create = page
          .getByRole('button', { name: '创建任务', exact: true })
          .first();
        await create.click();
        await page
          .getByRole('button', { name: '日历邀请', exact: true })
          .click();
        const file = page.getByLabel('日历邀请文件');
        const dates = [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'BEGIN:VEVENT',
          'UID:private',
          'SUMMARY:家庭约会',
          `DTSTART:${year}1215T093000Z`,
          'END:VEVENT',
          'BEGIN:VEVENT',
          'UID:work',
          'SUMMARY:跨区会议',
          'DESCRIPTION:这段资料未选择分享',
          'DTSTART:' + icsStart,
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n');
        const upload = {
          name: '会议邀请.ics',
          mimeType: 'text/calendar',
          buffer: Buffer.from(dates),
        };
        const writes: string[] = [];
        page.on('request', (request) => {
          if (request.method() === 'POST')
            writes.push(request.postData() || '');
        });
        await file.setInputFiles(upload);
        await expect(page.getByLabel('会议场次')).toContainText('跨区会议');
        await page.getByLabel('提醒时间').selectOption('5');
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme });
          await expect(page.locator('html')).toHaveClass(
            colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
          );
          await page.screenshot({
            path: test
              .info()
              .outputPath('calendar-' + width + '-' + colorScheme + '.png'),
          });
        }
        await page
          .getByRole('button', { name: '核对任务', exact: true })
          .click();
        const prompt = page.getByPlaceholder('输入任务的提示词...');
        await expect(prompt).toHaveValue(/跨区会议/);
        expect((await prompt.inputValue()).split('\n')[0]).toBe(
          '提醒我参加「跨区会议」',
        );
        expect(await prompt.inputValue()).not.toMatch(/家庭约会|这段资料/);
        if (width === 1440) {
          await page
            .locator('form')
            .getByRole('button', { name: '取消', exact: true })
            .click();
          expect(
            (await f.json<{ tasks: unknown[] }>(await f.call('/api/tasks')))
              .tasks,
          ).toHaveLength(0);
          await create.click();
          await page.getByRole('button', { name: '日历邀请' }).click();
          await file.setInputFiles(upload);
          await page.getByLabel('提醒时间').selectOption('5');
          await page.getByRole('button', { name: '核对任务' }).click();
        }
        const target = page
          .getByRole('combobox')
          .filter({ hasText: '默认工作区' });
        await target.click();
        await page.getByRole('option').filter({ hasText: '会议助理' }).click();
        if (width === 1440) await prompt.fill('提醒我参加跨区会议 ' + width);
        const confirmedPrompt = await prompt.inputValue();
        const save = page
          .locator('form')
          .getByRole('button', { name: '创建任务', exact: true });
        const wait = page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === '/api/tasks' &&
            r.request().method() === 'POST',
        );
        await save.click();
        const response = await wait;
        expect({
          status: response.status(),
          body: await response.text(),
        }).toMatchObject({ status: 200 });
        const { taskId } = await response.json();
        const { tasks } = await f.json<{
          tasks: {
            id: string;
            chat_jid: string;
            next_run: string;
            prompt: string;
          }[];
        }>(await f.call('/api/tasks'));
        expect(tasks.find((t) => t.id === taskId)).toMatchObject({
          chat_jid: dot.jid,
          next_run: new Date(start.getTime() - 5 * 60_000).toISOString(),
          prompt: confirmedPrompt,
        });
        if (width === 390)
          await expect(
            page.getByText('提醒我参加「跨区会议」', { exact: true }).first(),
          ).toBeVisible();
        expect(writes.join(' ')).not.toMatch(
          /家庭约会|这段资料|BEGIN:VCALENDAR/,
        );
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await f.dispose();
  }
});
