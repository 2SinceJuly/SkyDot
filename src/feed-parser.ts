import { createHash } from 'node:crypto';
import sax, { type QualifiedTag } from 'sax';
import { validateSafeHttpsUrl } from './url-safety.js';

// At most 32 articles are delivered per run. A second batch fits in the encrypted task checkpoint.
export const MAX_FEED_ENTRIES = 64;
export const MAX_FEED_BYTES = 1024 * 1024;
export type FeedArticle = {
  key: string;
  linkKey: string;
  title: string;
  link: string;
  summary: string;
  published: string | null;
};
export type FeedSnapshot = { title: string; articles: FeedArticle[] };
const atom = 'http://www.w3.org/2005/Atom';
const html = 'http://www.w3.org/1999/xhtml';
const dc = 'http://purl.org/dc/elements/1.1/';
const content = 'http://purl.org/rss/1.0/modules/content/';
const empty = () => ({
  title: '',
  link: '',
  id: '',
  summary: '',
  published: '',
});
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

function plain(value: string, max: number) {
  return value
    .replace(/<[^>]{0,2048}>/g, ' ')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max);
}

function articleLink(raw: string, base: string): string {
  if (!raw.trim()) return '';
  try {
    const url = new URL(raw.trim(), base);
    if (
      url.username ||
      url.password ||
      validateSafeHttpsUrl(url.href, { allowHttp: true })
    )
      return '';
    return url.href;
  } catch {
    return '';
  }
}

function articleUrlKey(link: string) {
  // Retain hash-router destinations. Ordinary section anchors identify the same article.
  const id = link.replace(/#(?![!/]|[^#]*[=?&]).*$/, '');
  return digest('url:' + id);
}

/** Read only the feed's own article fields, with bounded memory and no external XML resources. */
export function parseFeed(xml: string, source: string): FeedSnapshot {
  if (Buffer.byteLength(xml) > MAX_FEED_BYTES)
    throw new Error('订阅源超过 1 MiB。');
  const parser = sax.parser(true, { xmlns: true });
  const result: FeedSnapshot = { title: '', articles: [] };
  type Frame = { name: string; uri: string; base: string };
  const stack: Frame[] = [];
  let kind: 'rss' | 'atom' | null = null;
  let channel = false;
  let draft: ReturnType<typeof empty> | null = null;
  let entryDepth = 0,
    count = 0;
  let idIsPermalink = false;
  let field: {
    name: keyof ReturnType<typeof empty> | 'feedTitle';
    depth: number;
    text: string;
    base: string;
  } | null = null;
  const known = new Set<string>();
  parser.ondoctype = () => {
    throw new Error('订阅源不能包含 XML 文档类型声明。');
  };
  parser.onopentag = (raw) => {
    const tag = raw as QualifiedTag;
    const name = tag.local,
      uri = tag.uri;
    const parent = stack.at(-1);
    let base = parent?.base ?? source;
    const own = tag.attributes['xml:base']?.value;
    if (own) {
      try {
        base = new URL(own, base).href;
      } catch {
        /* Keep the parent base. */
      }
    }
    const depth = stack.push({ name, uri, base });
    if (depth > 48) throw new Error('订阅源 XML 嵌套过深。');
    if (depth === 1) {
      if (name === 'rss' && !uri) kind = 'rss';
      else if (name === 'feed' && uri === atom) kind = 'atom';
      else throw new Error('需要 RSS 2.0 或 Atom 1.0 订阅源。');
    }
    if (kind === 'rss' && depth === 2 && name === 'channel' && !uri)
      channel = true;
    const rssItem =
      kind === 'rss' &&
      depth === 3 &&
      parent?.name === 'channel' &&
      !parent.uri &&
      name === 'item' &&
      !uri;
    const atomEntry =
      kind === 'atom' && depth === 2 && name === 'entry' && uri === atom;
    if (rssItem || atomEntry) {
      count++;
      if (count <= MAX_FEED_ENTRIES) {
        draft = empty();
        entryDepth = depth;
        idIsPermalink = false;
      }
      return;
    }
    if (field || count > MAX_FEED_ENTRIES) return;
    if (!draft) {
      const isTitle =
        (kind === 'rss' &&
          depth === 3 &&
          parent?.name === 'channel' &&
          !parent.uri &&
          !uri) ||
        (kind === 'atom' && depth === 2 && uri === atom);
      if (isTitle && name === 'title' && !result.title)
        field = { name: 'feedTitle', depth, text: '', base };
      return;
    }
    if (depth !== entryDepth + 1) return;
    let key: keyof typeof draft | null = null;
    if (kind === 'atom' && uri === atom) {
      if (
        name === 'link' &&
        !draft.link &&
        (!tag.attributes.rel || tag.attributes.rel.value === 'alternate')
      ) {
        draft.link = articleLink(tag.attributes.href?.value ?? '', base);
      } else if (name === 'title') key = 'title';
      else if (name === 'id') key = 'id';
      else if (name === 'summary' || (name === 'content' && !draft.summary))
        key = 'summary';
      else if (name === 'published' || (name === 'updated' && !draft.published))
        key = 'published';
    } else if (kind === 'rss') {
      if (name === 'title' && !uri) key = 'title';
      else if (name === 'link' && !uri) key = 'link';
      else if (name === 'guid' && !uri) {
        key = 'id';
        idIsPermalink =
          tag.attributes.isPermaLink?.value.toLowerCase() !== 'false';
      } else if (
        (name === 'description' && !uri) ||
        (name === 'encoded' && uri === content && !draft.summary)
      )
        key = 'summary';
      else if ((name === 'pubDate' && !uri) || (name === 'date' && uri === dc))
        key = 'published';
    }
    if (key) field = { name: key, depth, text: '', base };
  };
  const append = (text: string) => {
    if (
      field &&
      field.text.length < 8192 &&
      (stack.length === field.depth ||
        stack.at(-1)?.uri === html ||
        kind === 'rss')
    ) {
      field.text += text.slice(0, 8192 - field.text.length);
    }
  };
  parser.ontext = append;
  parser.oncdata = append;
  parser.onclosetag = () => {
    if (field?.depth === stack.length) {
      if (field.name === 'feedTitle') result.title = plain(field.text, 180);
      else if (draft)
        draft[field.name] =
          field.name === 'link'
            ? articleLink(field.text, field.base)
            : field.text;
      field = null;
    }
    if (draft && entryDepth === stack.length) {
      const title = plain(draft.title, 360);
      const link =
        draft.link ||
        (idIsPermalink && /^https?:\/\//i.test(draft.id)
          ? articleLink(draft.id, source)
          : '');
      const id = draft.id.trim(),
        linkKey = articleUrlKey(link),
        key = id ? digest('id:' + id) : linkKey;
      if (link && title && !known.has(key) && !known.has(linkKey)) {
        const date = Date.parse(draft.published);
        result.articles.push({
          key,
          linkKey,
          title,
          link,
          summary: plain(draft.summary, 1300),
          published: Number.isFinite(date)
            ? new Date(date).toISOString()
            : null,
        });
        known.add(key);
        known.add(linkKey);
      }
      draft = null;
      entryDepth = 0;
    }
    stack.pop();
  };
  parser.onerror = () => {
    throw new Error('订阅源的 XML 格式无效。');
  };
  parser.write(xml).close();
  if (!kind || (kind === 'rss' && !channel))
    throw new Error('需要有效的 RSS channel 或 Atom feed。');
  return result;
}
