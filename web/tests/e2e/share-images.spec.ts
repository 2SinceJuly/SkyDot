import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import { submitShare } from '../helpers/submit-share';

async function photo(
  page: Page,
  type: 'jpeg' | 'webp',
  name: string,
  color: string,
) {
  const data = await page.evaluate(
    async ({ type, color }) => {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 24;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 32, 24);
      return canvas.toDataURL('image/' + type).split(',')[1];
    },
    { type, color },
  );
  return {
    name,
    mimeType: 'image/' + type,
    buffer: Buffer.from(data, 'base64'),
  };
}
async function seedFixture(durable: boolean) {
  const f = await botHandoffHttpFixture(undefined, {
    SKYDOT_DURABLE_MAIN: String(durable),
    SKYDOT_DURABLE_RUNTIME: String(durable),
  });
  await f.json(
    await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
  );
  const dot = await f.json<{
    jid: string;
    folder: string;
    profile: { id: string };
  }>(
    await f.call('/api/agent-profiles/quick-create', 'POST', {
      request_id: randomUUID(),
      name: '图片整理',
      avatar_shape: 'star',
      avatar_color: '#3b82f6',
    }),
  );
  return { f, dot };
}
test('real multipart share previews and sends only selected originals once after a lost acknowledgement', async ({
  browser,
}) => {
  test.setTimeout(145000);
  const { f, dot } = await seedFixture(false);
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const page = await ctx.newPage();
  const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'), {
    readOnly: true,
  });
  try {
    expect(
      (
        await ctx.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).ok(),
    ).toBeTruthy();
    await page.goto(f.origin);
    const cdp = await ctx.newCDPSession(page);
    const manifest = await cdp.send('Page.getAppManifest');
    const action = new URL(
      JSON.parse(manifest.data!).share_target.action,
      manifest.url,
    ).href;
    const png = {
      name: '资料截图.png',
      mimeType: 'image/png',
      buffer: fs.readFileSync(
        new URL(
          '../../../docs/evidence/issue-16/desktop-light-review.png',
          import.meta.url,
        ),
      ),
    };
    const jpeg = await photo(page, 'jpeg', '待移除.jpg', '#cb7942');
    const webp = await photo(page, 'webp', '色卡.webp', '#218496');
    const outgoing: {
      requestId: string;
      chatJid: string;
      attachments: { mimeType: string; data: string }[];
    }[] = [];
    page.on('request', (req) => {
      if (
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/api/messages'
      )
        outgoing.push(req.postDataJSON());
    });
    await submitShare(page, action, { title: '本周需要整理的资料' }, [
      png,
      jpeg,
      webp,
    ]);
    const images = page.getByRole('region', { name: '分享图片' });
    await expect(images.getByRole('img')).toHaveCount(3);
    await expect
      .poll(() =>
        images
          .getByRole('img')
          .evaluateAll((els) =>
            els.every((img) => (img as HTMLImageElement).naturalWidth > 0),
          ),
      )
      .toBe(true);
    await page.getByLabel('接收的 Dot').selectOption(dot.profile.id);
    await page.getByRole('button', { name: '移除 待移除.jpg' }).click();
    const note = page.getByLabel('说明（选填）');
    await note.fill('按原图保留资料和色卡');
    await page.reload();
    await expect(images.getByRole('img')).toHaveCount(2);
    await expect(note).toHaveValue('按原图保留资料和色卡');
    const draft = await page.evaluate(() => JSON.stringify(sessionStorage));
    expect(draft).not.toContain(png.buffer.toString('base64').slice(0, 90));
    expect(draft).not.toContain(png.name);
    expect(await page.getByLabel('接收的 Dot').inputValue()).toBe(
      dot.profile.id,
    );
    const evidence = process.env.SKYDOT_SHARE_IMAGE_EVIDENCE_DIR;
    if (evidence) {
      fs.mkdirSync(evidence, { recursive: true });
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate(
          (theme) => localStorage.setItem('skydot-theme', theme),
          theme,
        );
        await page.reload();
        await expect(images.getByRole('img')).toHaveCount(2);
        for (const width of [1440, 390]) {
          await page.setViewportSize({
            width,
            height: width === 390 ? 844 : 900,
          });
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          await page.screenshot({
            path: path.join(evidence, theme + '-' + width + '.png'),
            animations: 'disabled',
          });
        }
      }
    }
    expect(outgoing).toHaveLength(0);
    expect(f.requests).toHaveLength(0);
    f.setModel(() => ({ text: '已收到两张图片。' }));
    await page.route(
      '**/api/messages',
      async (route) => {
        const res = await route.fetch();
        expect(res.status()).toBe(200);
        await route.abort('failed');
      },
      { times: 1 },
    );
    const send = page.getByRole('button', { name: '发送', exact: true });
    await send.click();
    await expect(page.getByRole('alert')).toContainText('内容已保留');
    await expect(page.getByLabel('接收的 Dot')).toBeDisabled();
    await send.click();
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === '/chat/' + dot.folder &&
        url.searchParams.get('bot') === dot.profile.id,
    );
    await expect(
      page.getByText('已收到两张图片。', { exact: true }).last(),
    ).toBeVisible({ timeout: 45000 });
    expect(outgoing).toHaveLength(2);
    expect(outgoing[1]).toMatchObject({
      requestId: outgoing[0].requestId,
      chatJid: dot.jid,
    });
    const expected = [png, webp].map((f) => ({
      type: 'image',
      mimeType: f.mimeType,
      data: f.buffer.toString('base64'),
    }));
    expect(outgoing[1].attachments).toEqual(expected);
    const rows = db
      .prepare(
        'SELECT chat_jid,attachments FROM messages WHERE content=? AND is_from_me=0',
      )
      .all('分享内容\n本周需要整理的资料\n\n我的说明\n按原图保留资料和色卡');
    expect(rows).toHaveLength(1);
    expect(rows[0].chat_jid).toBe(dot.jid);
    expect(JSON.parse(String(rows[0].attachments))).toEqual(expected);
    await page.goto(f.origin + '/share');
    await expect(page.getByText(/没有待发送的内容/)).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise<number>((resolve, reject) => {
              const open = indexedDB.open(
                'skydot:share-images:/share-inbox/',
                1,
              );
              open.onerror = () => reject(open.error);
              open.onsuccess = () => {
                const db = open.result;
                const count = db
                  .transaction('batches')
                  .objectStore('batches')
                  .count();
                count.onsuccess = () => {
                  db.close();
                  resolve(count.result);
                };
                count.onerror = () => reject(count.error);
              };
            }),
        ),
      )
      .toBe(0);
    expect(f.requests).toHaveLength(1);
  } finally {
    db.close();
    await ctx.close();
    await f.dispose();
  }
});

test('shared photos honor ownership, expiry, size, decoding, and text-only destinations', async ({
  browser,
}) => {
  test.setTimeout(150000);
  const { f, dot } = await seedFixture(true),
    ctx = await browser.newContext(),
    page = await ctx.newPage();
  try {
    await page.goto(f.origin + '/login');
    const action = f.origin + '/share-inbox/receive',
      img = await photo(page, 'jpeg', '私人照片.jpg', '#40715c');
    const posted: string[] = [];
    page.on('request', (req) => {
      if (
        req.method() === 'POST' &&
        new URL(req.url()).pathname === '/api/messages'
      )
        posted.push(req.url());
    });
    await submitShare(page, action, {}, [img]);
    await expect(page).toHaveURL(f.origin + '/login');
    await page.getByPlaceholder('请输入用户名').fill(f.credentials.username);
    await page
      .getByPlaceholder('请输入密码', { exact: true })
      .fill(f.credentials.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('请先登录');
    await submitShare(page, action, {}, [
      { ...img, buffer: Buffer.from([255, 216, 255, 0]) },
    ]);
    await expect(page.getByRole('alert')).toContainText('PNG、JPEG 或 WebP');
    await submitShare(
      page,
      action,
      {},
      Array.from({ length: 5 }, () => img),
    );
    await expect(page.getByRole('alert')).toContainText('每次最多 4 张');
    await submitShare(page, action, {}, [
      { ...img, buffer: Buffer.alloc(4 * 1024 * 1024 + 1) },
    ]);
    await expect(page.getByRole('alert')).toContainText('每张图片最多 4 MB');
    expect(
      (
        await page.request.post(action, {
          multipart: { text: 'worker bypass' },
          maxRedirects: 0,
        })
      ).status(),
    ).toBe(303);
    const old = await f.json<{ durableMainAgentId: string }>(
      await f.call('/api/messages', 'POST', {
        chatJid: dot.jid,
        requestId: randomUUID(),
        content: '创建持久主对话',
      }),
    );
    expect(old.durableMainAgentId).toBeTruthy();
    await submitShare(page, action, { text: '草稿内容' }, [img]);
    await expect(page.getByRole('img', { name: img.name })).toBeVisible();
    await page.getByLabel('接收的 Dot').selectOption(dot.profile.id);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('主对话只接收文字');
    await expect(
      page.getByRole('button', { name: '移除 ' + img.name }),
    ).toBeEnabled();
    const shareId = () =>
      page.evaluate(
        () =>
          Object.keys(sessionStorage)
            .map((k) =>
              k.startsWith('skydot:share-draft:')
                ? JSON.parse(sessionStorage.getItem(k)!)
                : null,
            )
            .find(Boolean)?.imageShare as string,
      );
    const key = await shareId();
    await page.evaluate(
      (id) =>
        new Promise<void>((resolve, reject) => {
          const req = indexedDB.open('skydot:share-images:/share-inbox/', 1);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('batches', 'readwrite');
            const store = tx.objectStore('batches'),
              get = store.get(id);
            get.onsuccess = () => {
              store.put({ ...get.result, expires: Date.now() - 1000 });
            };
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        }),
      key,
    );
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('已过期');
    await expect(
      page.getByRole('button', { name: '发送', exact: true }),
    ).toBeDisabled();
    await submitShare(page, action, { text: '只有主人可见' }, [img]);
    await expect(page.getByRole('img', { name: img.name })).toBeVisible();
    const original = await shareId();
    const other = {
      username: 'image_receiver_two',
      password: f.credentials.password,
    };
    await f.json(
      await f.call('/api/admin/users', 'POST', {
        ...other,
        role: 'member',
        must_change_password: false,
      }),
    );
    expect(
      (
        await ctx.request.post(f.origin + '/api/auth/login', { data: other })
      ).ok(),
    ).toBeTruthy();
    await page.goto(f.origin + '/share?imageShare=' + original);
    await expect(page.getByRole('alert')).toContainText('当前账号无法读取');
    await expect(page.getByRole('img', { name: img.name })).toHaveCount(0);
    await expect(page.getByLabel('分享内容', { exact: true })).toHaveValue('');
    expect(posted).toEqual([]);
  } finally {
    await ctx.close();
    await f.dispose();
  }
});
