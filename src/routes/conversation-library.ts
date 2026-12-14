import type { Context } from 'hono';
import {
  getHistorySearchWindow,
  getLibrarySource,
  getLibraryNeighbours,
  getLibraryImageData,
} from '../db.js';
import {
  isVisibleHistoryRow,
  transcriptText,
  type SearchHistoryRow,
} from '../message-history-search.js';
import {
  itemsForRow,
  libraryAuthor,
  bareImageData,
} from '../conversation-library.js';
import { detectImageMimeTypeFromBase64Strict } from '../image-detector.js';

/** The parent history route supplies its exact current ACL, home bindings and tab scope. */
export function handleLibraryQuery(
  c: Context,
  jids: string[],
  parentJid: string,
) {
  const mode = c.req.query('library');
  if (mode === 'images' || mode === 'files' || mode === 'links') {
    const id = c.req.query('beforeId'),
      chatJid = c.req.query('beforeJid');
    if (
      (id !== undefined || chatJid !== undefined) &&
      (!id || !chatJid || id.length > 512 || chatJid.length > 1024)
    )
      return c.json({ error: '无效的资料位置' }, 400);
    const window = getHistorySearchWindow(
      jids,
      id && chatJid ? { id, chatJid } : undefined,
      { size: 24, imageHeaders: mode === 'images' },
    );
    if (!window)
      return c.json({ error: '历史已更新，请重新打开聊天资料。' }, 409);
    const items = window.rows
      .slice(window.start, window.end)
      .flatMap((row) => itemsForRow(row, mode, parentJid));
    return c.json({ items, next: window.next });
  }
  const id = c.req.query('sourceId'),
    chatJid = c.req.query('sourceJid');
  if (!id || id.length > 512 || !chatJid || !jids.includes(chatJid))
    return c.json({ error: '找不到当前会话的原消息。' }, 404);
  const row = getLibrarySource(chatJid, id);
  if (!row || !isVisibleHistoryRow(row))
    return c.json({ error: '找不到当前会话的原消息。' }, 404);
  if (mode === 'source') {
    const earlier = getLibraryNeighbours(chatJid, id);
    function nearby(rows: SearchHistoryRow[]) {
      for (const other of rows) {
        const text = transcriptText(other);
        if (text) return libraryAuthor(other) + ' · ' + text.slice(0, 240);
      }
      return null;
    }
    return c.json({
      id: row.id,
      author: libraryAuthor(row),
      timestamp: row.timestamp,
      text: transcriptText(row),
      older: nearby(earlier.older),
      newer: nearby(earlier.newer),
    });
  }
  const indexString = c.req.query('index') ?? '';
  if (!/^\d{1,6}$/.test(indexString))
    return c.json({ error: '无效的资料位置' }, 400);
  const index = Number(indexString);
  if (mode === 'image') {
    const stored = getLibraryImageData(chatJid, id, index);
    const data = stored && bareImageData(stored);
    const mime = data && detectImageMimeTypeFromBase64Strict(data);
    if (!data || !mime) return c.json({ error: '图片已移除或无法显示。' }, 404);
    c.header('Content-Type', mime);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return c.body(new Uint8Array(Buffer.from(data, 'base64')));
  }
  if (mode === 'file') {
    const file = itemsForRow(row, 'files', parentJid)[index];
    if (!file?.downloadable)
      return c.json({ error: '这条记录没有可核对的工作区路径。' }, 404);
    const path = file.label;
    // Relative redirect preserves reverse-proxy prefixes. The existing downloader independently rechecks group and path.
    return c.redirect(
      'files/download/' + Buffer.from(path).toString('base64url'),
    );
  }
  if (mode === 'link') {
    const item = itemsForRow(row, 'links', parentJid)[index];
    if (!item?.url) return c.json({ error: '链接已移除。' }, 404);
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(item.url);
  }
  return c.json({ error: '未知的资料类型。' }, 400);
}
