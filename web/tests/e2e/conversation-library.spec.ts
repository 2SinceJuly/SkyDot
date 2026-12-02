import { randomBytes, randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import Database from 'better-sqlite3';
import { test, expect } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import type { LibraryPage } from '../../../src/conversation-library';

test('reopens actual files, images, links and source messages in the authorized chat', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const site = await botHandoffHttpFixture();
  const db = new Database(path.join(site.root, 'data/db/messages.db'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'skydot-chat-library-'));
  let externalRequests = 0;
  const article = createServer((req, res) => {
    if (req.url === '/notes') {
      externalRequests++;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('原文已打开');
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  article.listen(0, '127.0.0.1');
  await once(article, 'listening');
  const addr = article.address();
  if (!addr || typeof addr === 'string')
    throw new Error('missing local publisher port');
  const articleUrl = 'http://127.0.0.1:' + addr.port + '/notes';
  const desktop = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    acceptDownloads: true,
  });
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
    acceptDownloads: true,
  });
  const foreign = await browser.newContext();
  const evidence = process.env.SKYDOT_LIBRARY_EVIDENCE;
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  try {
    await site.json(
      await site.call('/api/config/system', 'PUT', {
        providerSetupSkipped: true,
      }),
    );
    const dot = await site.json<{
      folder: string;
      jid: string;
      profile: { id: string };
    }>(
      await site.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '设计资料',
        avatar_shape: 'clover',
        avatar_color: '#10b981',
      }),
    );
    const groupBase = '/api/groups/' + encodeURIComponent(dot.jid);
    async function session(name: string, runtime: 'local-pi' | 'node-durable') {
      return (
        await site.json<{ session: { id: string } }>(
          await site.call(groupBase + '/sessions', 'POST', { name, runtime }),
        )
      ).session.id;
    }
    const sessionA = await session('秋季图册', 'local-pi'),
      sessionB = await session('其他项目', 'node-durable');
    const jidA = dot.jid + '#agent:' + sessionA,
      jidB = dot.jid + '#agent:' + sessionB;
    const owner = (
      await site.json<{ user: { id: string } }>(await site.call('/api/auth/me'))
    ).user.id;
    const credentials = {
      username: 'library_reader',
      password: 'Test9!' + randomBytes(16).toString('hex'),
    };
    await site.json(
      await site.call('/api/admin/users', 'POST', {
        ...credentials,
        role: 'member',
        must_change_password: false,
      }),
    );
    for (const ctx of [desktop, mobile, foreign]) {
      await ctx.addInitScript(() =>
        localStorage.setItem('skydot-theme', 'system'),
      );
      expect(
        (
          await ctx.request.post(site.origin + '/api/auth/login', {
            data: ctx === foreign ? credentials : site.credentials,
          })
        ).status(),
      ).toBe(200);
    }
    const secondOwner = (
      await (await foreign.request.get(site.origin + '/api/auth/me')).json()
    ).user.id;
    const history = (
      id: string,
      jid: string,
      body: string,
      options: {
        sender?: string;
        mine?: number;
        kind?: string;
        attachments?: string;
      } = {},
    ) => {
      db.prepare(
        'insert or ignore into chats(jid,name,last_message_time) values(?,?,?)',
      ).run(jid, '测试会话', '2026-01-02T13:00:00.000Z');
      db.prepare(
        'insert into messages(id,chat_jid,sender,sender_name,content,timestamp,is_from_me,source_kind,attachments) values(?,?,?,?,?,?,?,?,?)',
      ).run(
        id,
        jid,
        options.sender || 'assistant',
        options.mine === 0 ? '小林' : '设计资料',
        body,
        '2026-01-02T13:00:00.000Z',
        options.mine ?? 1,
        options.kind ?? null,
        options.attachments ?? null,
      );
    };
    history('early', jidA, '历史参考 https://example.org/earlier');
    history(
      'oldfile',
      jidA,
      '[我上传了以下文件到工作区，请查看并使用]\n- 旧资料.txt',
      { mine: 0, sender: owner },
    );
    history('hidden', jidA, 'https://internal.example/secret', {
      sender: '__system__',
    });
    history('tool', jidA, 'https://internal.example/tool', {
      kind: 'task_summary',
    });
    history('code', jidA, '~~~txt\nhttps://internal.example/source\n~~~');
    history('other', jidB, '只有其他项目才能看到 https://other.example/file');
    history('removed', jidA, 'https://gone.example/file');
    db.prepare('delete from messages where chat_jid=? and id=?').run(
      jidA,
      'removed',
    );
    history('malformed', jidA, '旧附件格式', { attachments: '{bad' });
    history('legacy-image', jidA, '已清理的旧图片', {
      attachments: JSON.stringify([
        null,
        'invalid',
        { type: 'plugin_expansion', data: 'secret' },
      ]),
    });
    for (let i = 0; i < 28; i++) history('filler' + i, jidA, '旧项目记录 ' + i);
    history(
      'assistant-source',
      jidA,
      '已整理图册的[来源说明](https://example.org/project)。',
    );
    const docName = '交付清单.txt',
      dirName = '审校',
      text = '供项目核对的真实文件。\n';
    const folder = path.join(temp, dirName);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, docName), text);
    const png = fs.readFileSync(
      new URL('../../public/icons/icon-192.png', import.meta.url),
    );
    const page = await desktop.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const chatUrl = site.origin + '/chat/' + dot.folder + '?agent=' + sessionA;
    await page.goto(chatUrl);
    await expect(page.getByPlaceholder('输入消息...')).toBeVisible();
    await page.locator('input[webkitdirectory]').setInputFiles(folder);
    await expect(
      page.getByText(dirName + '/' + docName, { exact: true }),
    ).toBeVisible();
    await page
      .locator('input[accept="image/*"]')
      .setInputFiles({ name: '图样.png', mimeType: 'image/png', buffer: png });
    await expect(page.locator('img[src^="blob:"]')).toHaveCount(1);
    await page
      .getByPlaceholder('输入消息...')
      .fill('请核对这张样图。项目原文 ' + articleUrl);
    site.setModel(() => ({ text: '图样已收到。' }));
    const actualReceipt = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === '/api/messages' &&
        r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const sent = await actualReceipt;
    expect(sent.ok(), await sent.text()).toBe(true);
    const messageReceipt = await sent.json();
    expect(
      db
        .prepare('select chat_jid from messages where id=?')
        .get(messageReceipt.messageId),
    ).toEqual({ chat_jid: jidA });
    const lib = (
      mode: string,
      extra: Record<string, string> = {},
      agent = sessionA,
    ) =>
      site.origin +
      groupBase +
      '/messages?' +
      new URLSearchParams({ library: mode, agentId: agent, ...extra });
    const list = async (kind: string, extra: Record<string, string> = {}) => {
      const res = await desktop.request.get(lib(kind, extra));
      expect(res.status()).toBe(200);
      return (await res.json()) as LibraryPage;
    };
    await expect
      .poll(async () => (await list('images')).items.length, {
        timeout: 30_000,
      })
      .toBe(1);
    const images = await list('images'),
      files = await list('files');
    expect(JSON.stringify(images)).not.toContain(
      png.toString('base64').slice(0, 18),
    );
    expect(images.items[0].chatJid).toBe(jidA);
    const row = images.items[0];
    const ref = {
      sourceId: row.id,
      sourceJid: row.chatJid,
      index: String(row.index),
    };
    expect((await desktop.request.get(lib('image', ref))).status()).toBe(200);
    const img = await desktop.request.get(lib('image', ref));
    expect(img.headers()['content-type']).toContain('image/png');
    expect(await img.body()).toEqual(png);
    const file = files.items.find((i) => i.downloadable);
    expect(file?.label).toBe(dirName + '/' + docName);
    const pathTo = (item: { id: string; chatJid: string; index: number }) => ({
      sourceId: item.id,
      sourceJid: item.chatJid,
      index: String(item.index),
    });
    expect(
      (await desktop.request.get(lib('source', ref, sessionB))).status(),
    ).toBe(404);
    expect(
      (await desktop.request.get(lib('image', ref, sessionB))).status(),
    ).toBe(404);
    for (const kind of ['images', 'files', 'links', 'source', 'image', 'file'])
      expect((await foreign.request.get(lib(kind, ref))).status()).toBe(404);
    let cursor: LibraryPage['next'] = null;
    const all: string[] = [];
    let pages = 0;
    do {
      const result = await list(
        'links',
        cursor ? { beforeJid: cursor.chatJid, beforeId: cursor.id } : {},
      );
      pages++;
      all.push(...result.items.map((x) => x.url!));
      cursor = result.next;
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    expect(all).toContain(articleUrl);
    expect(all).toContain('https://example.org/earlier');
    expect(all.join(' ')).not.toMatch(
      /internal\.example|other\.example|gone\.example/,
    );
    const other = await desktop.request.get(lib('links', {}, sessionB));
    expect(
      (await other.json()).items.map((v: { url: string }) => v.url),
    ).toEqual(['https://other.example/file']);
    const fileJump = await desktop.request.get(lib('file', pathTo(file!)), {
      maxRedirects: 0,
    });
    const realFile = await desktop.request.get(lib('file', pathTo(file!)));
    expect(fileJump.status()).toBe(302);
    expect(realFile.status()).toBe(200);
    expect(await realFile.text()).toBe(text);
    const uploaded = await desktop.request.post(
      site.origin + groupBase + '/files',
      {
        multipart: {
          files: {
            name: docName,
            mimeType: 'text/plain',
            buffer: Buffer.from('另一个同名文件'),
          },
          path: '另一个目录',
        },
      },
    );
    expect(uploaded.status()).toBe(200);
    for (const [ctx, screen] of [
      [desktop, 'desktop-light'],
      [mobile, 'mobile-dark'],
    ] as const) {
      const p = ctx === desktop ? page : await ctx.newPage();
      if (ctx === mobile) await p.goto(chatUrl);
      p.setDefaultTimeout(12_000);
      await p.locator('summary').filter({ hasText: '对话详情' }).click();
      await p.getByRole('button', { name: '聊天资料', exact: true }).click();
      const sheet = p.getByRole('dialog', { name: '聊天资料' });
      await expect(sheet).toBeVisible();
      await sheet.getByRole('button', { name: '查看图片' }).first().click();
      const preview = sheet.getByRole('img', { name: '图片 1 · PNG' });
      await expect
        .poll(() =>
          preview.evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBe(192);
      if (evidence && ctx === desktop)
        await p.screenshot({
          path: path.join(evidence, 'image-desktop-light.png'),
          animations: 'disabled',
        });
      const originalOpen = p.waitForEvent('popup');
      await sheet.getByRole('link', { name: '打开原图' }).click();
      const originalImage = await originalOpen;
      await expect
        .poll(() =>
          originalImage
            .locator('img')
            .evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBe(192);
      await originalImage.close();
      await sheet.getByRole('button', { name: '查看原消息' }).click();
      const source = sheet.getByRole('article', { name: '原消息' });
      await expect(source.getByText(/请核对这张样图/)).toBeVisible();
      if (evidence && ctx === mobile)
        await p.screenshot({
          path: path.join(evidence, 'source-mobile-dark.png'),
          animations: 'disabled',
        });
      await sheet.getByRole('button', { name: '返回资料' }).click();
      await sheet.getByRole('button', { name: '文件', exact: true }).click();
      await expect(
        sheet.getByText(dirName + '/' + docName, { exact: true }),
      ).toBeVisible();
      const pending = p.waitForEvent('download');
      await sheet.getByRole('button', { name: '下载当前文件' }).click();
      const download = await pending;
      expect(download.suggestedFilename()).toBe(docName);
      const dest = path.join(temp, 'download-' + screen);
      await download.saveAs(dest);
      expect(fs.readFileSync(dest, 'utf8')).toBe(text);
      await sheet.getByRole('button', { name: '查看更早的资料' }).click();
      await expect(sheet.getByText('旧记录未保存完整路径')).toBeVisible();
      if (evidence && ctx === desktop)
        await p.screenshot({
          path: path.join(evidence, 'files-desktop-light.png'),
          animations: 'disabled',
        });
      await sheet.getByRole('button', { name: '链接', exact: true }).click();
      const localRow = sheet
        .getByRole('listitem')
        .filter({ hasText: articleUrl });
      await expect(localRow).toBeVisible();
      if (ctx === mobile) {
        await expect(
          sheet.getByText('来源说明', { exact: true }),
        ).toBeVisible();
        if (evidence)
          await p.screenshot({
            path: path.join(evidence, 'links-mobile-dark.png'),
            animations: 'disabled',
          });
        expect(externalRequests).toBe(0);
        const popup = p.waitForEvent('popup');
        await localRow.getByRole('link', { name: '打开链接' }).click();
        const opened = await popup;
        await expect(opened.getByText('原文已打开')).toBeVisible();
        await opened.close();
        expect(externalRequests).toBe(1);
      }
      expect(
        await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
    }
    const localFile = pathTo(file!);
    const encoded = Buffer.from(dirName + '/' + docName).toString('base64url');
    expect(
      (
        await desktop.request.delete(
          site.origin + groupBase + '/files/' + encoded,
        )
      ).ok(),
    ).toBe(true);
    expect((await desktop.request.get(lib('file', localFile))).status()).toBe(
      404,
    );
    db.prepare('delete from messages where id=? and chat_jid=?').run(
      row.id,
      jidA,
    );
    for (const action of ['source', 'image', 'file', 'link'])
      expect((await desktop.request.get(lib(action, ref))).status()).toBe(404);
    expect((await list('images')).items).toEqual([]);
    // A local runner can outlive the HTTP fixture on Windows. Stop it through its owner before revoking access.
    const stopped = await site.call(
      '/api/groups/' + encodeURIComponent(jidA) + '/stop',
      'POST',
    );
    expect(stopped.ok).toBe(true);
    db.prepare('update registered_groups set created_by=? where jid=?').run(
      secondOwner,
      dot.jid,
    );
    expect((await desktop.request.get(lib('links'))).status()).toBe(404);
    expect(
      (
        await desktop.request.get(
          lib('source', { sourceId: 'early', sourceJid: jidA }),
        )
      ).status(),
    ).toBe(404);
    expect(errors).toEqual([]);
    if (evidence)
      fs.writeFileSync(
        path.join(evidence, 'receipt.json'),
        JSON.stringify(
          {
            verifiedAt: new Date().toISOString(),
            viewports: ['1440 × 900', '390 × 844'],
            isolatedSessions: 2,
            users: 2,
            uploadPath: dirName + '/' + docName,
            downloadSha256: createHash('sha256').update(text).digest('hex'),
            imageBytes: png.length,
            originalImageBytesMatched: true,
            listingContainsImagePayload: false,
            pages,
            oldFilesWithAmbiguousPath: 'source only',
            sameNamedFileInAnotherDirectory: true,
            externalRequestsBeforeOpen: 0,
            externalRequestsAfterOpen: 1,
            foreignOwnerStatus: 404,
            wrongSessionStatus: 404,
            afterFileRemoval: 404,
            afterMessageDeletion: 404,
            afterAccessRevoked: 404,
            browserErrors: errors,
          },
          null,
          2,
        ) + '\n',
      );
  } finally {
    await Promise.all([desktop.close(), mobile.close(), foreign.close()]);
    db.close();
    article.closeAllConnections();
    await new Promise<void>((resolve) => article.close(() => resolve()));
    await site.dispose();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
