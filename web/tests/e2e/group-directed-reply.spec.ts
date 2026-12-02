import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import { groupReplyText } from '../../../src/bot-groups/reply';
import type { BotGroupSnapshot } from '../../../src/bot-groups/types';

test('replying to a group utterance wakes only the selected member and replays an uncertain receipt', async ({
  page,
}) => {
  test.setTimeout(150000);
  const f = await botHandoffHttpFixture();
  const sourceText = '第一阶段的交付物是调研报告。请保留原始出处。';
  const question = '@同名研究员 请核对原始出处。';
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  const evidence = async (name: string) => {
    if (!process.env.SKYDOT_GROUP_REPLY_EVIDENCE) return;
    fs.mkdirSync(process.env.SKYDOT_GROUP_REPLY_EVIDENCE, { recursive: true });
    await page.screenshot({
      path: path.join(process.env.SKYDOT_GROUP_REPLY_EVIDENCE, name + '.png'),
      animations: 'disabled',
    });
  };
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const base = await f.createGroup();
    const url = '/api/bot-groups/' + base.groupId;
    await f.json(
      await f.call(url, 'PATCH', {
        name: '产品调研小组',
        expected_revision: (await f.snapshot(base.groupId)).revision,
      }),
    );
    const sameName = '同名研究员';
    const members: BotGroupSnapshot['members'] = [];
    for (let i = 0; i < 2; i++) {
      const { profile, jid } = await f.json<{
        profile: { id: string };
        jid: string;
      }>(
        await f.call('/api/agent-profiles/quick-create', 'POST', {
          request_id: randomUUID(),
          name: sameName,
          avatar_shape: 'star',
          avatar_color: i ? '#3b82f6' : '#10b981',
          identity_prompt: 'Study notes ' + i,
        }),
      );
      const state = await f.snapshot(base.groupId);
      await f.json(
        await f.call(url + '/members', 'POST', {
          kind: 'bot',
          profile_id: profile.id,
          scope_workspace_jid: jid,
          expected_revision: state.revision,
        }),
      );
      const added = await f.snapshot(base.groupId);
      const member = added.members.find((m) => m.subject_id === profile.id)!;
      await f.json(
        await f.call(
          url + '/members/' + member.id + '/runtime-grants',
          'POST',
          {
            expected_revision: added.revision,
            expected_member_revision: member.revision,
            runtime_kind: 'node-durable',
            max_model_attempts: 4,
            tool_capabilities: [],
          },
        ),
      );
      members.push(member);
    }
    const [sender, other] = members;
    f.setModel(() => ({ text: sourceText }));
    await f.json(
      await f.call(url + '/messages', 'POST', {
        content: '请给出第一阶段交付物。',
        mentions: [sender!.subject_id],
        dispatch: true,
      }),
    );
    await expect
      .poll(
        async () =>
          (await f.snapshot(base.groupId)).messages.find(
            (m) => m.author_id === sender!.subject_id,
          )?.content,
        { timeout: 30000 },
      )
      .toBe(sourceText);
    const state = await f.snapshot(base.groupId);
    const source = state.messages.find(
      (m) => m.author_id === sender!.subject_id && m.content === sourceText,
    )!;
    await page.request.post(f.origin + '/api/auth/login', {
      data: f.credentials,
    });
    await page.addInitScript(() =>
      localStorage.setItem('skydot-theme', 'system'),
    );
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.origin + '/bot-groups/' + base.groupId);
    const bubble = page.locator('[data-message-id="' + source.id + '"]');
    const menu = bubble.getByRole('button', { name: '消息菜单' });
    const textarea = page.getByRole('textbox', { name: '群聊消息' });
    const recipient = page.getByLabel('接收回复的 Dot');
    const send = page.getByRole('button', { name: '发送群聊消息' });
    const reply = async () => {
      await menu.click();
      await page.getByRole('menuitem', { name: '回复这条发言' }).click();
      await expect(textarea).toBeFocused();
    };
    await textarea.fill('已起草的备注');
    await reply();
    await expect(recipient).toHaveValue(sender!.id);
    await expect(
      page.getByRole('region', { name: '待发送的群聊引用' }),
    ).toContainText(sourceText);
    await page.getByRole('button', { name: '取消群聊引用' }).click();
    await expect(textarea).toHaveValue('已起草的备注');
    await reply();
    await recipient.selectOption(other!.id);
    const same = await recipient.locator('option').allTextContents();
    expect(same.filter((name) => name.includes(sameName))).toHaveLength(2);
    expect(new Set(same).size).toBe(same.length);
    await textarea.fill(question);
    await evidence('desktop-light-review');
    await page.setViewportSize({ width: 390, height: 844 });
    await evidence('phone-light-review');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveClass(/dark/);
    await page.setViewportSize({ width: 1440, height: 900 });
    await evidence('desktop-dark-review');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(send).toBeInViewport();
    await evidence('phone-dark-review');
    const attempts: string[] = [];
    await page.route('**' + url + '/messages', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      attempts.push(route.request().headers()['idempotency-key']);
      if (attempts.length === 1) {
        const original = await route.fetch();
        expect(original.ok()).toBeTruthy();
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"error":"receipt unavailable"}',
        });
      } else await route.continue();
    });
    f.setModel(() => ({ text: '已按原始出处核对。' }));
    await send.dblclick();
    await expect(
      page.getByRole('button', { name: '使用原标识重试操作' }),
    ).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('待确认的定向回复')).toContainText(
      other!.subject_id.slice(0, 8),
    );
    await page.getByRole('button', { name: '使用原标识重试操作' }).click();
    await expect(
      page.getByRole('region', { name: '待发送的群聊引用' }),
    ).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await f.snapshot(base.groupId)).messages.filter(
            (m) =>
              m.author_id === other!.subject_id &&
              m.content === '已按原始出处核对。',
          ).length,
        { timeout: 30000 },
      )
      .toBe(1);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBe(attempts[1]);
    const delivered = await f.snapshot(base.groupId);
    const messages = delivered.messages.filter(
      (m) => m.content === groupReplyText(source, question),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]!.mentions).toEqual([other!.subject_id]);
    expect(messages[0]!.source.details).toMatchObject({
      reply_to: { message_id: source.id, member_id: other!.id },
    });
    expect(
      delivered
        .handoffs!.filter((h) => h.source_message_id === messages[0]!.id)
        .map((h) => h.target_bot_id),
    ).toEqual([other!.subject_id]);
    expect(f.requests).toHaveLength(2);
    expect(JSON.stringify(f.requests.at(-1)!.messages)).toContain(question);
    await expect(
      page.getByText('已按原始出处核对。', { exact: true }),
    ).toBeVisible();
    await evidence('phone-delivered');
    await reply();
    await recipient.selectOption(other!.id);
    await textarea.fill('成员退出前的草稿');
    const current = await f.snapshot(base.groupId);
    const target = current.members.find((m) => m.id === other!.id)!;
    const raw = {
      content: '不得转发给默认成员',
      dispatch: true,
      reply_to: {
        message_id: source.id,
        member_id: target.id,
        member_revision: target.revision,
      },
    };
    const guest = {
      username: 'reply_group_guest',
      password: 'Group9!' + randomUUID(),
    };
    await f.json(
      await f.call('/api/admin/users', 'POST', {
        ...guest,
        role: 'member',
        must_change_password: false,
      }),
    );
    await f.json(
      await f.call(url + '/members', 'POST', {
        kind: 'user',
        username: guest.username,
        role: 'member',
        expected_revision: current.revision,
      }),
    );
    const guestBrowser = await page.context().browser()!.newContext();
    try {
      expect(
        (
          await guestBrowser.request.post(f.origin + '/api/auth/login', {
            data: guest,
          })
        ).ok(),
      ).toBeTruthy();
      const attempt = await guestBrowser.request.post(
        f.origin + url + '/messages',
        { data: raw, headers: { 'Idempotency-Key': randomUUID() } },
      );
      expect(attempt.status()).toBe(403);
      expect((await attempt.json()).code).toBe(
        'BOT_GROUP_REPLY_AUTHORITY_CHANGED',
      );
    } finally {
      await guestBrowser.close();
    }
    const setupRelay = async (enabled: boolean) => {
      const snapshot = await f.snapshot(base.groupId);
      await f.json(
        await f.call(url + '/discussion-settings', 'PATCH', {
          expected_revision: snapshot.revision,
          enabled,
          policy: 'relay-v1',
          coordinator_profile_id: sender!.subject_id,
          participant_profile_ids: [sender!.subject_id, other!.subject_id],
        }),
      );
    };
    await setupRelay(true);
    const wouldDiscuss = await f.call(url + '/messages', 'POST', raw);
    expect(wouldDiscuss.status).toBe(409);
    expect((await wouldDiscuss.json()).code).toBe(
      'BOT_GROUP_REPLY_WOULD_DISCUSS',
    );
    await f.json(
      await f.call(url + '/messages', 'POST', {
        ...raw,
        dispatch: false,
        content: '只记录这条回复',
      }),
    );
    f.setModel(() => ({ hold: true }));
    await f.json(
      await f.call(url + '/messages', 'POST', {
        content: '开始多人讨论',
        dispatch: true,
      }),
    );
    await expect.poll(() => f.held.size, { timeout: 30000 }).toBe(1);
    const during = await f.snapshot(base.groupId);
    const participantsBefore = f.requests.length;
    const whileRunning = await f.call(url + '/messages', 'POST', raw);
    expect(whileRunning.status).toBe(409);
    expect((await whileRunning.json()).code).toBe(
      'BOT_GROUP_REPLY_WOULD_DISCUSS',
    );
    const guarded = await f.snapshot(base.groupId);
    expect(guarded.discussion?.run?.id).toBe(during.discussion!.run!.id);
    expect(guarded.handoffs!.length).toBe(during.handoffs!.length);
    expect(f.requests).toHaveLength(participantsBefore);
    await f.json(
      await f.call(
        url + '/discussions/' + during.discussion!.run!.id + '/stop',
        'POST',
        {},
      ),
    );
    f.release({ text: '结束讨论' });
    await setupRelay(false);
    const foreign = await f.createGroup();
    const wrongGroup = await f.call(
      '/api/bot-groups/' + foreign.groupId + '/messages',
      'POST',
      raw,
    );
    expect(wrongGroup.ok).toBeFalsy();
    await f.json(
      await f.call(url + '/members/' + target.id, 'PATCH', {
        expected_revision: (await f.snapshot(base.groupId)).revision,
        state: 'removed',
      }),
    );
    const stale = await f.call(url + '/messages', 'POST', raw);
    expect(stale.status).toBe(409);
    await expect(recipient).toHaveValue('');
    await expect(send).toBeDisabled();
    await expect(textarea).toHaveValue('成员退出前的草稿');
    expect(f.requests).toHaveLength(participantsBefore);
    await f.json(
      await f.call(url + '/members/' + target.id, 'PATCH', {
        expected_revision: (await f.snapshot(base.groupId)).revision,
        state: 'active',
      }),
    );
    expect((await f.call(url + '/messages', 'POST', raw)).status).toBe(409);
    await expect(
      recipient.locator('option[value="' + target.id + '"]'),
    ).toHaveCount(1);
    await expect(recipient).toHaveValue('');
    await recipient.selectOption(target.id);
    await expect(send).toBeEnabled();
    await page.goto(f.origin + '/bot-groups/' + foreign.groupId);
    await expect(
      page.getByRole('region', { name: '待发送的群聊引用' }),
    ).toHaveCount(0);
    await expect(textarea).toHaveValue('');
    await page.goto(f.origin + '/bot-groups/' + base.groupId);
    await reply();
    await textarea.fill('前一个账号的私有草稿');
    expect(
      (
        await page.request.post(f.origin + '/api/auth/login', { data: guest })
      ).ok(),
    ).toBeTruthy();
    await page.reload();
    await expect(
      page.getByRole('region', { name: '待发送的群聊引用' }),
    ).toHaveCount(0);
    await expect(textarea).toHaveValue('');
    const finalState = await f.snapshot(base.groupId);
    await f.json(
      await f.call(url, 'PATCH', {
        expected_revision: finalState.revision,
        state: 'archived',
      }),
    );
    expect(
      (await f.call(url + '/messages', 'POST', { ...raw, dispatch: false })).ok,
    ).toBeFalsy();
    expect(f.requests).toHaveLength(participantsBefore);
    expect(pageErrors).toEqual([]);
  } finally {
    await f.dispose();
  }
});
