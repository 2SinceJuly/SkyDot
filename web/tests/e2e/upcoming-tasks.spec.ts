import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

for (const [width, height, timezoneId, firstDayCount] of [
  [1440, 900, 'Asia/Shanghai', 1],
  [390, 844, 'America/Los_Angeles', 2],
] as const) {
  test(`upcoming tasks use persisted next runs and the browser calendar (${timezoneId})`, async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const f = await botHandoffHttpFixture();
    const context = await browser.newContext({
      viewport: { width, height },
      timezoneId,
      isMobile: width === 390,
      hasTouch: width === 390,
    });
    try {
      const year = new Date().getUTCFullYear() + 1;
      const createTask = async (prompt: string, at: string) => {
        const result = await f.json<{ taskId: string }>(
          await f.call('/api/tasks', 'POST', {
            prompt,
            schedule_type: 'once',
            schedule_value: `${year}-${at}Z`,
          }),
        );
        return result.taskId;
      };
      const early = '复核周报';
      const middle = '准备晨会';
      const late = '发送周报';
      await createTask(early, '02-10T15:45:00');
      await createTask(late, '02-11T09:00:00');
      await createTask(middle, '02-10T16:15:00');

      // Existing definitions can outlive their last usable trigger.
      const ended = await createTask('已完成的委托', '02-12T00:00:00');
      const invalid = await createTask('旧的无效日期', '02-12T00:00:00');
      const unscheduled = await createTask(
        '没有下次执行时间',
        '02-12T00:00:00',
      );
      const db = new Database(path.join(f.root, 'data/db/messages.db'));
      try {
        db.prepare(
          "UPDATE scheduled_tasks SET status = 'completed' WHERE id = ?",
        ).run(ended);
        const setNext = db.prepare(
          'UPDATE scheduled_tasks SET next_run = ? WHERE id = ?',
        );
        setNext.run('invalid-date', invalid);
        setNext.run(null, unscheduled);
      } finally {
        db.close();
      }

      expect(
        (
          await context.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).ok(),
      ).toBe(true);
      const page = await context.newPage();
      await page.goto(f.origin + '/tasks');
      const current = page.getByRole('tab', { name: /当前任务/ });
      const upcoming = page.getByRole('tab', { name: '即将执行' });
      const articles = page.getByRole('article');
      await expect(articles).toHaveCount(6);
      await page.screenshot({
        path: test.info().outputPath('current.png'),
        scale: 'css',
      });
      await upcoming.click();
      await expect(articles).toHaveCount(3);
      await expect(articles.first()).toContainText(early);
      await expect(articles.first().locator('time')).toHaveText(
        timezoneId === 'Asia/Shanghai' ? '23:45:00' : '07:45:00',
      );
      await expect(articles.nth(1)).toContainText(middle);
      await expect(articles.last()).toContainText(late);
      if (width === 1440) {
        const member = {
          username: 'agenda_member',
          password: 'Tasks9!' + randomUUID(),
        };
        await f.json(
          await f.call('/api/admin/users', 'POST', {
            ...member,
            role: 'member',
            must_change_password: false,
          }),
        );
        const other = await browser.newPage();
        try {
          expect(
            (
              await other.request.post(f.origin + '/api/auth/login', {
                data: member,
              })
            ).ok(),
          ).toBe(true);
          expect(
            (
              await other.request.post(f.origin + '/api/tasks', {
                data: {
                  prompt: '我的读书计划',
                  schedule_type: 'once',
                  schedule_value: `${year}-02-11T09:00:00Z`,
                },
              })
            ).ok(),
          ).toBe(true);
          await other.goto(f.origin + '/tasks?view=upcoming');
          await expect(other.getByRole('article')).toHaveCount(1);
          await expect(other.getByRole('article')).toContainText(
            '我的读书计划',
          );
        } finally {
          await other.close();
        }
      }
      await expect(
        page.getByRole('region', { name: /2月10日/ }).getByRole('article'),
      ).toHaveCount(firstDayCount);
      await expect(
        page.getByRole('region', { name: /2月11日/ }).getByRole('article'),
      ).toHaveCount(3 - firstDayCount);

      for (const theme of ['light', 'dark']) {
        await page.evaluate(
          (mode) => localStorage.setItem('skydot-theme', mode),
          theme,
        );
        await page.reload();
        await expect(upcoming).toHaveAttribute('aria-selected', 'true');
        await expect(articles).toHaveCount(3);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
        await page.screenshot({
          path: test.info().outputPath(`upcoming-${width}-${theme}.png`),
          scale: 'css',
        });
      }

      const search = page.getByRole('textbox', { name: '搜索定时任务' });
      await search.fill('周报');
      await expect(articles).toHaveCount(2);
      await search.fill('不存在的委托');
      await expect(page.getByText('没有匹配的日程')).toBeVisible();
      await page.getByRole('button', { name: '清除搜索' }).click();
      const row = (title: string) => articles.filter({ hasText: title });
      await row(early).getByRole('button', { name: '展开任务详情' }).click();
      await expect(row(early).getByText('调度类型')).toBeVisible();
      page.on('dialog', (dialog) => dialog.accept());
      await row(early).getByRole('button', { name: '暂停后续计划' }).click();
      await expect(row(early)).toHaveCount(0);
      await current.click();
      await row(early).getByRole('button', { name: '恢复后续计划' }).click();
      await expect(
        row(early).getByRole('button', { name: '暂停后续计划' }),
      ).toBeVisible();
      await upcoming.click();
      await expect(articles.first()).toContainText(early);

      await row(late).getByRole('button', { name: '将任务移到回收站' }).click();
      await page
        .getByRole('alertdialog')
        .getByRole('button', { name: '移到回收站' })
        .click();
      await expect(row(late)).toHaveCount(0);
      for (const title of [early, middle]) {
        await row(title).getByRole('button', { name: '暂停后续计划' }).click();
        await expect(row(title)).toHaveCount(0);
      }
      await page.reload();
      await expect(page.getByText('暂无即将执行的任务')).toBeVisible();
      expect(f.requests).toHaveLength(0);
    } finally {
      await context.close();
      await f.dispose();
    }
  });
}
