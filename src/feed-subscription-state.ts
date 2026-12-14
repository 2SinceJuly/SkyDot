import type { FeedArticle, FeedSnapshot } from './feed-parser.js';
import { MAX_FEED_ENTRIES } from './feed-parser.js';
import type { FeedFetchResult, FeedValidators } from './feed-fetch.js';

export type FeedSettings = { source: string; keywords: string[] };
export type FeedState = FeedValidators & {
  baseline: string[];
  recent: string[];
  sourceTitle: string;
  checkedAt: string;
  matched: number;
  pending?: { key: string; text: string }[];
};
export const MAX_RECENT_KEYS = MAX_FEED_ENTRIES * 6;
function keys(articles: FeedArticle[]) {
  return [
    ...new Set(articles.flatMap((article) => [article.key, article.linkKey])),
  ];
}
const validators = (result: FeedFetchResult) => ({
  finalUrl: result.finalUrl,
  etag: result.etag,
  modified: result.modified,
});

export function initialFeedState(
  result: FeedFetchResult,
  at: string,
): FeedState {
  if (!result.snapshot) throw new Error('订阅源未返回可预览的内容。');
  return {
    ...validators(result),
    baseline: keys(result.snapshot.articles),
    recent: [],
    sourceTitle: result.snapshot.title,
    checkedAt: at,
    matched: 0,
  };
}
export function matchesFeed(article: FeedArticle, terms: string[]) {
  const text = (article.title + ' ' + article.summary)
    .normalize('NFKC')
    .toLowerCase();
  return (
    !terms.length ||
    terms.some((term) => text.includes(term.normalize('NFKC').toLowerCase()))
  );
}
export function feedPreview(snapshot: FeedSnapshot, terms: string[]) {
  return snapshot.articles
    .filter((article) => matchesFeed(article, terms))
    .slice(0, 5)
    .map(({ title, link, published }) => ({ title, link, published }));
}
function escapeText(value: string) {
  return value.replace(/[\\`*_{}\[\]()!<>|#+~$]/g, '\\$&');
}

export function drainFeedQueue(prev: FeedState) {
  const pending = prev.pending ?? [];
  return {
    messages: pending.slice(0, 32),
    state: {
      ...prev,
      pending: pending.slice(32),
    },
  };
}
export function advanceFeed(
  settings: FeedSettings,
  prev: FeedState,
  reply: FeedFetchResult,
  at: string,
) {
  if (!reply.snapshot)
    return {
      messages: [],
      state: { ...prev, ...validators(reply), checkedAt: at, matched: 0 },
    };
  const snapshot = reply.snapshot;
  const seen = new Set([...prev.baseline, ...prev.recent]);
  const fresh = snapshot.articles.filter(
    (article) =>
      !seen.has(article.key) &&
      !seen.has(article.linkKey) &&
      matchesFeed(article, settings.keywords),
  );
  const source = escapeText(
    snapshot.title || new URL(settings.source).hostname,
  );
  // Feeds normally put the freshest item first. Deliver older articles first so chat reads chronologically.
  const messages = fresh.reverse().map((article) => ({
    key: 'article-' + article.key,
    text:
      '订阅更新 · ' +
      source +
      '\n\n[' +
      escapeText(article.title) +
      '](<' +
      article.link +
      '>)',
  }));
  const current = keys(snapshot.articles),
    currentSet = new Set(current);
  const recent = [
    ...current,
    ...prev.recent.filter((key) => !currentSet.has(key)),
  ].slice(0, MAX_RECENT_KEYS);
  return drainFeedQueue({
    ...prev,
    ...validators(reply),
    recent,
    sourceTitle: snapshot.title,
    checkedAt: at,
    matched: messages.length,
    pending: messages,
  });
}
