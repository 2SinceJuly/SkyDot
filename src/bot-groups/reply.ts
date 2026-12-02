import type { BotGroupMessage } from './types.js';

export function groupReplyExcerpt(text: string): string {
  const chars = Array.from(text.trim().replace(/\s+/gu, ' '));
  return chars.length > 240
    ? chars.slice(0, 239).join('') + '…'
    : chars.join('');
}

export function groupReplyText(
  source: Pick<BotGroupMessage, 'author_name' | 'content'>,
  question: string,
) {
  return (
    '回复 ' +
    source.author_name.replace(/\s+/gu, ' ').trim() +
    ' 的发言\n> ' +
    groupReplyExcerpt(source.content) +
    '\n\n' +
    question.trim()
  );
}
