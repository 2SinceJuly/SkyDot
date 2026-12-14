import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

async function openChat(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => route.fulfill({ json: { options: ['local-pi'] } }),
  );
  await page.goto('/tests/e2e/mobile-chat-harness.html');
  return page.getByRole('textbox', { name: '消息内容' });
}

test('edits, retries and cancelled recognition stay in the correct draft', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let installed = false,
      attempts = 0;
    class Recognition {
      static async available() {
        return installed ? 'available' : 'downloadable';
      }
      static async install() {
        installed = true;
        return true;
      }
      get processLocally() {
        return this.local;
      }
      set processLocally(value: boolean) {
        this.local = value;
      }
      local = false;
      onresult?: (e: unknown) => void;
      onerror?: (e: unknown) => void;
      onstart?: () => void;
      onend?: () => void;
      start() {
        if (!this.local) throw Error('A recording must stay on device');
        if (++attempts === 1) {
          this.onerror?.({ error: 'not-allowed' });
          return;
        }
        this.onstart?.();
      }
      stop() {
        this.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: '明天再确认' } }],
        });
        this.onend?.();
      }
      abort() {
        setTimeout(() => {
          this.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: true, 0: { transcript: '已经取消' } }],
          });
          this.onend?.();
        }, 0);
      }
    }
    Object.defineProperty(window, 'SpeechRecognition', {
      value: Recognition,
      configurable: true,
    });
  });
  const input = await openChat(page);
  const mic = page.getByRole('button', { name: '本机听写' });
  await input.fill('第一项');
  await mic.click();
  await page.getByLabel('识别方式').selectOption('native');
  await page.getByRole('button', { name: '下载本机语音包' }).click();
  const start = page.getByRole('button', { name: '开始听写' });
  await start.click();
  await expect(page.getByRole('alert')).toContainText('未允许使用麦克风');
  await start.click();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('第一项');
  await mic.click();
  await page.getByLabel('识别方式').selectOption('native');
  await start.click();
  const text = page.getByRole('textbox', { name: '听写文字' });
  await text.fill('日期：');
  await page.getByRole('button', { name: '结束听写' }).click();
  await expect(text).toHaveValue('日期：明天再确认');
  await text.fill('周三再确认');
  await page.getByRole('button', { name: '加入草稿' }).click();
  await expect(input).toHaveValue('第一项\n周三再确认');

  let sent = '';
  await page.route('**/api/messages', (route) => {
    sent = route.request().postDataJSON().content;
    return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect.poll(() => sent).toBe('第一项\n周三再确认');
  await expect(input).toHaveValue(sent);
});

test('browsers with only remote recognition keep keyboard input', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'SpeechRecognition', { value: class {} });
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
  });
  const input = await openChat(page);
  await expect(page.getByRole('button', { name: '本机听写' })).toHaveCount(0);
  await page.getByRole('button', { name: '转写本地录音' }).click();
  const file = page.getByLabel('本地录音', { exact: true });
  await expect(file).toBeVisible();
  await file.setInputFiles({
    name: 'empty.wav',
    mimeType: 'audio/wav',
    buffer: Buffer.alloc(0),
  });
  await expect(page.getByRole('alert')).toHaveText(/非空且不超过 40 MB/);
  await file.evaluate((el) => {
    const input = el as HTMLInputElement,
      dt = new DataTransfer();
    dt.items.add(
      new File([new Uint8Array(40 * 1024 * 1024 + 1)], 'too-large.wav', {
        type: 'audio/wav',
      }),
    );
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(page.getByRole('alert')).toHaveText(/非空且不超过 40 MB/);
  await page.keyboard.press('Escape');
  await input.fill('继续输入');
  await expect(
    page.getByRole('button', { name: '发送消息', exact: true }),
  ).toBeEnabled();
});

test('two conversations of the same Dot keep independent drafts when switching', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const fixture = await botHandoffHttpFixture();
  const context = await browser.newContext();
  try {
    await fixture.json(
      await fixture.call('/api/config/system', 'PUT', {
        providerSetupSkipped: true,
      }),
    );
    const dot = await fixture.json<{ jid: string; folder: string }>(
      await fixture.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '记录员',
        avatar_shape: 'clover',
        avatar_color: '#10b981',
      }),
    );
    const sessions: string[] = [];
    for (const name of ['客户访谈', '内部会议']) {
      const { session } = await fixture.json<{ session: { id: string } }>(
        await fixture.call(
          `/api/groups/${encodeURIComponent(dot.jid)}/sessions`,
          'POST',
          { name, runtime: 'node-durable' },
        ),
      );
      sessions.push(session.id);
    }
    expect(
      (
        await context.request.post(fixture.origin + '/api/auth/login', {
          data: fixture.credentials,
        })
      ).ok(),
    ).toBe(true);
    const page = await context.newPage();
    const url = (index: number) =>
      `${fixture.origin}/chat/${dot.folder}?agent=${sessions[index]}`;
    await page.goto(url(0));
    const input = page.getByRole('textbox', { name: '消息内容' });
    await input.fill('跟进第一个客户');
    const select = async (name: string) => {
      await page
        .getByRole('button', { name: 'Dot 和对话', exact: true })
        .click();
      const nav = page.locator('[data-conversation-navigation]');
      await nav.getByRole('link', { name: '记录员的历史对话' }).click();
      await nav
        .getByRole('button')
        .filter({ has: page.getByText(name, { exact: true }) })
        .click();
    };
    await select('内部会议');
    await expect(page).toHaveURL(url(1));
    await expect(input).toHaveValue('');
    await input.fill('安排下周评审');
    await select('客户访谈');
    await expect(input).toHaveValue('跟进第一个客户');
    await select('内部会议');
    await expect(input).toHaveValue('安排下周评审');
  } finally {
    await context.close();
    await fixture.dispose();
  }
});
