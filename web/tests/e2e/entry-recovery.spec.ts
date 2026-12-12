import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

test('a signed-out deep link returns to the intended conversation after login', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const { groupId } = await f.createGroup();
    const url = f.origin + '/bot-groups/' + groupId;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url);
    const login = page.getByRole('button', { name: '登录', exact: true });
    await expect(login).toBeVisible();
    await page.screenshot({
      path: info.outputPath('phone-login.png'),
      scale: 'css',
    });
    await page
      .getByLabel('用户名', { exact: true })
      .fill(f.credentials.username);
    await page.getByLabel('密码', { exact: true }).fill(f.credentials.password);
    await login.click();
    await expect(page).toHaveURL(url);
    await expect(
      page.getByRole('button', { name: '提及 Dot', exact: true }),
    ).toBeVisible();
    expect(f.requests).toHaveLength(0);
  } finally {
    await f.dispose();
  }
});

test('an unavailable session check keeps the original route and retries in place', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    expect(
      (
        await page.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).ok(),
    ).toBe(true);
    const url = f.origin + '/bots?view=team';
    await page.route('**/api/auth/me', (route) =>
      route.fulfill({ status: 503, json: { error: 'unavailable' } }),
    );
    await page.goto(url);
    await expect(page.getByRole('alert')).toContainText('暂时无法确认登录状态');
    await expect(page).toHaveURL(url);
    await expect(
      page.getByRole('heading', { name: '我的 Dot', exact: true }),
    ).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath('check-retry.png'),
      scale: 'css',
    });
    await page.unroute('**/api/auth/me');
    await page.getByRole('button', { name: '重新连接' }).click();
    await expect(
      page.getByRole('heading', { name: '我的 Dot', exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(url);
    expect(f.requests).toHaveLength(0);
  } finally {
    await f.dispose();
  }
});

test('login remains reachable on short screens and explains rejected credentials', async ({
  page,
}, info) => {
  test.setTimeout(60000);
  const f = await botHandoffHttpFixture();
  try {
    await page.setViewportSize({ width: 390, height: 420 });
    await page.goto(f.origin + '/login');
    const submit = page.getByRole('button', { name: '登录', exact: true });
    await expect(submit).toBeVisible();
    await page.screenshot({
      path: info.outputPath('short-login.png'),
      scale: 'css',
    });
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport({ ratio: 1 });
    expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page
      .getByLabel('用户名', { exact: true })
      .fill(f.credentials.username);
    await page.getByLabel('密码', { exact: true }).fill('wrong-password');
    await submit.click();
    await expect(page.getByRole('alert')).toContainText('用户名或密码不正确');
    await expect(page.getByLabel('用户名', { exact: true })).toHaveValue(
      f.credentials.username,
    );
    await expect(page).toHaveURL(f.origin + '/login');
  } finally {
    await f.dispose();
  }
});

test('a rejected current password leaves the authenticated settings page open', async ({
  page,
}) => {
  test.setTimeout(60000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    expect(
      (
        await page.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).ok(),
    ).toBe(true);
    const url = f.origin + '/settings?tab=security';
    await page.goto(url);
    await page.getByLabel('当前密码', { exact: true }).fill('wrong-password');
    await page.getByLabel('新密码', { exact: true }).fill('Example-Only-123');
    await page.getByRole('button', { name: '修改密码', exact: true }).click();
    await expect(page.getByText(/当前密码不正确/)).toBeVisible();
    await expect(page).toHaveURL(url);
    expect((await page.request.get(f.origin + '/api/auth/me')).ok()).toBe(true);
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: '退出当前设备' }).click();
    await expect(page).toHaveURL(f.origin + '/login');
    await page
      .getByLabel('用户名', { exact: true })
      .fill(f.credentials.username);
    await page.getByLabel('密码', { exact: true }).fill(f.credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/\/chat\//);
  } finally {
    await f.dispose();
  }
});

test('system theme and changes in a second tab update the visible controls', async ({
  page,
  context,
}) => {
  test.setTimeout(60000);
  const f = await botHandoffHttpFixture();
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    expect(
      (
        await page.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).ok(),
    ).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.addInitScript(() =>
      localStorage.setItem('skydot-theme', 'system'),
    );
    await page.goto(f.origin + '/bots?view=team');
    await expect(
      page.getByRole('button', { name: '切换到深色模式' }),
    ).toBeVisible();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await expect(
      page.getByRole('button', { name: '切换到浅色模式' }),
    ).toBeVisible();
    const second = await context.newPage();
    await second.goto(f.origin + '/login');
    await second.evaluate(() => {
      localStorage.setItem('skydot-color-scheme', 'mint');
      localStorage.removeItem('skydot-theme');
    });
    await expect(page.locator('html')).toHaveClass(/theme-mint/);
    await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
    await expect(
      page.getByRole('button', { name: '切换到深色模式' }),
    ).toBeVisible();
    await second.close();
  } finally {
    await f.dispose();
  }
});
