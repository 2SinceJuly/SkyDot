import { createHash } from 'node:crypto';
import {
  getActionMessage,
  getAgent,
  getRegisteredGroup,
  type ChatActionSource,
} from './db.js';
import { groupSessionOrigin } from './bot-groups/discussion-store.js';
import { transcriptText } from './message-history-search.js';
import {
  canAccessGroup,
  hasHostExecutionPermission,
  isHostExecutionGroup,
} from './web-context.js';
import type { AuthUser } from './types.js';

const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const actionable =
  /^(?:(?:[-*+]\s*)?\[ \]|(?:行动项|待办|待跟进|下一步|TODO|To[- ]do|Action item)\s*[:：]|(?:请|需要|负责)\s*\S)/iu;
// A transcript can name a speaker and record their explicit commitment.
const commitment =
  /^(?:[\p{L}\p{N} .·_-]{1,30}[:：]\s*)?(?:我(?:来|负责|会)\S|I(?:['’]ll| will)\s+\S)/iu;
const heading =
  /^(?:行动项|待办(?:事项)?|下一步|后续(?:行动|安排)|action items?|next steps|to[- ]do)\s*[:：]?$/iu;
const bullet = /^(?:[-*+]\s+|\d+[.)、]\s*)/u;
const strip = (line: string) =>
  line
    .replace(bullet, '')
    .replace(/^\[ \]\s*/, '')
    .replace(/^(?:行动项|待办|TODO|Action item)\s*[:：]\s*/iu, '')
    .trim();
export function actionLines(text: string) {
  let list = false,
    fence = '';
  const result = [];
  const raw = text.replaceAll('\r\n', '\n').split('\n');
  for (const [i, original] of raw.slice(0, 500).entries()) {
    const line = original.trim();
    const marker = /^(?:\x60{3,}|~{3,})/.exec(line)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length)
        fence = '';
      continue;
    }
    if (fence || !line) continue;
    const label = line
      .replace(/^#{1,6}\s*/, '')
      .replace(/\*\*/g, '')
      .trim();
    if (heading.test(label)) {
      list = true;
      continue;
    }
    if (/^#{1,6}\s/.test(line) || (!bullet.test(line) && /[:：]$/.test(line))) {
      list = false;
      continue;
    }
    if (/^(?:[-*+]\s*)?\[[xX]\]/.test(line)) continue;
    if (!bullet.test(line)) list = false;
    if (line.length > 1200 || !strip(line)) continue;
    result.push({
      line: i + 1,
      text: line,
      prompt: strip(line),
      hash: digest(line),
      suggested:
        actionable.test(line) ||
        commitment.test(line) ||
        (list && bullet.test(line)),
    });
  }
  return { lines: result, truncated: raw.length > 500 };
}
export function actionTaskId(owner: string, s: ChatActionSource) {
  return (
    'chat-action-' +
    digest(JSON.stringify([owner, s.chatJid, s.messageId, s.line, s.hash]))
  );
}

export function readActionMessage(
  user: AuthUser,
  chat: string,
  messageId: string,
) {
  const [jid, session, extra] = chat.split('#agent:');
  if (!jid.startsWith('web:') || jid.includes('#') || extra !== undefined)
    return null;
  const group = getRegisteredGroup(jid);
  if (
    !group ||
    group.created_by !== user.id ||
    !canAccessGroup(user, { ...group, jid }) ||
    (isHostExecutionGroup(group) && !hasHostExecutionPermission(user))
  )
    return null;
  if (session !== undefined) {
    const agent = getAgent(session);
    if (
      !agent ||
      agent.chat_jid !== jid ||
      agent.kind !== 'conversation' ||
      (agent.created_by && agent.created_by !== user.id) ||
      agent.source_kind === 'computer_main' ||
      groupSessionOrigin(session)
    )
      return null;
  }
  const row = getActionMessage(chat, messageId);
  if (!row) return null;
  const text = transcriptText(row);
  if (!text) return null;
  return {
    text,
    author: row.sender_name || (row.is_from_me ? 'Dot' : '用户'),
    timestamp: row.timestamp,
    workspace: group.name,
    folder: group.folder,
    sessionId: session ?? null,
  };
}

export function resolveActionLine(user: AuthUser, source: ChatActionSource) {
  const message = readActionMessage(user, source.chatJid, source.messageId);
  if (!message) return null;
  const selected = actionLines(message.text).lines.find(
    (entry) => entry.line === source.line && entry.hash === source.hash,
  );
  if (!selected) return null;
  const lines = message.text.replaceAll('\r\n', '\n').split('\n');
  const start = Math.max(0, source.line - 3);
  return {
    author: message.author,
    timestamp: message.timestamp,
    workspace: message.workspace,
    folder: message.folder,
    sessionId: message.sessionId,
    selected: source.line,
    lines: lines
      .slice(start, source.line + 2)
      .map((line, i) => ({ line: start + i + 1, text: line.slice(0, 1200) })),
  };
}
