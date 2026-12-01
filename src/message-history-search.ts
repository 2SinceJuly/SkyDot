import { stripRedundantCompletionPreamble } from './reply-finalization.js';

export interface SearchHistoryRow {
  id: string;
  chat_jid: string;
  timestamp: string;
  sender: string;
  sender_name: string | null;
  content: string | null;
  is_from_me: number;
  delivery_status: string | null;
  source_kind: string | null;
}

const plainReplyKinds = new Set([
  'legacy',
  'sdk_final',
  'sdk_send_message',
  'proactive_sdk_fallback',
]);
const hiddenSenders = new Set(['system', 'skydot-system']);

export function transcriptText(row: SearchHistoryRow): string {
  if (
    !row.content ||
    !row.sender ||
    row.sender.startsWith('__') ||
    hiddenSenders.has(row.sender)
  )
    return '';
  if (row.delivery_status && row.delivery_status !== 'released') return '';
  if (row.source_kind && !plainReplyKinds.has(row.source_kind)) return '';
  if (!row.is_from_me) return row.content.trim();
  // Legacy and partial replies can embed reasoning or workflow state in the
  // text itself. Keep those records out of both matches and their neighbours.
  if (
    /<\/?[a-z][\w-]*(?:\s|>|\/>)|<!--|>\s*⏳\s*\d+\s*个后台任务运行中/i.test(
      row.content,
    )
  )
    return '';
  return stripRedundantCompletionPreamble(row.content).trim();
}

function excerpt(text: string, start: number, end: number) {
  return (
    (start > 0 ? '…' : '') +
    text.slice(start, end) +
    (end < text.length ? '…' : '')
  );
}

export function searchHistoryWindow(
  window: { rows: SearchHistoryRow[]; start: number; end: number },
  query: string,
) {
  const messages = window.rows.flatMap((row, index) => {
    const text = transcriptText(row);
    return text
      ? [
          {
            id: row.id,
            chatJid: row.chat_jid,
            timestamp: row.timestamp,
            author: row.sender_name || (row.is_from_me ? 'Dot' : '用户'),
            text,
            index,
          },
        ]
      : [];
  });
  const pattern = new RegExp(
    query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    'iu',
  );
  const neighbour = (message?: (typeof messages)[number]) =>
    message
      ? {
          author: message.author,
          text: excerpt(message.text, 0, 240),
        }
      : null;
  return messages.flatMap(({ text, index, ...message }, i) => {
    if (index < window.start || index >= window.end) return [];
    const match = pattern.exec(text);
    if (!match) return [];
    return [
      {
        ...message,
        beforeMatch:
          (match.index > 200 ? '…' : '') +
          text.slice(Math.max(0, match.index - 200), match.index),
        match: match[0],
        afterMatch: excerpt(text.slice(match.index + match[0].length), 0, 300),
        older: neighbour(messages[i + 1]),
        newer: neighbour(messages[i - 1]),
      },
    ];
  });
}
