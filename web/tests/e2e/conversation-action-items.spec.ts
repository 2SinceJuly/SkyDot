import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from '../../../src/sqlite-compat';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test.use({ actionTimeout: 15_000 });

test('a reviewed line from a real conversation becomes one task with a live private source', async ({
  browser,
}, info) => {
  test.setTimeout(170_000);
  const f = await botHandoffHttpFixture();
  const db = new Database(path.join(f.root, 'data/db/messages.db'));
  const notes =
    '发布周会纪要\n行动项：\n- 整理无障碍检查清单\n- 核对回滚联系人\n备注：周四同步进度。';
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    db.prepare('UPDATE users SET display_name=? WHERE username=?').run(
      '林蔚',
      f.credentials.username,
    );
    const group = await f.json<{ jid: string }>(
      await f.call('/api/groups', 'POST', {
        name: '发布协调',
        execution_mode: 'host',
      }),
    );
    const scope = db
      .prepare('SELECT folder,created_by FROM registered_groups WHERE jid=?')
      .get(group.jid) as { folder: string; created_by: string };
    const home = db
      .prepare(
        'SELECT jid FROM registered_groups WHERE created_by=? AND is_home=1',
      )
      .get(scope.created_by) as { jid: string };
    await f.json(
      await f.call('/api/groups/' + encodeURIComponent(home.jid), 'PATCH', {
        name: '个人工作区',
      }),
    );
    const session = (
      await f.json<{ session: { id: string } }>(
        await f.call(
          '/api/groups/' + encodeURIComponent(group.jid) + '/sessions',
          'POST',
          { name: '发布周会', requestId: randomUUID() },
        ),
      )
    ).session;
    const chat = group.jid + '#agent:' + session.id;
    const destination =
      f.origin +
      '/chat/' +
      encodeURIComponent(scope.folder) +
      '?agent=' +
      encodeURIComponent(session.id);
    f.setModel(() => ({ text: '已收到会议记录。' }));
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      timezoneId: 'Asia/Shanghai',
    });
    expect(
      (
        await ctx.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).ok(),
    ).toBeTruthy();
    const p = await ctx.newPage();
    await p.goto(destination);
    await p.getByPlaceholder('输入消息...').fill(notes);
    await p.getByRole('button', { name: '发送消息', exact: true }).click();
    const saved = () =>
      db
        .prepare(
          'SELECT id FROM messages WHERE chat_jid=? AND CAST(content AS TEXT)=? AND is_from_me=0',
        )
        .get(chat, notes) as { id: string } | undefined;
    await expect.poll(() => saved()?.id).toBeTruthy();
    const note = saved()!;
    const previewUrl =
      '/api/tasks/action-items?' +
      new URLSearchParams({ chatJid: chat, messageId: note.id });
    const preview = await f.json<{
      lines: { line: number; hash: string; suggested: boolean }[];
    }>(await f.call(previewUrl));
    expect(preview.lines.filter((r) => r.suggested).map((r) => r.line)).toEqual(
      [3, 4],
    );
    const row = preview.lines.find((r) => r.line === 3)!;
    const source = {
      chatJid: chat,
      messageId: note.id,
      line: 3,
      hash: row.hash,
    };
    const input = {
      prompt: '整理并提交无障碍检查清单',
      schedule_type: 'once',
      schedule_value: new Date(Date.now() + 86400000 * 9).toISOString(),
      context_mode: 'isolated',
      notify_channels: [],
      action_source: source,
    };
    const count = () =>
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM scheduled_tasks WHERE id GLOB 'chat-action-*'",
        )
        .get() as { n: number };
    const open = async (page: typeof p) => {
      await page.goto(destination);
      const bubble = page
        .locator('[data-index]')
        .filter({ hasText: '发布周会纪要' })
        .last();
      await bubble
        .getByRole('button', { name: '消息菜单', exact: true })
        .click();
      await page
        .getByRole('button', { name: '提取行动项', exact: true })
        .click();
      return page.getByRole('dialog', { name: '从消息创建行动项' });
    };
    let dialog = await open(p);
    await expect(dialog.getByRole('checkbox')).toHaveCount(2);
    await expect(
      dialog.getByRole('button', { name: '确认创建', exact: true }),
    ).toBeDisabled();
    await dialog.getByRole('button', { name: '显示其他原文行' }).click();
    await expect(
      dialog.getByRole('checkbox', { name: /周四同步进度/ }),
    ).toBeVisible();
    await dialog.getByRole('button', { name: '只看建议行动项' }).click();
    await dialog.getByRole('checkbox', { name: /无障碍检查清单/ }).check();
    await dialog.getByLabel('第 3 行的任务内容').fill(input.prompt);
    const localTime =
      new Date(Date.now() + 86400000 * 9).toISOString().slice(0, 10) + 'T10:30';
    await dialog.getByLabel('第 3 行的执行时间').fill(localTime);
    expect(count()).toEqual({ n: 0 });
    await dialog.getByRole('button', { name: '确认创建 1 项' }).click();
    const detail = dialog.getByRole('link', { name: '查看已创建的任务' });
    await expect(detail).toBeVisible();
    const id = new URL(
      (await detail.getAttribute('href'))!,
      f.origin,
    ).searchParams.get('task')!;
    await detail.click();
    await expect(p.getByRole('link', { name: '全部定时任务' })).toHaveAttribute(
      'href',
      '/tasks',
    );
    await p.getByRole('button', { name: '查看消息原文' }).click();
    const quote = p.getByRole('dialog', { name: '行动项的消息原文' });
    await expect(
      quote.getByText('- 整理无障碍检查清单', { exact: true }),
    ).toBeVisible();
    await expect(
      quote.getByText('- 核对回滚联系人', { exact: true }),
    ).toBeVisible();
    const stored = db
      .prepare(
        'SELECT prompt,chat_jid,execution_type,schedule_type,next_run,schedule_timezone FROM scheduled_tasks WHERE id=?',
      )
      .get(id);
    expect(stored).toEqual({
      prompt: input.prompt,
      chat_jid: home.jid,
      execution_type: 'agent',
      schedule_timezone: 'Asia/Shanghai',
      next_run: new Date(localTime + ':00+08:00').toISOString(),
      schedule_type: 'once',
    });
    const replay = await Promise.all([
      f.call('/api/tasks', 'POST', input),
      f.call('/api/tasks', 'POST', {
        ...input,
        prompt: '不应覆盖已经核对的文字',
      }),
      f.call('/api/tasks', 'POST', {
        ...input,
        schedule_value: '2020-01-01T00:00:00Z',
      }),
    ]);
    for (const response of replay)
      expect(await f.json(response)).toMatchObject({
        taskId: id,
        existing: true,
      });
    expect(count()).toEqual({ n: 1 });
    const otherCtx = await browser.newContext();
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO users(id,username,password_hash,display_name,role,status,must_change_password,created_at,updated_at) SELECT 'other-action','other-action',password_hash,'其他人','member','active',0,?,? FROM users WHERE id=?",
    ).run(now, now, scope.created_by);
    expect(
      (
        await otherCtx.request.post(f.origin + '/api/auth/login', {
          data: { username: 'other-action', password: f.credentials.password },
        })
      ).ok(),
    ).toBe(true);
    for (const relative of [previewUrl, '/api/tasks/' + id + '/message-source'])
      expect((await otherCtx.request.get(f.origin + relative)).status()).toBe(
        404,
      );
    await otherCtx.close();
    // The same UI also reads an existing primary chat message.
    db.prepare(
      'INSERT OR IGNORE INTO chats(jid,name,last_message_time) VALUES(?,?,?)',
    ).run(group.jid, '发布协调', now);
    const add = db.prepare(
      'INSERT INTO messages(id,chat_jid,sender,sender_name,content,timestamp,is_from_me,source_kind) VALUES(?,?,?,?,?,?,?,?)',
    );
    add.run(
      'primary-notes',
      group.jid,
      scope.created_by,
      '林蔚',
      '待办：核对发布表',
      now,
      0,
      null,
    );
    add.run(
      'hidden-internal',
      group.jid,
      '__thinking',
      '内部',
      '不能变为任务',
      now,
      1,
      null,
    );
    add.run(
      'hidden-kind',
      group.jid,
      'assistant',
      'Dot',
      '处理中',
      now,
      1,
      'interrupt_partial',
    );
    for (const [messageId, status] of [
      ['primary-notes', 200],
      ['hidden-internal', 404],
      ['hidden-kind', 404],
    ] as const)
      expect(
        (
          await f.call(
            '/api/tasks/action-items?' +
              new URLSearchParams({ chatJid: group.jid, messageId }),
          )
        ).status,
      ).toBe(status);

    for (const width of [1440, 390]) {
      const client = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        timezoneId: 'Asia/Shanghai',
      });
      await client.request.post(f.origin + '/api/auth/login', {
        data: f.credentials,
      });
      for (const theme of ['light', 'dark'] as const) {
        const page = await client.newPage();
        await page.emulateMedia({ colorScheme: theme });
        await page.addInitScript(() =>
          localStorage.setItem('skydot-theme', 'system'),
        );
        dialog = await open(page);
        await dialog.getByRole('checkbox', { name: /无障碍检查清单/ }).check();
        await dialog.getByLabel('第 3 行的任务内容').fill(input.prompt);
        await dialog.getByLabel('第 3 行的执行时间').fill(localTime);
        await page.screenshot({
          path: info.outputPath('review-' + width + '-' + theme + '.png'),
        });
        await dialog.getByRole('button', { name: '确认创建 1 项' }).click();
        await dialog.getByRole('link', { name: '查看已创建的任务' }).click();
        await page.getByRole('button', { name: '查看消息原文' }).click();
        await expect(
          page
            .getByRole('dialog')
            .getByText('- 整理无障碍检查清单', { exact: true }),
        ).toBeVisible();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await page.screenshot({
          path: info.outputPath('source-' + width + '-' + theme + '.png'),
        });
        await page.getByRole('link', { name: '打开来源对话' }).click();
        await expect(page).toHaveURL(destination);
        await expect(
          page
            .locator('[data-index]')
            .filter({ hasText: '发布周会纪要' })
            .last(),
        ).toBeVisible();
        await page.close();
      }
      await client.close();
    }
    db.prepare('UPDATE registered_groups SET created_by=? WHERE jid=?').run(
      'other-action',
      group.jid,
    );
    expect((await f.call('/api/tasks/' + id + '/message-source')).status).toBe(
      404,
    );
    db.prepare('UPDATE registered_groups SET created_by=? WHERE jid=?').run(
      scope.created_by,
      group.jid,
    );
    db.prepare('UPDATE messages SET content=? WHERE chat_jid=? AND id=?').run(
      notes.replace('整理无障碍检查清单', '核对新的安排'),
      chat,
      note.id,
    );
    expect((await f.call('/api/tasks/' + id + '/message-source')).status).toBe(
      404,
    );
    expect((await f.call('/api/tasks', 'POST', input)).status).toBe(409);
    db.prepare('DELETE FROM messages WHERE chat_jid=? AND id=?').run(
      chat,
      note.id,
    );
    await p.reload();
    await p.getByRole('button', { name: '查看消息原文' }).click();
    await expect(
      p.getByText('原文已更改、删除或当前不可见。', { exact: true }),
    ).toBeVisible();
    expect(count()).toEqual({ n: 1 });
    const primary = await f.json<{ lines: { line: number; hash: string }[] }>(
      await f.call(
        '/api/tasks/action-items?' +
          new URLSearchParams({
            chatJid: group.jid,
            messageId: 'primary-notes',
          }),
      ),
    );
    const primaryInput = {
      ...input,
      action_source: {
        chatJid: group.jid,
        messageId: 'primary-notes',
        line: primary.lines[0].line,
        hash: primary.lines[0].hash,
      },
    };
    const simultaneous = await Promise.all(
      [0, 1].map(async () =>
        f.json<{ taskId: string; existing?: boolean }>(
          await f.call('/api/tasks', 'POST', primaryInput),
        ),
      ),
    );
    expect(simultaneous[0].taskId).toBe(simultaneous[1].taskId);
    expect(simultaneous.filter((result) => result.existing)).toHaveLength(1);
    expect(count()).toEqual({ n: 2 });
    await p.goto(f.origin + '/tasks?task=' + simultaneous[0].taskId);
    await p.getByRole('button', { name: '查看消息原文' }).click();
    await p.getByRole('link', { name: '打开来源对话' }).click();
    await expect(p).toHaveURL(
      f.origin + '/chat/' + encodeURIComponent(scope.folder) + '?session=main',
    );
    await expect(
      p.locator('[data-index]').filter({ hasText: '待办：核对发布表' }),
    ).toBeVisible();
    await ctx.close();
  } finally {
    db.close();
    await f.dispose();
  }
});
