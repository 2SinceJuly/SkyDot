import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import { submitShare } from '../helpers/submit-share';

test('the installed-app share action reviews, scopes and delivers external text to the chosen Dot', async ({
  browser,
}) => {
  test.setTimeout(160_000);
  const f = await botHandoffHttpFixture(undefined, {
    SKYDOT_DURABLE_MAIN: 'true',
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
    readOnly: true,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const outgoing: unknown[] = [];
  page.on('request', (req) => {
    if (
      req.method() === 'POST' &&
      new URL(req.url()).pathname === '/api/messages'
    )
      outgoing.push(req.postDataJSON());
  });
  const evidence = async (p: Page, name: string) => {
    const dir = process.env.SKYDOT_SHARE_EVIDENCE_DIR;
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      await p.screenshot({
        path: path.join(dir, name + '.png'),
        animations: 'disabled',
      });
    }
  };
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
        name: '资料整理',
        avatar_shape: 'star',
        avatar_color: '#3b82f6',
        identity_prompt: '',
      }),
    );
    f.setModel(() => ({ text: '已收到分享的链接与说明。' }));
    await page.goto(f.origin + '/login');
    const cdp = await context.newCDPSession(page);
    const {
      url,
      data,
      errors: manifestErrors,
    } = await cdp.send('Page.getAppManifest');
    expect(manifestErrors.filter((error) => error.critical)).toEqual([]);
    const manifest = JSON.parse(data!);
    expect(manifest.launch_handler.client_mode).toBe('navigate-new');
    const target = manifest.share_target;
    expect(target.method).toBe('POST');
    expect(target.enctype).toBe('multipart/form-data');
    expect(target.params).toMatchObject({
      title: 'title',
      text: 'text',
      url: 'url',
      files: [
        { name: 'images', accept: ['image/jpeg', 'image/png', 'image/webp'] },
      ],
    });
    const launch = new URL(target.action, url);
    expect(launch.pathname).toBe('/share-inbox/receive');
    expect(
      new URL(target.action, 'https://example.test/mini/manifest.webmanifest')
        .pathname,
    ).toBe('/mini/share-inbox/receive');
    const sharedUrl = 'https://example.org/research?a=1&b=2';
    const title = '读书会参考资料';
    await submitShare(page, launch.href, {
      title,
      text: sharedUrl,
      url: sharedUrl,
    });
    await expect(page).toHaveURL(f.origin + '/login');
    await page.getByPlaceholder('请输入用户名').fill(f.credentials.username);
    await page
      .getByPlaceholder('请输入密码', { exact: true })
      .fill(f.credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(f.origin + '/share');
    const picker = page.getByLabel('接收的 Dot');
    const content = page.getByLabel('分享内容', { exact: true });
    const note = page.getByLabel('说明（选填）');
    await expect(content).toHaveValue(title + '\n\n' + sharedUrl);
    await picker.selectOption(dot.profile.id);
    const guidance = '请为下次读书会整理重点。';
    await note.fill(guidance);
    await page.reload();
    await expect(picker).toHaveValue(dot.profile.id);
    await expect(note).toHaveValue(guidance);
    const deepLink = f.origin + '/goals?view=artifacts';
    await page.goto(deepLink);
    await expect(
      page.getByRole('heading', { name: '我的工作', exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(deepLink);
    await page.goto(f.origin + '/share');
    await expect(picker).toHaveValue(dot.profile.id);
    await expect(note).toHaveValue(guidance);
    expect(
      (await page.request.post(f.origin + '/api/auth/logout')).ok(),
    ).toBeTruthy();
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page).toHaveURL(f.origin + '/login');
    await page.getByPlaceholder('请输入用户名').fill(f.credentials.username);
    await page
      .getByPlaceholder('请输入密码', { exact: true })
      .fill(f.credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(f.origin + '/share');
    await expect(picker).toHaveValue(dot.profile.id);
    await expect(note).toHaveValue(guidance);
    expect(outgoing).toHaveLength(0);
    await evidence(page, 'desktop-light-review');
    const sibling = await context.newPage();
    await sibling.goto(f.origin + '/bots?profile=' + dot.profile.id);
    const composer = sibling.getByRole('textbox').last();
    await composer.fill('这是一条独立的会话草稿');
    await page.setViewportSize({ width: 390, height: 844 });
    await evidence(page, 'phone-light-review');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => localStorage.setItem('skydot-theme', 'dark'));
    await page.reload();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(picker).toHaveValue(dot.profile.id);
    await expect(note).toHaveValue(guidance);
    await evidence(page, 'desktop-dark-review');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page.getByRole('button', { name: '发送', exact: true }),
    ).toBeInViewport();
    await evidence(page, 'phone-dark-review');
    await page.setViewportSize({ width: 390, height: 480 });
    await note.focus();
    await page
      .getByRole('button', { name: '发送', exact: true })
      .scrollIntoViewIfNeeded();
    await expect(
      page.getByRole('button', { name: '发送', exact: true }),
    ).toBeInViewport();
    expect(outgoing).toHaveLength(0);
    expect(f.requests).toHaveLength(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route(
      '**/api/messages',
      (route) =>
        route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"error":"temporary"}',
        }),
      { times: 1 },
    );
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('内容已保留');
    await expect(note).toHaveValue(guidance);
    expect(f.requests).toHaveLength(0);
    await page.getByRole('button', { name: '发送', exact: true }).dblclick();
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === '/chat/' + dot.folder &&
        url.searchParams.get('bot') === dot.profile.id,
    );
    await expect(
      page.getByText('已收到分享的链接与说明。', { exact: true }).last(),
    ).toBeVisible({ timeout: 35000 });
    await evidence(page, 'phone-delivered');
    const message =
      '分享内容\n' + title + '\n\n' + sharedUrl + '\n\n我的说明\n' + guidance;
    expect(outgoing).toHaveLength(2);
    expect(outgoing[1]).toMatchObject({
      chatJid: dot.jid,
      expectedAgentProfileId: dot.profile.id,
      content: message,
    });
    expect(
      db
        .prepare('SELECT chat_jid FROM messages WHERE content = ?')
        .all(message),
    ).toEqual([
      {
        chat_jid:
          dot.jid + '#agent:' + new URL(page.url()).searchParams.get('agent'),
      },
    ]);
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain(guidance);
    await expect(composer).toHaveValue('这是一条独立的会话草稿');
    await page.goto(f.origin + '/share');
    await expect(page.getByText(/没有待发送的内容/)).toBeVisible();
    const directShare = new URL('/share?text=%2Fclear', f.origin).href;
    await page.goto(directShare);
    await expect(content).toHaveValue('/clear');
    await page.getByRole('button', { name: '取消' }).click();
    await expect(page).not.toHaveURL(f.origin + '/share');
    await page.goto(f.origin + '/share');
    await expect(page.getByText(/没有待发送的内容/)).toBeVisible();
    await page.goto(directShare);
    await expect(content).toHaveValue('/clear');
    const second = {
      username: 'share_other_owner',
      password: 'Second9!' + randomUUID(),
    };
    await f.json(
      await f.call('/api/admin/users', 'POST', {
        ...second,
        role: 'member',
        must_change_password: false,
      }),
    );
    expect(
      (
        await sibling.request.post(f.origin + '/api/auth/login', {
          data: second,
        })
      ).ok(),
    ).toBeTruthy();
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(content).toHaveCount(0);
    await page.reload();
    await expect(page.getByText(/没有待发送的内容/)).toBeVisible();
    await expect(content).toHaveCount(0);
    expect(outgoing).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally {
    db.close();
    await context.close();
    await f.dispose();
  }
});
