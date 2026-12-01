import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('a browser without local recording keeps its typed conversation and requests no audio', async ({
  browser,
}) => {
  test.setTimeout(75_000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const dot = await f.json<{ folder: string }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        name: '文字助手',
        request_id: randomUUID(),
        avatar_shape: 'star',
        avatar_color: '#3b82f6',
      }),
    );
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    try {
      await context.addInitScript(() =>
        Object.defineProperty(window, 'MediaRecorder', { value: undefined }),
      );
      await context.request.post(f.origin + '/api/auth/login', {
        data: f.credentials,
      });
      const page = await context.newPage();
      const writes: string[] = [];
      page.on('request', (r) => {
        if (
          r.url().includes('/dictation/models/') ||
          (r.method() === 'POST' && /\/messages$|\/sessions$/.test(r.url()))
        )
          writes.push(r.url());
      });
      await page.goto(f.origin + '/chat/' + dot.folder);
      const input = page.getByRole('textbox', { name: '消息内容' });
      await input.fill('等待确认的草稿');
      await page.locator('details.chat-technical-summary > summary').click();
      await page.getByRole('button', { name: '语音对话', exact: true }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('当前浏览器无法在本机录音识别');
      await expect(
        dialog.getByRole('button', { name: '开始语音对话' }),
      ).toHaveCount(0);
      await dialog.getByRole('button', { name: '返回聊天' }).click();
      await expect(input).toHaveValue('等待确认的草稿');
      expect(writes).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await f.dispose();
  }
});

test('voice receipts select only the final answer to a visible stored input', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const f = await botHandoffHttpFixture();
  try {
    const dot = await f.json<{ jid: string; folder: string }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '语音权限',
        avatar_shape: 'clover',
        avatar_color: '#10b981',
      }),
    );
    const base = '/api/groups/' + encodeURIComponent(dot.jid);
    async function makeSession(name: string) {
      return (
        await f.json<{ session: { id: string } }>(
          await f.call(base + '/sessions', 'POST', { name }),
        )
      ).session.id;
    }
    const first = await makeSession('第一个'),
      second = await makeSession('第二个');
    const lookup = (session: string, id: string) =>
      base +
      '/messages?' +
      new URLSearchParams({ agentId: session, replyTo: id });
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    const inputId = randomUUID(),
      wrongInput = randomUUID();
    try {
      const insert = db.prepare(
        'INSERT INTO messages(id,chat_jid,sender,content,timestamp,is_from_me,source_kind,turn_id,finalization_reason) VALUES(?,?,?,?,?,?,?,?,?)',
      );
      let tick = 0;
      const put = (
        session: string,
        id: string,
        kind: string | null,
        input: string | null,
        reason: string | null,
        content: string,
        from = 1,
        sender = 'local',
      ) =>
        insert.run(
          id,
          dot.jid + '#agent:' + session,
          sender,
          content,
          new Date(1_800_000_000_000 + tick++).toISOString(),
          from,
          kind,
          input,
          reason,
        );
      put(first, inputId, null, null, null, '我的问题', 0);
      put(first, wrongInput, null, null, null, '另一问题', 0);
      put(second, inputId, null, null, null, '另一会话的问题', 0);
      for (let i = 0; i < 64; i++)
        put(
          first,
          randomUUID(),
          'sdk_send_message',
          inputId,
          'completed',
          '工具通知',
        );
      put(
        first,
        randomUUID(),
        'scheduled_task_result',
        inputId,
        'completed',
        '定时消息',
      );
      put(
        first,
        randomUUID(),
        'interrupt_partial',
        inputId,
        'interrupted',
        '尚未完成',
      );
      put(
        first,
        randomUUID(),
        'sdk_final',
        inputId,
        'delivery_uncertain',
        '未确认的结果',
      );
      put(
        first,
        randomUUID(),
        'sdk_final',
        inputId,
        'completed',
        '系统状态',
        1,
        '__system__',
      );
      put(
        first,
        randomUUID(),
        'sdk_final',
        inputId,
        'completed',
        '假的助手',
        0,
      );
      put(
        first,
        randomUUID(),
        'sdk_final',
        wrongInput,
        'completed',
        '另一个提问',
      );
      put(
        second,
        'durable-answer:' + inputId,
        null,
        null,
        null,
        '另一会话的答复',
        1,
        'pi-durable',
      );
      expect(await f.json(await f.call(lookup(first, inputId)))).toEqual({
        reply: null,
      });
      expect(await f.json(await f.call(lookup(second, inputId)))).toEqual({
        reply: { id: 'durable-answer:' + inputId, content: '另一会话的答复' },
      });
      const finalId = randomUUID();
      put(
        first,
        finalId,
        'sdk_final',
        inputId,
        'completed',
        '这个问题的最终答复',
      );
      expect(await f.json(await f.call(lookup(first, inputId)))).toEqual({
        reply: { id: finalId, content: '这个问题的最终答复' },
      });
      expect(await f.json(await f.call(lookup(first, randomUUID())))).toEqual({
        reply: null,
      });
    } finally {
      db.close();
    }
    expect((await f.call(lookup(first, ''))).status).toBe(400);
    expect((await f.call(base + '/messages?replyTo=' + inputId)).status).toBe(
      400,
    );
    expect((await f.call(lookup(randomUUID(), inputId))).status).toBe(404);
    const password = f.credentials.password;
    await f.json(
      await f.call('/api/admin/users', 'POST', {
        username: 'voice_other',
        password,
        role: 'admin',
        must_change_password: false,
      }),
    );
    const other = await browser.newContext();
    try {
      const url = f.origin + lookup(first, inputId);
      expect((await other.request.get(url)).status()).toBe(401);
      expect(
        (
          await other.request.post(f.origin + '/api/auth/login', {
            data: { username: 'voice_other', password },
          })
        ).ok(),
      ).toBe(true);
      const denied = await other.request.get(url);
      expect([403, 404]).toContain(denied.status());
      expect(await denied.text()).not.toContain('最终答复');
    } finally {
      await other.close();
    }
  } finally {
    await f.dispose();
  }
});
