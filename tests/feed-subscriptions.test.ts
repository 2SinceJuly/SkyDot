import { describe, expect, it } from 'vitest';
import {
  fetchFeed,
  canonicalFeedUrl,
  type FeedFetchResult,
  type FeedTransport,
} from '../src/feed-fetch.js';
import {
  parseFeed,
  MAX_FEED_BYTES,
  MAX_FEED_ENTRIES,
} from '../src/feed-parser.js';
import {
  initialFeedState,
  advanceFeed,
  drainFeedQueue,
  feedPreview,
  MAX_RECENT_KEYS,
} from '../src/feed-subscription-state.js';

const source = 'https://updates.example.org/all.xml';
const now = '2026-01-01T09:00:00Z';
const options = { source, keywords: ['航天', 'Release'] };
type Entry = {
  title: string;
  url: string;
  guid?: string;
  description?: string;
};
const rss = (items: Entry[]) =>
  '<rss version="2.0"><channel><title>工程周报</title>' +
  items
    .map(
      (item) =>
        '<item><title>' +
        item.title +
        '</title><link>' +
        item.url +
        '</link>' +
        (item.guid
          ? '<guid isPermaLink="false">' + item.guid + '</guid>'
          : '') +
        '<description><![CDATA[' +
        (item.description ?? '') +
        ']]></description></item>',
    )
    .join('') +
  '</channel></rss>';
const story = (title: string, slug: string, guid?: string) => ({
  title,
  url: 'https://updates.example.org/news/' + slug,
  guid,
});
const reply = (items: Entry[]): FeedFetchResult => ({
  snapshot: parseFeed(rss(items), source),
  etag: '"news"',
  finalUrl: source,
});

describe('RSS and Atom article fields', () => {
  it('uses original article links, text-only summaries, fallback permalinks, and bounded entries', () => {
    const xml =
      '<rss version="2.0" xmlns:d="http://purl.org/dc/elements/1.1/"><channel><title>新闻 &amp; 动态</title>' +
      '<item><title>更新</title><guid>https://example.org/permalink</guid><d:date>2026-01-01T00:00:00Z</d:date><description><![CDATA[ <p>Ｒｅｌｅａｓｅ</p> ]]></description></item>' +
      '<item><title>内部引用</title><guid isPermaLink="false">https://example.org/not-an-article</guid></item>' +
      '<item><title>空链接</title><link></link></item></channel></rss>';
    const parsed = parseFeed(xml, source);
    expect(parsed.title).toBe('新闻 & 动态');
    expect(parsed.articles).toHaveLength(1);
    expect(parsed.articles[0]).toMatchObject({
      link: 'https://example.org/permalink',
      summary: 'Ｒｅｌｅａｓｅ',
      published: '2026-01-01T00:00:00.000Z',
    });
    expect(feedPreview(parsed, ['release'])).toHaveLength(1);
    expect(feedPreview(parsed, ['没有'])).toEqual([]);
    const many = reply(
      Array.from({ length: MAX_FEED_ENTRIES + 10 }, (_, i) =>
        story('更新' + i, '' + i),
      ),
    );
    expect(many.snapshot!.articles).toHaveLength(MAX_FEED_ENTRIES);
  });
  it('reads Atom namespaces, alternate links, xml:base, XHTML titles, and ignores unrelated extensions', () => {
    const parsed = parseFeed(
      '<a:feed xmlns:a="http://www.w3.org/2005/Atom" xmlns:m="urn:other" xml:base="https://example.org/archive/"><a:title>Atom 来源</a:title><a:entry xml:base="2026/"><a:id>urn:article:1</a:id><m:link href="fake"/><a:link rel="self" href="api"/><a:link href="post#section"/><a:title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">季度 <b>更新</b></div></a:title><a:summary>公开说明</a:summary><a:updated>2026-01-02T09:00:00Z</a:updated></a:entry></a:feed>',
      source,
    );
    expect(parsed.articles).toHaveLength(1);
    expect(parsed.articles[0]).toMatchObject({
      title: '季度 更新',
      link: 'https://example.org/archive/2026/post#section',
      summary: '公开说明',
      published: '2026-01-02T09:00:00.000Z',
    });
  });
  it('requires a valid syndication document and bounded XML', () => {
    for (const xml of [
      '<html/>',
      '<rss/>',
      '<rss><channel>',
      '<!DOCTYPE rss><rss><channel/></rss>',
      '<rss><channel>' +
        '<a>'.repeat(50) +
        '</a>'.repeat(50) +
        '</channel></rss>',
    ]) {
      expect(() => parseFeed(xml, source)).toThrow();
    }
    expect(() => parseFeed(' '.repeat(MAX_FEED_BYTES + 1), source)).toThrow(
      '1 MiB',
    );
  });
  it('preserves hash-routed articles and their original deep links', () => {
    const data = reply([
      story('路由一', 'app#/articles/1'),
      story('路由二', 'app#/articles/2'),
      story('锚点', 'doc#first'),
      story('同文第二节', 'doc#second'),
    ]);
    expect(data.snapshot!.articles.map((a) => a.link)).toEqual(
      ['app#/articles/1', 'app#/articles/2', 'doc#first'].map(
        (p) => 'https://updates.example.org/news/' + p,
      ),
    );
  });
  it('requires an ordinary public web link and deduplicates fragments and GUIDs', () => {
    const list = [
      story('第一条', 'one', 'same'),
      story('重复 GUID', 'two', 'same'),
      story('重复链接', 'one#other'),
      { title: '本地文档', url: 'file:///doc' },
      { title: '本机页面', url: 'http://localhost/page' },
      { title: '凭据地址', url: 'https://test:test@example.org/news' },
    ];
    expect(reply(list).snapshot!.articles.map((x) => x.title)).toEqual([
      '第一条',
    ]);
  });
});

describe('incremental feed checkpoint', () => {
  it('keeps initial and recent entries quiet across reordering, omissions, keyword changes, and missing GUIDs', () => {
    const old = story('航天历史', 'old'),
      duplicate = story('航天另一篇旧标题', 'old#comments');
    const first = initialFeedState(reply([old]), now);
    const match = {
      ...story('发布说明 [附录]', 'new'),
      description: '<b>release</b>',
    };
    const nonmatch = story('海洋记录', 'sea');
    const next = advanceFeed(
      options,
      first,
      reply([nonmatch, match, duplicate]),
      now,
    );
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0].text).toContain(
      '发布说明 \\[附录\\]](<https://updates.example.org/news/new>)',
    );
    const missing = advanceFeed(options, next.state, reply([]), now);
    const again = advanceFeed(
      { ...options, keywords: [] },
      missing.state,
      reply([old, nonmatch, match]),
      now,
    );
    expect(again.messages).toEqual([]);
    const changed = advanceFeed(
      options,
      again.state,
      reply([{ ...match, guid: 'late-new-id' }]),
      now,
    );
    expect(changed.messages).toEqual([]);
    expect(first.recent).toEqual([]);
  });
  it('buffers a burst in two batches within the encrypted checkpoint size, including long Unicode titles and URLs', () => {
    const batch = (prefix: string) =>
      Array.from({ length: MAX_FEED_ENTRIES }, (_, i) =>
        story(
          '漢'.repeat(358) + i,
          prefix + i + 'a'.repeat(1840),
          'entry-' + prefix + i,
        ),
      );
    const state = initialFeedState(reply(batch('old')), now);
    for (let p = 0; p < 4; p++) {
      const data = reply(batch(String(p)));
      const first = advanceFeed({ source, keywords: [] }, state, data, now);
      expect(first.messages).toHaveLength(32);
      expect(first.state.pending).toHaveLength(MAX_FEED_ENTRIES - 32);
      const budget = Buffer.byteLength(
        JSON.stringify({
          ...first.state,
          recentReceipts: Array(128).fill('0'.repeat(64)),
          keywords: Array(12).fill('漢'.repeat(80)),
        }),
      );
      expect(budget).toBeLessThan(240000);
      const second = drainFeedQueue(first.state);
      expect(second.messages).toHaveLength(MAX_FEED_ENTRIES - 32);
      expect(
        new Set([...first.messages, ...second.messages].map((x) => x.key)).size,
      ).toBe(MAX_FEED_ENTRIES);
      Object.assign(state, second.state);
    }
    expect(state.recent.length).toBeLessThanOrEqual(MAX_RECENT_KEYS);
    expect(
      advanceFeed({ source, keywords: [] }, state, reply(batch('old')), now)
        .messages,
    ).toEqual([]);
  });
});

describe('conditional public source requests', () => {
  const response = (
    status: number,
    headers: Record<string, string> = {},
    xml = '',
  ) => ({ status, headers, bytes: Buffer.from(xml) });
  it('sends validators only to their original final URL; 304 retains old validators and articles stay quiet', async () => {
    const final = 'https://publisher.example.org/rss';
    const seen: { url: string; h: Record<string, string> }[] = [];
    const transport: FeedTransport = async (url, h) => {
      seen.push({ url: url.href, h });
      return url.href === source
        ? response(302, { location: final })
        : response(304, {});
    };
    const previous = {
      finalUrl: final,
      etag: '"a"',
      modified: 'Thu, 01 Jan 2026 00:00:00 GMT',
    };
    const result = await fetchFeed(source, previous, undefined, transport);
    expect(seen[0].h).not.toHaveProperty('if-none-match');
    expect(seen[1].h['if-none-match']).toBe('"a"');
    expect(seen[1].h['if-modified-since']).toBe(previous.modified);
    expect(result).toEqual({ ...previous, snapshot: null });
    const state = initialFeedState(reply([story('历史', '1')]), now);
    expect(advanceFeed(options, state, result, now).messages).toEqual([]);
  });
  it('rejects unsuitable sources/redirects, loops, unrequested 304s, bad encoding and oversized payloads', async () => {
    for (const url of [
      'http://example.org/feed',
      'https://localhost/feed',
      'https://user:pw@example.org/feed',
      'file:///feed',
    ]) {
      expect(() => canonicalFeedUrl(url)).toThrow();
    }
    const transport =
      (result: ReturnType<typeof response>): FeedTransport =>
      async () =>
        result;
    for (const result of [
      response(307, { location: 'http://example.org/feed' }),
      response(302, { location: source }),
      response(304),
      response(503),
      response(200, {}, '<?xml version="1.0" encoding="unknown"?><rss/>'),
      response(200, {}, ' '.repeat(MAX_FEED_BYTES + 1)),
    ]) {
      await expect(
        fetchFeed(source, {}, undefined, transport(result)),
      ).rejects.toThrow();
    }
  });
});
