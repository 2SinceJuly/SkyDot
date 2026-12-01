import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CronDate } from 'cron-parser';
import Database from '../../../src/sqlite-compat';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('opens live daily work, follows its sources and recovers from a failed refresh', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const db = new Database(path.join(f.root, 'data', 'db', 'messages.db'));
    let taskId: string, upcomingId: string, sessionId: string, jid: string;
    try {
      const home = db
        .prepare(
          'SELECT g.jid FROM registered_groups g JOIN users u ON u.id=g.created_by WHERE g.is_home=1 AND u.username=?',
        )
        .get(f.credentials.username) as { jid: string };
      jid = home.jid;
      const session = await f.json<{ session: { id: string } }>(
        await f.call(
          '/api/groups/' + encodeURIComponent(jid) + '/sessions',
          'POST',
          { name: '核对报销附件', requestId: randomUUID() },
        ),
      );
      sessionId = session.session.id;
      expect(
        db
          .prepare(
            "UPDATE product_session_runtimes SET state='blocked' WHERE session_id=?",
          )
          .run(sessionId).changes,
      ).toBe(1);
      const create = async (prompt: string, at: Date) =>
        (
          await f.json<{ taskId: string }>(
            await f.call('/api/tasks', 'POST', {
              prompt,
              schedule_type: 'once',
              schedule_value: at.toISOString(),
              context_mode: 'isolated',
              notify_channels: [],
            }),
          )
        ).taskId;
      taskId = await create(
        '整理昨天的会议纪要',
        new Date(Date.now() + 3 * 86_400_000),
      );
      const starts = Date.now();
      const nextDay = (zone: string) => {
        const day = new CronDate(starts, zone);
        day.addDay();
        return day.getTime();
      };
      const soon = new Date(
        starts +
          Math.floor(
            (Math.min(nextDay('America/New_York'), nextDay('Asia/Shanghai')) -
              starts) /
              2,
          ),
      );
      upcomingId = await create('核对今日交付清单', soon);
      db.prepare(
        "INSERT INTO task_run_logs(task_id,run_at,duration_ms,status,result) VALUES(?,?,250,'success',?)",
      ).run(
        taskId,
        new Date(Date.now() - 3600_000).toISOString(),
        '已归档三项决定和负责人',
      );
    } finally {
      db.close();
    }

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
        await page.getByRole('link', { name: '今日简报' }).click();
        await expect(
          page.getByRole('heading', { name: '今日简报' }),
        ).toBeVisible();
        await expect(
          page.getByText(timezoneId, { exact: false }),
        ).toBeVisible();
        const attention = page.getByRole('region', { name: '需要你处理' });
        const results = page.getByRole('region', { name: '运行结果' });
        const upcoming = page.getByRole('region', { name: '今天的安排' });
        await expect(
          attention.getByRole('link', { name: /核对报销附件/ }),
        ).toHaveAttribute('href', new RegExp(sessionId));
        await expect(
          results.getByRole('link', { name: /已归档三项决定/ }),
        ).toHaveAttribute('href', '/tasks?task=' + taskId);
        await expect(
          upcoming.getByRole('link', { name: /核对今日交付清单/ }),
        ).toHaveAttribute('href', '/tasks?task=' + upcomingId);
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme });
          await expect(page.locator('html')).toHaveClass(
            colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
          );
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          await page.screenshot({
            path: test
              .info()
              .outputPath('briefing-' + width + '-' + colorScheme + '.png'),
            fullPage: true,
          });
        }
        await results.getByRole('link').click();
        await expect(
          page.getByRole('heading', { name: '整理昨天的会议纪要' }),
        ).toBeVisible();
        await expect(
          page.getByText('已归档三项决定和负责人', { exact: false }).first(),
        ).toBeVisible();
        await page.getByRole('link', { name: '返回今日简报' }).click();
        await upcoming.getByRole('link').click();
        await expect(
          page.getByRole('heading', { name: '核对今日交付清单' }),
        ).toBeVisible();
        await page.goBack();
        await attention.getByRole('link').click();
        await expect(page).toHaveURL(new RegExp('agent=' + sessionId));
        await page.goBack();
        await expect(results.getByRole('link')).toBeVisible();
        await page.route(
          '**/api/tasks/briefing?*',
          (route) => route.fulfill({ status: 503, body: '{}' }),
          { times: 1 },
        );
        await page.getByRole('button', { name: '刷新' }).click();
        await expect(
          page.getByRole('alert').filter({ hasText: '暂时无法读取简报' }),
        ).toBeVisible();
        await expect(results).toHaveCount(0);
        await page.getByRole('button', { name: '刷新' }).click();
        await expect(results.getByRole('link')).toBeVisible();
        // Exercise the open-page midnight timer with a short clock interval.
        // The following request after the simulated rollover reads the live server.
        await page.clock.install();
        await page.route(
          '**/api/tasks/briefing?*',
          async (route) => {
            const response = await route.fetch();
            const body = await response.json();
            body.asOf = '2021-04-16T12:00:00.000Z';
            body.nextDay = '2021-04-16T12:00:02.000Z';
            await route.fulfill({ response, json: body });
          },
          { times: 1 },
        );
        await page.getByRole('button', { name: '刷新' }).click();
        await expect(page.getByText(/2021年4月16日/)).toBeVisible();
        const reloaded = page.waitForResponse(
          (res) => res.url().includes('/api/tasks/briefing?') && res.ok(),
        );
        await page.clock.fastForward(2100);
        await reloaded;
        await expect(page.getByText(/2021年4月16日/)).toHaveCount(0);
        if (width === 390) {
          const db = new Database(
            path.join(f.root, 'data', 'db', 'messages.db'),
          );
          try {
            for (let index = 0; index < 13; index++) {
              db.prepare(
                `INSERT INTO scheduled_tasks(id,group_folder,chat_jid,prompt,schedule_type,schedule_value,context_mode,execution_type,next_run,status,created_at,created_by,updated_at)
                SELECT ?,group_folder,chat_jid,?,schedule_type,schedule_value,context_mode,execution_type,next_run,status,created_at,created_by,updated_at FROM scheduled_tasks WHERE id=?`,
              ).run(
                'brief-extra-' + String(index).padStart(2, '0'),
                '待核对清单 ' + index,
                upcomingId,
              );
            }
            await page.getByRole('button', { name: '刷新' }).click();
            await upcoming.getByRole('button', { name: '下一页' }).click();
            await expect(
              upcoming.getByText('第 2 / 2 页，共 14 项'),
            ).toBeVisible();
            await expect(upcoming.getByRole('link')).toHaveCount(2);
            await expect(results.getByText('整理昨天的会议纪要')).toBeVisible();
            db.prepare(
              'UPDATE registered_groups SET created_by=? WHERE jid=?',
            ).run('transferred-owner', jid);
            await page.getByRole('button', { name: '刷新' }).click();
            for (const section of [results, upcoming, attention])
              await expect(section.getByRole('link')).toHaveCount(0);
            const response = await ctx.request.get(
              f.origin + '/api/tasks/briefing?tz=UTC',
            );
            const raw = await response.text();
            for (const original of [
              taskId,
              sessionId,
              upcomingId,
              '核对报销附件',
            ])
              expect(raw).not.toContain(original);
            expect(f.requests).toHaveLength(0);
          } finally {
            db.close();
          }
        }
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await f.dispose();
  }
});
