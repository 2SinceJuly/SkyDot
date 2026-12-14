import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

// Run only against a disposable loopback TLS IMAP server with the fixture
// account, a server-declared Brouillons (\Drafts) folder, and a Sent folder.
test('saves a reviewed reply to the actual Drafts mailbox and independently reads it after a restart', async ({
  page,
}) => {
  const port = process.env.SKYDOT_TEST_DRAFT_PORT,
    cert = process.env.SKYDOT_TEST_DRAFT_CA;
  test.skip(!port || !cert, 'Requires the disposable loopback IMAP fixture.');
  test.setTimeout(120000);
  const endpoint = '127.0.0.1:' + port,
    token = randomUUID();
  function mailbox(action: 'seed' | 'verify') {
    return execFileSync(
      'python3',
      [
        resolve(
          dirname(test.info().file),
          '../../../tests/helpers/personal-mail-draft-client.py',
        ),
        action,
        token,
      ],
      { encoding: 'utf8' },
    ).trim();
  }
  mailbox('seed');
  const fx = await botHandoffHttpFixture(undefined, {
    SKYDOT_IMAP_SERVERS: endpoint,
    NODE_EXTRA_CA_CERTS: cert!,
  });
  try {
    const http = page.request;
    expect(
      (
        await http.post(fx.origin + '/api/auth/login', { data: fx.credentials })
      ).status(),
    ).toBe(200);
    const opts = (await (
      await http.get(fx.origin + '/api/bot-groups/options')
    ).json()) as { workspaces: { jid: string }[] };
    const jid = opts.workspaces[0].jid;
    await page.goto(fx.origin + '/chat/' + encodeURIComponent(jid.slice(4)));
    await page.getByRole('button', { name: '添加文件', exact: true }).click();
    await page.getByRole('button', { name: '个人邮箱', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('邮箱服务').selectOption(endpoint);
    await dialog.getByLabel('邮箱账号').fill('reviewer@example.test');
    await dialog
      .getByLabel('应用专用密码或授权码')
      .fill('fixture-local-password');
    await dialog.getByRole('button', { name: '连接收件箱' }).click();
    await dialog.getByRole('button', { name: new RegExp(token) }).click();
    await expect(
      dialog.getByText('The delivery date is Friday.'),
    ).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: '写邮箱回复草稿' }),
    ).toHaveCount(0);
    await dialog.getByRole('button', { name: '允许保存到邮箱草稿箱' }).click();
    await dialog.getByRole('button', { name: '写邮箱回复草稿' }).click();
    await expect(dialog.getByText('目标文件夹：Brouillons')).toBeVisible();
    await expect(dialog.getByLabel(/收件人/)).toHaveValue(
      'review-queue@example.test',
    );
    await expect(dialog.getByLabel('回复主题')).toHaveValue(
      'Re: Review ' + token,
    );
    await dialog
      .getByLabel(/收件人/)
      .fill('first@example.test,second@example.test');
    await dialog.getByLabel('回复主题').fill('Re: 审核后的回复');
    await dialog
      .getByLabel('回复正文')
      .fill('同意在周五交付。\nPlease send the final checklist.');
    await dialog.getByRole('button', { name: '保存到邮箱草稿箱' }).click();
    await expect(dialog.getByText(/已在邮箱草稿箱中确认/)).toBeVisible();
    await fx.stop();
    await fx.start();
    await dialog.getByRole('button', { name: '核对保存状态' }).click();
    await expect(dialog.getByText(/已在邮箱草稿箱中确认/)).toBeVisible();
    expect(JSON.parse(mailbox('verify'))).toEqual({
      matchingDrafts: 1,
      originalUnread: true,
      matchingSentMessages: 0,
    });
    await dialog.getByRole('button', { name: '撤销草稿写入' }).click();
    await expect(dialog.getByText('当前仅允许读取个人邮箱。')).toBeVisible();
    expect(fx.requests).toHaveLength(0);
  } finally {
    await fx.dispose();
  }
});
