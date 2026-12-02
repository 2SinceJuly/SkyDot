import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

async function selectQuote(page: Page, text: string) {
  const row = page.locator('[data-conversation-timeline] [data-index]').filter({
    has: page.getByText(text, { exact: true }),
  });
  const menu = row.getByRole('button', { name: '消息菜单' });
  await menu.focus();
  await menu.press('Enter');
  const reply = page.getByRole('button', { name: '引用回复', exact: true });
  await expect(reply).toBeFocused();
  await reply.press('Enter');
  await expect(page.getByPlaceholder('输入消息...')).toBeFocused();
}

test('quote a previous message and keep the reply in its conversation', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const dot = await f.json<{
      profile: { id: string };
      jid: string;
      folder: string;
    }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '研究助手',
        avatar_shape: 'star',
        avatar_color: '#3b82f6',
        identity_prompt: '',
      }),
    );
    const createSession = async (name: string) =>
      (
        await f.json<{ session: { id: string } }>(
          await f.call(
            `/api/groups/${encodeURIComponent(dot.jid)}/sessions`,
            'POST',
            { name, runtime: 'node-durable' },
          ),
        )
      ).session.id;
    const other = await createSession('其他议题');
    const source = '甲方案需要两次评审。';
    const original = '整理两套可选方案。';
    const question = '第一次安排在周几？';
    f.setModel(() => ({ text: source }));
    for (const mobile of [false, true]) {
      const name = mobile ? '手机上的方案' : '桌面上的方案';
      const session = await createSession(name);
      await f.json(
        await f.call('/api/messages', 'POST', {
          chatJid: dot.jid,
          agentId: session,
          content: original,
        }),
      );
      const context = await browser.newContext({
        viewport: mobile
          ? { width: 390, height: 844 }
          : { width: 1440, height: 900 },
        isMobile: mobile,
        hasTouch: mobile,
      });
      try {
        await context.addInitScript(() =>
          localStorage.setItem('skydot-theme', 'system'),
        );
        expect(
          (
            await context.request.post(f.origin + '/api/auth/login', {
              data: f.credentials,
            })
          ).ok(),
        ).toBe(true);
        const page = await context.newPage();
        const url = `${f.origin}/chat/${dot.folder}?agent=${session}`;
        await page.goto(url);
        await expect(page.getByText(source, { exact: true })).toBeVisible({
          timeout: 35_000,
        });
        const input = page.getByPlaceholder('输入消息...');
        const cancel = page.getByRole('button', { name: '取消引用' });
        await input.fill(question);
        await selectQuote(page, original);
        await cancel.click();
        await expect(input).toHaveValue(question);

        await selectQuote(page, source);
        await page
          .getByRole('button', { name: 'Dot 和对话', exact: true })
          .click();
        const nav = page.locator('[data-conversation-navigation]');
        await nav.getByRole('link', { name: '研究助手的历史对话' }).click();
        await nav
          .getByRole('button')
          .filter({ has: page.getByText('其他议题', { exact: true }) })
          .click();
        await expect(page).toHaveURL(new RegExp('agent=' + other));
        await expect(cancel).toHaveCount(0);

        await page.goto(url);
        await selectQuote(page, source);
        await input.fill(question);
        const quoted =
          '引用「研究助手」的消息\n> ' + source + '\n\n' + question;
        const canvas = page.locator('[data-conversation-canvas]');
        const dock = canvas.locator('[data-composer-dock]');
        const timeline = canvas.locator('[data-conversation-timeline]');
        const canvasRect = await canvas.evaluate((el) =>
          el.getBoundingClientRect().toJSON(),
        );
        const dockRect = await dock.evaluate((el) =>
          el.getBoundingClientRect().toJSON(),
        );
        expect(canvasRect.bottom - dockRect.bottom).toBeLessThanOrEqual(16);
        await expect
          .poll(() =>
            timeline.evaluate((el) =>
              parseFloat(getComputedStyle(el).paddingBottom),
            ),
          )
          .toBeGreaterThanOrEqual(dockRect.height);
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme });
          await expect(page.locator('html')).toHaveClass(
            colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
          );
          await page.screenshot({
            path: test
              .info()
              .outputPath(
                `${mobile ? 'mobile' : 'desktop'}-${colorScheme}-quote.png`,
              ),
          });
        }
        if (mobile) {
          await page.evaluate(() => {
            Object.defineProperty(visualViewport!, 'height', {
              configurable: true,
              value: innerHeight - 280,
            });
            visualViewport!.dispatchEvent(new Event('resize'));
          });
          await expect
            .poll(() =>
              dock.evaluate((el) =>
                Math.round(el.getBoundingClientRect().bottom),
              ),
            )
            .toBe(Math.round(dockRect.bottom - 280));
          await page.screenshot({
            path: test.info().outputPath('mobile-keyboard-quote.png'),
          });
          await page.evaluate(() => {
            Reflect.deleteProperty(visualViewport!, 'height');
            visualViewport!.dispatchEvent(new Event('resize'));
          });
        }
        await page.route(
          '**/api/messages',
          (route) =>
            route.fulfill({
              status: 503,
              json: { error: 'Temporary failure' },
            }),
          { times: 1 },
        );
        const send = page.getByRole('button', {
          name: '发送消息',
          exact: true,
        });
        await send.click();
        await expect(
          page.getByText('发送失败，输入已保留，请重试', { exact: true }),
        ).toBeVisible();
        await expect(input).toHaveValue(question);
        await expect(cancel).toBeVisible();
        const priorCalls = f.requests.length;
        const response = page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === '/api/messages' &&
            r.request().method() === 'POST',
        );
        await send.click();
        expect((await response).ok()).toBe(true);
        await expect(cancel).toHaveCount(0);
        await expect
          .poll(
            () => {
              const message = f.requests
                .slice(priorCalls)
                .at(-1)
                ?.messages.filter((m) => m.role === 'user')
                .at(-1);
              return typeof message?.content === 'string'
                ? JSON.parse(message.content).content
                : undefined;
            },
            { timeout: 35_000 },
          )
          .toBe(quoted);
        await page.reload();
        await expect(timeline.getByText(quoted, { exact: true })).toBeVisible();
      } finally {
        await context.close();
      }
    }
  } finally {
    await f.dispose();
  }
});
