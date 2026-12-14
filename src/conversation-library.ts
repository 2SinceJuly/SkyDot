import { marked } from 'marked';
import { readChatUploads } from './chat-upload-references.js';
import { detectImageMimeTypeFromBase64Strict } from './image-detector.js';
import {
  isVisibleHistoryRow,
  transcriptText,
  type SearchHistoryRow,
} from './message-history-search.js';

export type LibraryCategory = 'images' | 'files' | 'links';
export interface LibraryItem {
  id: string;
  chatJid: string;
  timestamp: string;
  author: string;
  index: number;
  label: string;
  url?: string;
  downloadable?: boolean;
}
export type LibraryCursor = { chatJid: string; id: string };
export interface LibraryPage {
  items: LibraryItem[];
  next: LibraryCursor | null;
}
export interface LibrarySource {
  id: string;
  author: string;
  timestamp: string;
  text: string;
  older: string | null;
  newer: string | null;
}

export function libraryAuthor(row: SearchHistoryRow) {
  return row.sender_name || (row.is_from_me ? 'Dot' : '用户');
}
export function bareImageData(data: string) {
  return data.replace(/^\s*data:image\/[\w.+-]+;base64,/i, '').trimStart();
}

function readableLinks(body: string) {
  if (!/https?:\/\//i.test(body)) return [];
  const links = new Map<string, string>();
  // Parse GFM tokens so links inside code, comments or Markdown examples never become actions.
  marked.walkTokens(marked.lexer(body), (token) => {
    if (token.type !== 'link' || typeof token.href !== 'string') return;
    let url: URL;
    try {
      url = new URL(token.href);
    } catch {
      return;
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      links.has(url.href)
    )
      return;
    links.set(url.href, token.text.trim() || url.hostname);
  });
  return Array.from(links, ([url, label]) => ({ label, url }));
}

export function itemsForRow(
  row: SearchHistoryRow,
  category: LibraryCategory,
  parentJid: string,
): LibraryItem[] {
  if (!isVisibleHistoryRow(row)) return [];
  let items: {
    index: number;
    label: string;
    url?: string;
    downloadable?: boolean;
  }[];
  if (category === 'images') {
    const headers: { index: number; prefix: string; name: string | null }[] =
      JSON.parse(row.image_headers || '[]');
    items = headers.flatMap(({ index, prefix, name }) => {
      const mime = detectImageMimeTypeFromBase64Strict(bareImageData(prefix));
      return mime
        ? [
            {
              index,
              label:
                name ||
                '图片 ' + (index + 1) + ' · ' + mime.slice(6).toUpperCase(),
            },
          ]
        : [];
    });
  } else if (category === 'files') {
    if (row.is_from_me) return [];
    const local =
      row.chat_jid === parentJid ||
      row.chat_jid.startsWith(parentJid + '#agent:');
    items = readChatUploads(transcriptText(row)).map((file, index) => ({
      index,
      label: file.label,
      downloadable: !!file.path && local,
    }));
  } else {
    items = readableLinks(transcriptText(row)).map((link, index) => ({
      ...link,
      index,
    }));
  }
  return items.map((item) => ({
    ...item,
    id: row.id,
    chatJid: row.chat_jid,
    timestamp: row.timestamp,
    author: libraryAuthor(row),
  }));
}
