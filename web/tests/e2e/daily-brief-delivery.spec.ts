import { expect, test } from '@playwright/test';
import path from 'node:path';
import { DateTime } from 'luxon';
import Database from '../../../src/sqlite-compat';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('the local clock delivers a private brief after restart with every browser page closed', async ({
  browser,
}, info) => {
  test.setTimeout(210_000);
  const f = await botHandoffHttpFixture();
  const store = new Database(path.join(f.root, 'data', 'db', 'messages.db'));
  const ep = '/api/tasks/briefing/delivery',
    zone = 'Asia/Tokyo';
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const { targets } = await f.json<{
      targets: { jid: string; folder: string }[];
    }>(await f.call(ep));
    const target = targets[0];
    expect(target).toBeDefined();
    await f.json(
      await f.call('/api/groups/' + encodeURIComponent(target.jid), 'PATCH', {
        name: '工作助手',
      }),
    );
    const alternate = await f.json<{ jid: string }>(
      await f.call('/api/groups', 'POST', {
        name: '项目私人助手',
        execution_mode: 'host',
      }),
    );
    const now = new Date().toISOString();
    store
      .prepare(
        `INSERT INTO users(id,username,password_hash,display_name,role,status,must_change_password,created_at,updated_at)
      SELECT 'brief-other','brief-other',password_hash,'其他用户','member','active',0,?,? FROM users WHERE username=?`,
      )
      .run(now, now, f.credentials.username);
    store
      .prepare(
        "INSERT INTO registered_groups(jid,name,folder,added_at,created_by) VALUES('web:brief-other','其他人的工作','brief-other',?,'brief-other')",
      )
      .run(now);
    const { taskId } = await f.json<{ taskId: string }>(
      await f.call('/api/tasks', 'POST', {
        prompt: '整理培训记录',
        schedule_type: 'once',
        schedule_value: new Date(Date.now() + 604800000).toISOString(),
        context_mode: 'isolated',
        notify_channels: [],
      }),
    );
    store
      .prepare(
        "INSERT INTO task_run_logs(task_id,run_at,duration_ms,status,result) VALUES(?,?,10,'success','三项培训材料已归档')",
      )
      .run(taskId, now);
    const authenticated = async (width = 1440, height = 900) => {
      const ctx = await browser.newContext({
        viewport: { width, height },
        timezoneId: 'Europe/London',
      });
      expect(
        (
          await ctx.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).ok(),
      ).toBe(true);
      return ctx;
    };
    const first = await authenticated();
    const page = await first.newPage();
    await page.goto(f.origin + '/tasks/briefing');
    await page.getByRole('button', { name: /定时送达/ }).click();
    await page.getByLabel('接收简报的 Dot').selectOption(target.jid);
    await page.getByLabel('送达频率').selectOption('daily');
    const minute = DateTime.now()
      .setZone(zone)
      .plus({ seconds: 80 })
      .startOf('minute');
    const time = minute.toFormat('HH:mm');
    await page.getByLabel('当地时间').fill(time);
    await page.getByLabel('任务时区').fill(zone);
    await page.getByRole('button', { name: '开启定时送达' }).click();
    await expect(page.getByText('定时设置已保存。')).toBeVisible();
    const input = {
      chatJid: target.jid,
      frequency: 'daily',
      time,
      timeZone: zone,
      status: 'active',
    };
    const scheduled = await f.json<{ schedule: { nextRun: string } }>(
      await f.call(ep, 'PUT', input),
    );
    expect(Date.parse(scheduled.schedule.nextRun)).toBe(minute.toMillis());
    expect(
      (await f.call(ep, 'PUT', { ...input, chatJid: 'web:brief-other' }))
        .status,
    ).toBe(404);
    expect(
      (await f.call(ep, 'PUT', { ...input, timeZone: 'Invalid/Nowhere' }))
        .status,
    ).toBe(400);
    await first.close();
    await f.stop();
    await f.start();
    const rows = () =>
      store
        .prepare(
          "SELECT id,content FROM messages WHERE chat_jid=? AND is_from_me=1 AND id GLOB 'builtin-private-*'",
        )
        .all(target.jid) as { id: string; content: string }[];
    await expect
      .poll(() => rows().length, { timeout: 90_000, intervals: [350, 1000] })
      .toBe(1);
    expect(rows()[0].content).toContain('整理培训记录');
    expect(rows()[0].content).not.toContain('私人定时推送');
    const run = store
      .prepare("SELECT id FROM scheduled_tasks WHERE execution_type='builtin'")
      .get() as { id: string };
    expect(
      store
        .prepare('SELECT scheduled_for,status FROM task_runs WHERE task_id=?')
        .get(run.id),
    ).toEqual({ scheduled_for: scheduled.schedule.nextRun, status: 'success' });

    // Reproduce a persisted overdue wake for the same day, using a new occurrence.
    await f.stop();
    store
      .prepare('UPDATE scheduled_tasks SET next_run=? WHERE id=?')
      .run(new Date(Date.now() - 1000).toISOString(), run.id);
    await f.start();
    await expect
      .poll(() =>
        store
          .prepare(
            "SELECT COUNT(*) AS total FROM task_runs WHERE task_id=? AND status='success'",
          )
          .get(run.id),
      )
      .toEqual({ total: 2 });
    expect(rows()).toHaveLength(1);
    const other = await browser.newContext();
    await other.request.post(f.origin + '/api/auth/login', {
      data: { username: 'brief-other', password: f.credentials.password },
    });
    expect(
      (await (await other.request.get(f.origin + ep)).json()).schedule,
    ).toBeNull();
    expect(
      (
        await other.request.get(
          f.origin +
            '/api/groups/' +
            encodeURIComponent(target.jid) +
            '/messages',
        )
      ).ok(),
    ).toBe(false);
    await other.close();

    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      const ctx = await authenticated(width, height);
      const p = await ctx.newPage();
      for (const theme of ['light', 'dark'] as const) {
        await p.emulateMedia({ colorScheme: theme });
        await p.addInitScript(() =>
          localStorage.setItem('skydot-theme', 'system'),
        );
        await p.goto(f.origin + '/chat/' + encodeURIComponent(target.folder));
        const link = p.getByRole('link', { name: '打开最新简报', exact: true });
        await expect(link).toBeVisible();
        await expect(
          p.getByText(/^[^\n]*截至 [0-9]{2}:[0-9]{2}（Asia\/Tokyo）$/),
        ).toBeVisible();
        await expect(
          p.getByText('整理培训记录 · 成功', { exact: true }),
        ).toBeVisible();
        await p.screenshot({
          path: info.outputPath(`received-${width}-${theme}.png`),
        });
        await link.click();
        await expect(p).toHaveURL(/\/tasks\/briefing\?tz=Asia%2FTokyo$/);
        await expect(
          p
            .getByRole('region', { name: '运行结果' })
            .getByRole('link', { name: /整理培训记录/ }),
        ).toHaveAttribute('href', '/tasks?task=' + taskId);
        await p.getByRole('button', { name: /定时送达/ }).click();
        await expect(p.getByLabel('任务时区')).toHaveValue(zone);
        expect(
          await p.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await p.screenshot({
          path: info.outputPath(`schedule-${width}-${theme}.png`),
        });
      }
      if (width === 390) {
        await p.getByLabel('接收简报的 Dot').selectOption(alternate.jid);
        await p.getByRole('button', { name: '保存设置' }).click();
        await expect(p.getByText('定时设置已保存。')).toBeVisible();
        const updated = await f.json<{ schedule: { chatJid: string } }>(
          await f.call(ep),
        );
        expect(updated.schedule.chatJid).toBe(alternate.jid);
        expect(
          store
            .prepare(
              "SELECT COUNT(*) AS total FROM scheduled_tasks WHERE execution_type='builtin'",
            )
            .get(),
        ).toEqual({ total: 1 });
        await p.getByRole('button', { name: '暂停送达' }).click();
        await expect(p.getByRole('button', { name: '恢复送达' })).toBeVisible();
        await p.getByRole('button', { name: '恢复送达' }).click();
        await expect(p.getByRole('button', { name: '暂停送达' })).toBeVisible();
        await p.getByRole('button', { name: '取消订阅' }).click();
        await expect(
          p.getByRole('button', { name: '开启定时送达' }),
        ).toBeVisible();
      }
      await ctx.close();
    }
    expect(
      (await f.json<{ schedule: unknown }>(await f.call(ep))).schedule,
    ).toBeNull();
    expect(f.requests).toHaveLength(0);
  } finally {
    store.close();
    await f.dispose();
  }
});
