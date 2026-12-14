import { expect, test } from '@playwright/test';

test('a preview stays out of chat until a current selection is explicitly added to the existing draft', async ({
  page,
}) => {
  const mail = {
    uid: 41,
    subject: '采购续约',
    from: '供应商 <supplier@example.test>',
    date: null,
    unread: true,
  };
  const calls: { url: string; data: unknown }[] = [];
  let revoked = false;
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const request = route.request(),
        url = new URL(request.url()).pathname;
      const data = request.method() === 'POST' ? request.postDataJSON() : null;
      calls.push({ url, data });
      if (url.endsWith('/personal-inbox/account'))
        return route.fulfill({
          json: {
            account: {
              id: 'connection-1',
              server: 'fixture',
              username: 'private@example.test',
            },
            servers: [],
            drafts: { version: 0, grant: null },
          },
        });
      if (url.endsWith('/personal-inbox/messages'))
        return route.fulfill({ json: { validity: '5', messages: [mail] } });
      if (url.endsWith('/personal-inbox/message')) {
        if (revoked)
          return route.fulfill({
            status: 409,
            json: { error: '邮箱连接已变更，请重新打开个人邮箱。' },
          });
        return route.fulfill({
          json: { ...mail, body: '三项原文条款。', truncated: false },
        });
      }
      if (url.endsWith('/session-runtimes'))
        return route.fulfill({ json: { options: ['local-pi'] } });
      return route.fulfill({ json: {} });
    },
  );
  await page.goto('/tests/e2e/mobile-chat-harness.html');
  const input = page.getByPlaceholder('输入消息...');
  await input.fill('原草稿');
  await page.getByRole('button', { name: '添加文件', exact: true }).click();
  await page.getByRole('button', { name: '个人邮箱', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /采购续约/ }).click();
  await expect(dialog.getByText('三项原文条款。')).toBeVisible();
  await expect(input).toHaveValue('原草稿');
  revoked = true;
  await dialog.getByRole('button', { name: '草拟回复' }).click();
  await expect(dialog.getByRole('alert')).toContainText('邮箱连接已变更');
  await expect(input).toHaveValue('原草稿');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: '个人邮箱', exact: true }).click();
  revoked = false;
  await dialog.getByRole('button', { name: /采购续约/ }).click();
  await dialog.getByRole('button', { name: '准备摘要' }).click();
  await expect(dialog).toBeHidden();
  await expect(input).toHaveValue(/^原草稿\n\n请总结[\s\S]*> 三项原文条款。$/);
  expect(
    calls
      .filter((c) => c.url.endsWith('/personal-inbox/message'))
      .map((c) => c.data),
  ).toEqual(
    Array(4).fill({
      jid: 'web:e2e-mobile',
      accountId: 'connection-1',
      validity: '5',
      uid: 41,
    }),
  );
  expect(calls.filter((c) => c.url === '/api/messages')).toHaveLength(0);
});
