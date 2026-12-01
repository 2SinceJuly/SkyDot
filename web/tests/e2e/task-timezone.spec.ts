import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, type BrowserContext } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import { createMcpTools } from '../../../container/agent-runner/src/mcp-tools';

type Saved = {
  id: string;
  prompt: string;
  schedule_value: string;
  schedule_timezone: string | null;
  next_run: string | null;
  revision: number;
  status: string;
};
test('creates and edits regional schedules, receives an Agent tool receipt, and executes the selected local minute after restart', async ({
  browser,
}) => {
  test.setTimeout(280_000);
  const f = await botHandoffHttpFixture();
  const contexts: BrowserContext[] = [];
  const db = new Database(path.join(f.root, 'data/db/messages.db'), {
    readonly: true,
  });
  const rows = async () =>
    (await f.json<{ tasks: Saved[] }>(await f.call('/api/tasks'))).tasks;
  const evidence = process.env.SKYDOT_TASK_ZONE_EVIDENCE;
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  const receipt: Record<string, unknown> = {};
  const year = new Date().getUTCFullYear() + 2;
  const firstNovemberSunday =
    1 + ((7 - new Date(Date.UTC(year, 10, 1)).getUTCDay()) % 7);
  const fallDay = year + '-11-' + String(firstNovemberSunday).padStart(2, '0');
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const home = await f.json<{ jid: string; folder: string }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '跨区助理',
        avatar_shape: 'star',
        avatar_color: '#3b82f6',
      }),
    );
    const tools = createMcpTools({
      chatJid: home.jid,
      groupFolder: home.folder,
      isHome: false,
      isAdminHome: false,
      ownerProfileEnabled: false,
      agentBuilderEnabled: true,
      workspaceIpc: path.join(f.root, 'data/ipc', home.folder),
      workspaceGroup: path.join(f.root, 'data/groups', home.folder),
    });
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const result = await tools
        .find((tool) => tool.name === name)!
        .handler(args, {} as never);
      return {
        error: result.isError,
        text: result.content
          .map((item) => (item.type === 'text' ? item.text : ''))
          .join(' '),
      };
    };
    const wall = year + '-01-10T09:00:00';
    const args = {
      prompt: '跨区提醒',
      schedule_type: 'once',
      schedule_value: wall,
      schedule_timezone: 'America/New_York',
    };
    const ny = await callTool('schedule_task', args);
    expect(ny.error, ny.text).not.toBe(true);
    expect(ny.text).toContain('America/New_York');
    expect(ny.text).toContain('09:00:00');
    const tokyo = await callTool('schedule_task', {
      ...args,
      schedule_timezone: 'Asia/Tokyo',
    });
    expect(tokyo.error, tokyo.text).not.toBe(true);
    const repeated = await callTool('schedule_task', args);
    expect(repeated.text).toContain('已存在');
    const twins = (await rows()).filter((t) => t.prompt === args.prompt);
    expect(twins.map((t) => t.next_run).sort()).toEqual([
      year + '-01-10T00:00:00.000Z',
      year + '-01-10T14:00:00.000Z',
    ]);
    const eastern = twins.find(
      (task) => task.schedule_timezone === 'America/New_York',
    )!;
    const changed = await callTool('update_task', {
      task_id: eastern.id,
      expected_revision: eastern.revision,
      schedule_timezone: 'Europe/London',
    });
    expect(changed.error, changed.text).not.toBe(true);
    expect(changed.text).toContain('Europe/London');
    const after = (await rows()).find((t) => t.id === eastern.id)!;
    expect(after.next_run).toBe(year + '-01-10T09:00:00.000Z');
    const invalid = await callTool('update_task', {
      task_id: eastern.id,
      expected_revision: after.revision,
      schedule_timezone: 'Invalid/City',
    });
    expect(invalid.text).toContain('IANA');
    expect((await rows()).find((t) => t.id === eastern.id)?.revision).toBe(
      after.revision,
    );
    receipt.tools = {
      regionalInstants: twins.map((t) => [t.schedule_timezone, t.next_run]),
      edited: after.next_run,
    };
    const absolute = await f.json<{ taskId: string }>(
      await f.call('/api/tasks', 'POST', {
        prompt: '会议绝对时刻',
        schedule_type: 'once',
        schedule_value: fallDay + 'T06:15:00Z',
      }),
    );
    expect((await rows()).find((t) => t.id === absolute.taskId)?.next_run).toBe(
      fallDay + 'T06:15:00.000Z',
    );

    f.setModel(() => ({
      text: JSON.stringify({
        prompt: '按纽约时间核对报表',
        schedule_type: 'once',
        schedule_value: year + '-01-10T09:00:00',
        schedule_timezone: 'America/New_York',
        summary: '纽约上午九点',
      }),
    }));
    const ai = await f.json<{ taskId: string }>(
      await f.call('/api/tasks/ai', 'POST', {
        description: '在纽约时间 ' + year + ' 年 1 月 10 日上午九点核对报表',
        chat_jid: home.jid,
      }),
    );
    await expect
      .poll(
        async () => (await rows()).find((t) => t.id === ai.taskId)?.status,
        { timeout: 40000 },
      )
      .toBe('active');
    expect((await rows()).find((t) => t.id === ai.taskId)).toMatchObject({
      schedule_timezone: 'America/New_York',
      next_run: year + '-01-10T14:00:00.000Z',
    });
    receipt.naturalLanguage = {
      requestedZone: 'America/New_York',
      confirmedInstant: year + '-01-10T14:00:00.000Z',
    };
    const pageErrors: string[] = [];
    for (const [width, height, timezoneId] of [
      [1440, 900, 'Europe/London'],
      [390, 844, 'Asia/Shanghai'],
    ] as const) {
      const ctx = await browser.newContext({
        viewport: { width, height },
        timezoneId,
      });
      contexts.push(ctx);
      expect(
        (
          await ctx.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).ok(),
      ).toBe(true);
      await ctx.addInitScript(() =>
        localStorage.setItem('skydot-theme', 'system'),
      );
      const page = await ctx.newPage();
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await page.goto(f.origin + '/tasks');
      await page
        .getByRole('button', { name: '创建任务', exact: true })
        .first()
        .click();
      await page.getByRole('button', { name: '手动配置' }).click();
      const form = page.locator('form');
      const label = '工作日摘要 ' + width;
      await form.locator('textarea').fill(label);
      await form.getByPlaceholder(/0 9 \*/).fill('0 9 * * 1-5');
      await form.getByLabel('任务时区').fill('America/New_York');
      if (evidence)
        for (const mode of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: mode });
          await page.screenshot({
            path: path.join(evidence, width + '-' + mode + '-create.png'),
          });
        }
      const saving = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === '/api/tasks' &&
          r.request().method() === 'POST',
      );
      await form.getByRole('button', { name: '创建任务', exact: true }).click();
      const saved = await saving;
      expect(saved.status(), await saved.text()).toBe(200);
      const card = page.locator('article').filter({ hasText: label });
      await expect(
        card.getByText('America/New_York', { exact: true }),
      ).toBeVisible();
      await card.getByRole('button', { name: '展开任务详情' }).click();
      await card.getByRole('button', { name: '编辑', exact: true }).click();
      await card.getByLabel('任务时区').fill('Asia/Tokyo');
      await card.getByRole('button', { name: '保存', exact: true }).click();
      await expect
        .poll(
          async () =>
            (await rows()).find((t) => t.prompt === label)?.schedule_timezone,
        )
        .toBe('Asia/Tokyo');
      if (evidence)
        for (const mode of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: mode });
          await page.screenshot({
            path: path.join(evidence, width + '-' + mode + '-saved.png'),
          });
        }
      await page
        .getByRole('button', { name: '创建任务', exact: true })
        .first()
        .click();
      await page.getByRole('button', { name: '手动配置' }).click();
      await form.locator('textarea').fill('一次性地区提醒 ' + width);
      await form
        .getByRole('combobox')
        .filter({ hasText: 'Cron 表达式' })
        .click();
      await page.getByRole('option', { name: '单次执行' }).click();
      await form.getByLabel('任务时区').fill('America/New_York');
      const submitOnce = async (datetime: string) => {
        await form.locator('input[type="datetime-local"]').fill(datetime);
        const pending = page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === '/api/tasks' &&
            r.request().method() === 'POST',
        );
        await form
          .getByRole('button', { name: '创建任务', exact: true })
          .click();
        return pending;
      };
      const ambiguous = await submitOnce(fallDay + 'T01:15');
      expect(ambiguous.status()).toBe(400);
      expect(await ambiguous.text()).toContain('两次');
      await expect(form.getByLabel('任务时区')).toHaveValue('America/New_York');
      const valid = await submitOnce(year + '-01-10T09:00');
      expect(valid.status(), await valid.text()).toBe(200);
      expect(
        (await rows()).find((t) => t.prompt === '一次性地区提醒 ' + width),
      ).toMatchObject({
        schedule_timezone: 'America/New_York',
        next_run: year + '-01-10T14:00:00.000Z',
      });
    }
    expect(pageErrors).toEqual([]);
    const precise = new Date(Date.now() + 95_000);
    precise.setUTCSeconds(0, 0);
    const clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kathmandu',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .format(precise)
      .split(':');
    const due = await f.json<{ taskId: string }>(
      await f.call('/api/tasks', 'POST', {
        prompt: '核对本次跨区调度',
        schedule_type: 'cron',
        schedule_value: clock[1] + ' ' + clock[0] + ' * * *',
        schedule_timezone: 'Asia/Kathmandu',
      }),
    );
    const prior = (await rows()).find((t) => t.id === due.taskId)!;
    expect(prior.next_run).toBe(precise.toISOString());
    f.setModel(() => ({ text: '已完成跨区调度核对。' }));
    await f.stop();
    await f.start();
    expect((await rows()).find((t) => t.id === due.taskId)).toMatchObject({
      schedule_timezone: prior.schedule_timezone,
      next_run: prior.next_run,
    });
    const runs = () =>
      db
        .prepare(
          "SELECT scheduled_for,status,json_extract(definition_snapshot,'$.schedule_timezone') AS timezone FROM task_runs WHERE task_id=? ORDER BY created_at",
        )
        .all(due.taskId) as { scheduled_for: string; status: string }[];
    await expect
      .poll(() => runs().map((r) => r.status), {
        timeout: 150_000,
        intervals: [500, 1500],
      })
      .toContain('success');
    const following = (await rows()).find((t) => t.id === due.taskId)!;
    expect(following.next_run).toBe(
      new Date(precise.getTime() + 86_400_000).toISOString(),
    );
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({
      timezone: prior.schedule_timezone,
      scheduled_for: prior.next_run,
    });
    receipt.execution = {
      zone: following.schedule_timezone,
      clock: prior.schedule_value,
      due: prior.next_run,
      runs: runs(),
      following: following.next_run,
      backendTimezone: 'UTC',
    };
    if (evidence)
      fs.writeFileSync(
        path.join(evidence, 'scheduler.json'),
        JSON.stringify(receipt, null, 2) + '\n',
      );
  } finally {
    for (const ctx of contexts) await ctx.close();
    db.close();
    await f.dispose();
  }
});
