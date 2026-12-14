import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

const source = 'https://updates.skydot.test/publisher.xml';
const endpoint = '/api/feed-subscriptions';
type Article = { slug: string; title: string; guid?: string; summary?: string };
type Sub = {
  id: string;
  revision: number;
  lastChecked: string;
  matched: number;
  runStatus: string | null;
  status: string;
};
type Run = {
  id: string;
  attempt: number;
  status: string;
  trigger_type: string;
};
const historical = { slug: 'history', title: '轨道旧公告' };
const first = { slug: 'flight', title: '轨道试验完成', guid: 'flight-1' };
const ignored = { slug: 'ocean', title: '海洋观测' };
const fallback = {
  slug: 'new-report',
  title: '公开研究月报',
  summary: '新的轨道测量',
};
const restored = { slug: 'antenna', title: '轨道天线恢复传输' };
const afterPause = { slug: 'launch', title: '轨道发射窗口' };
const inaccessible = { slug: 'private', title: '轨道访问已撤销' };
const pageLink = (slug: string) => 'https://articles.skydot.test/news/' + slug;
const xml = (articles: Article[]) =>
  '<rss version="2.0"><channel><title>航天项目公告</title>' +
  articles
    .map(
      (a) =>
        '<item><title>' +
        a.title +
        '</title><link>' +
        pageLink(a.slug) +
        '</link>' +
        (a.guid ? '<guid isPermaLink="false">' + a.guid + '</guid>' : '') +
        '<description>' +
        (a.summary ?? '') +
        '</description></item>',
    )
    .join('') +
  '</channel></rss>';

test('previews an owned source, checks real scheduled runs and delivers distinct article links into the selected Dot', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  let articles: Article[] = [historical];
  let version = 1,
    failures = 0,
    holdNext = false;
  let release: (() => void) | undefined;
  const received: { status: number; conditional: boolean }[] = [];
  const fixtureOrigin = createServer((req, res: ServerResponse) => {
    const serve = () => {
      if (res.destroyed) return;
      if (
        req.url !== '/publisher.xml' ||
        req.headers.host !== 'updates.skydot.test'
      ) {
        res.writeHead(404).end();
        return;
      }
      const etag = '"edition-' + version + '"';
      const status =
        failures > 0 ? 503 : req.headers['if-none-match'] === etag ? 304 : 200;
      if (failures > 0) failures--;
      received.push({ status, conditional: !!req.headers['if-none-match'] });
      res.writeHead(status, {
        'content-type': 'application/rss+xml; charset=utf-8',
        etag,
      });
      res.end(status === 200 ? xml(articles) : undefined);
    };
    if (holdNext) {
      holdNext = false;
      release = () => {
        release = undefined;
        serve();
      };
    } else serve();
  });
  fixtureOrigin.listen(0, '127.0.0.1');
  await once(fixtureOrigin, 'listening');
  const preload = fileURLToPath(
    new URL('../../../tests/helpers/public-feed-origin.mjs', import.meta.url),
  );
  const env = {
    SKYDOT_TEST_FEED_ORIGIN:
      'http://127.0.0.1:' + (fixtureOrigin.address() as { port: number }).port,
  };
  const f = await botHandoffHttpFixture(preload, env);
  const db = new Database(path.join(f.root, 'data/db/messages.db'), {
    readonly: true,
  });
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 850 },
    colorScheme: 'light',
  });
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
  });
  const outsider = await browser.newContext();
  ctx.setDefaultTimeout(12_000);
  phone.setDefaultTimeout(12_000);
  const evidence = process.env.SKYDOT_FEED_EVIDENCE;
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  const proof: Record<string, unknown> = {};
  const failuresOnPage: string[] = [];
  const getMessages = () =>
    db
      .prepare(
        "select id, chat_jid, content from messages where id glob 'builtin-private-*' order by rowid",
      )
      .all() as { id: string; chat_jid: string; content: string }[];
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const create = async (name: string) =>
      f.json<{ jid: string; folder: string; profile: { id: string } }>(
        await f.call('/api/agent-profiles/quick-create', 'POST', {
          request_id: randomUUID(),
          name,
          avatar_shape: 'star',
          avatar_color: '#3b82f6',
        }),
      );
    const target = await create('项目动态'),
      other = await create('个人笔记');
    const route =
      f.origin +
      '/chat/' +
      encodeURIComponent(target.folder) +
      '?bot=' +
      target.profile.id;
    const list = async (jid = target.jid) =>
      (
        await f.json<{ subscriptions: Sub[] }>(
          await f.call(endpoint + '?jid=' + encodeURIComponent(jid)),
        )
      ).subscriptions;
    const runs = (id: string) =>
      db
        .prepare(
          'select id,status,attempt,trigger_type from task_runs where task_id=? order by created_at',
        )
        .all(id) as Run[];
    for (const context of [ctx, phone]) {
      await context.addInitScript(() => {
        localStorage.setItem('skydot-theme', 'system');
      });
      expect(
        (
          await context.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).status(),
      ).toBe(200);
    }
    const dashboard = await ctx.newPage();
    dashboard.on('pageerror', (e) => failuresOnPage.push(e.message));
    await dashboard.goto(route);
    await dashboard.getByText('对话详情', { exact: true }).click();
    await dashboard
      .getByRole('button', { name: '关注来源', exact: true })
      .click();
    const dialog = dashboard.getByRole('dialog', { name: '关注来源' });
    await expect(dialog.getByText('这个 Dot 暂未关注来源。')).toBeVisible();
    const field = dialog.getByLabel('RSS 或 Atom 地址');
    const keyword = dialog.getByLabel('关键词（可选）');
    if (process.env.SKYDOT_FEED_LIVE === '1') {
      const inspected = [];
      for (const publicSource of [
        'https://www.rfc-editor.org/rfcrss.xml',
        'https://github.com/nodejs/node/releases.atom',
      ]) {
        await field.fill(publicSource);
        await dialog.getByRole('button', { name: '预览来源' }).click();
        await expect(
          dialog.getByRole('button', { name: '确认关注' }),
        ).toBeVisible({ timeout: 22_000 });
        const articles = await dialog.getByRole('link').evaluateAll((links) =>
          links.map((link) => ({
            title: link.textContent,
            link: link.getAttribute('href'),
          })),
        );
        expect(articles.length).toBeGreaterThan(0);
        inspected.push({
          source: publicSource,
          examples: articles.slice(0, 2),
        });
      }
      proof.publicPreviews = inspected;
    }
    await field.fill(source);
    await keyword.fill('轨道');
    await dialog.getByRole('button', { name: '预览来源' }).click();
    await expect(
      dialog.getByRole('link', { name: historical.title }),
    ).toHaveAttribute('href', pageLink(historical.slug));
    expect(await list()).toHaveLength(0);
    expect(getMessages()).toHaveLength(0);
    if (evidence)
      await dashboard.screenshot({
        path: path.join(evidence, 'preview-desktop.png'),
        animations: 'disabled',
      });
    await dialog.getByRole('button', { name: '确认关注' }).click();
    await expect(
      dialog.getByRole('heading', { name: '正在关注（1）' }),
    ).toBeVisible();
    const [saved] = await list();
    expect(getMessages()).toHaveLength(0);
    const duplicate = await f.json<{ existing: boolean }>(
      await f.call(endpoint, 'POST', {
        jid: target.jid,
        source,
      }),
    );
    expect(duplicate.existing).toBe(true);
    const check = async (
      action: () => Promise<unknown>,
      expected: 'success' | 'cancelled' = 'success',
    ) => {
      const before = new Set(runs(saved.id).map((run) => run.id));
      await action();
      await expect
        .poll(
          () =>
            runs(saved.id).some(
              (run) => !before.has(run.id) && run.status === expected,
            ),
          { timeout: 28_000 },
        )
        .toBe(true);
      return runs(saved.id).find(
        (run) => !before.has(run.id) && run.status === expected,
      )!;
    };
    const patch = async (action: string) => {
      const [latest] = await list();
      return f.json(
        await f.call(endpoint + '/' + saved.id, 'PATCH', {
          revision: latest.revision,
          action,
        }),
      );
    };
    articles = [first, ignored, fallback, historical];
    version++;
    const firstRun = await check(() =>
      dialog.getByRole('button', { name: '立即检查' }).click(),
    );
    await expect.poll(() => getMessages().length).toBe(2);
    const delivered = getMessages();
    expect(delivered.map((x) => x.chat_jid)).toEqual([target.jid, target.jid]);
    expect(delivered[0].content).toContain(pageLink(fallback.slug));
    expect(delivered[1].content).toContain(pageLink(first.slug));
    expect(await list(other.jid)).toEqual([]);
    const mobile = await phone.newPage();
    mobile.on('pageerror', (e) => failuresOnPage.push(e.message));
    await mobile.goto(route);
    await expect(
      mobile.getByRole('link', { name: first.title, exact: true }),
    ).toHaveAttribute('href', pageLink(first.slug));
    await expect(
      mobile.getByRole('link', { name: fallback.title, exact: true }),
    ).toHaveAttribute('href', pageLink(fallback.slug));
    if (evidence)
      await mobile.screenshot({
        path: path.join(evidence, 'articles-mobile-dark.png'),
        animations: 'disabled',
      });
    await check(() => patch('check'));
    expect(received.at(-1)?.status).toBe(304);
    articles = [
      { ...fallback, slug: fallback.slug + '#detail' },
      historical,
      ignored,
      first,
    ];
    version++;
    await check(() => patch('check'));
    expect(getMessages()).toHaveLength(2);
    await f.stop();
    await f.start(preload);
    expect((await list()).map((item) => item.id)).toEqual([saved.id]);
    await check(() => patch('check'));
    expect(getMessages()).toHaveLength(2);
    const checkedBeforeOutage = (await list())[0].lastChecked;
    failures = 1;
    articles = [restored, ...articles];
    version++;
    const beforeFailedCheck = received.length;
    const recovered = await check(() => patch('check'));
    expect(received.slice(beforeFailedCheck).map((x) => x.status)).toEqual([
      503, 200,
    ]);
    expect(recovered.attempt).toBeGreaterThan(1);
    expect((await list())[0].lastChecked).not.toBe(checkedBeforeOutage);
    expect(getMessages()).toHaveLength(3);
    await mobile.reload();
    await expect(
      mobile.getByRole('link', { name: restored.title }),
    ).toHaveAttribute('href', pageLink(restored.slug));
    await mobile.getByText('对话详情', { exact: true }).click();
    await mobile.getByRole('button', { name: '关注来源', exact: true }).click();
    const mobileDialog = mobile.getByRole('dialog', { name: '关注来源' });
    await expect(
      mobileDialog.getByRole('heading', { name: '航天项目公告' }),
    ).toBeVisible();
    if (evidence)
      await mobile.screenshot({
        path: path.join(evidence, 'manage-mobile-dark.png'),
        animations: 'disabled',
      });
    expect(
      await mobileDialog.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    const revokedAwaiting = async (act: () => Promise<unknown>) => {
      holdNext = true;
      const oldRuns = new Set(runs(saved.id).map((run) => run.id));
      await patch('check');
      await expect.poll(() => !!release, { timeout: 12_000 }).toBe(true);
      await act();
      release!();
      await expect
        .poll(
          () => runs(saved.id).find((run) => !oldRuns.has(run.id))?.status,
          { timeout: 10_000 },
        )
        .toBe('cancelled');
    };
    articles = [afterPause, ...articles];
    version++;
    await revokedAwaiting(() => patch('pause'));
    expect(getMessages()).toHaveLength(3);
    expect((await list())[0].status).toBe('paused');
    const paused = (await list())[0];
    expect(
      (
        await f.call(endpoint + '/' + saved.id, 'PATCH', {
          action: 'check',
          revision: paused.revision,
        })
      ).status,
    ).toBe(409);
    await check(() => patch('resume'));
    expect(getMessages()).toHaveLength(4);
    const outsiderCredentials = {
      username: 'feed_second_owner',
      password: 'Feed9!' + randomBytes(16).toString('hex'),
    };
    await f.json(
      await f.call('/api/admin/users', 'POST', {
        ...outsiderCredentials,
        role: 'admin',
        must_change_password: false,
      }),
    );
    expect(
      (
        await outsider.request.post(f.origin + '/api/auth/login', {
          data: outsiderCredentials,
        })
      ).status(),
    ).toBe(200);
    const crossList = await outsider.request.get(
      f.origin + endpoint + '?jid=' + encodeURIComponent(target.jid),
    );
    const crossChange = await outsider.request.patch(
      f.origin + endpoint + '/' + saved.id,
      { data: { action: 'pause', revision: (await list())[0].revision } },
    );
    const crossCreate = await outsider.request.post(f.origin + endpoint, {
      data: { jid: target.jid, source, keywords: [] },
    });
    expect([
      crossList.status(),
      crossChange.status(),
      crossCreate.status(),
    ]).toEqual([404, 404, 404]);
    const owner = (
      await f.json<{ user: { id: string } }>(await f.call('/api/auth/me'))
    ).user.id;
    articles = [inaccessible, ...articles];
    version++;
    await revokedAwaiting(async () => {
      expect(
        (
          await outsider.request.patch(f.origin + '/api/admin/users/' + owner, {
            data: { status: 'disabled' },
          })
        ).status(),
      ).toBe(200);
    });
    expect(getMessages()).toHaveLength(4);
    expect(
      (
        await outsider.request.patch(f.origin + '/api/admin/users/' + owner, {
          data: { status: 'active' },
        })
      ).status(),
    ).toBe(200);
    await f.json(await f.call('/api/auth/login', 'POST', f.credentials));
    expect(
      (
        await mobile.request.post(f.origin + '/api/auth/login', {
          data: f.credentials,
        })
      ).status(),
    ).toBe(200);
    await mobile.goto(route);
    await mobile.getByText('对话详情', { exact: true }).click();
    await mobile.getByRole('button', { name: '关注来源', exact: true }).click();
    await mobileDialog.getByRole('button', { name: '编辑关键词' }).click();
    await mobileDialog.getByLabel('更改关键词').fill('建筑');
    await mobileDialog.getByRole('button', { name: '保存关键词' }).click();
    await expect(mobileDialog.getByText(/匹配 建筑/)).toBeVisible();
    await check(() => patch('check'));
    expect(getMessages()).toHaveLength(4);
    const verifyRuns = runs(saved.id);
    await mobileDialog
      .getByRole('button', { name: '取消关注', exact: true })
      .click();
    const reread = mobile.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().includes(endpoint + '?jid=') &&
        response.status() === 200,
    );
    await mobileDialog.getByRole('button', { name: '确认取消关注' }).click();
    await expect(mobileDialog.getByRole('alert')).toContainText('订阅已更新');
    await reread;
    expect(await list()).toHaveLength(1);
    await mobileDialog.getByRole('button', { name: '确认取消关注' }).click();
    await expect(
      mobileDialog.getByText('这个 Dot 暂未关注来源。'),
    ).toBeVisible();
    expect(await list()).toEqual([]);
    expect(
      db
        .prepare(
          "select count(*) as total from router_state where key glob 'builtin:binding:*'",
        )
        .get(),
    ).toEqual({ total: 0 });
    expect(runs(saved.id)).toEqual([]);
    expect(getMessages()).toHaveLength(4);
    expect(f.requests).toHaveLength(0);
    expect(failuresOnPage).toEqual([]);
    Object.assign(proof, {
      verifiedAt: new Date().toISOString(),
      fixtureSource: source,
      received: received.map((r) => r.status),
      firstRun: firstRun.status,
      recoveryAttempts: recovered.attempt,
      automaticRuns: verifyRuns.map((r) => ({
        status: r.status,
        attempt: r.attempt,
        trigger: r.trigger_type,
      })),
      originalLinks: getMessages().map((x) => x.content),
      otherAccountHttp: [
        crossList.status(),
        crossChange.status(),
        crossCreate.status(),
      ],
      bindingsAfterCancel: 0,
      modelRequests: f.requests.length,
      browserErrors: failuresOnPage,
    });
    if (evidence)
      fs.writeFileSync(
        path.join(evidence, 'receipt.json'),
        JSON.stringify(proof, null, 2) + '\n',
      );
  } finally {
    release?.();
    await Promise.allSettled([ctx.close(), phone.close(), outsider.close()]);
    db.close();
    await f.dispose();
    await new Promise<void>((resolve) => fixtureOrigin.close(() => resolve()));
  }
});
