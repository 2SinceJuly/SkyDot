import { z } from 'zod';
import type {
  ImapFlow,
  FetchMessageObject,
  MailboxObject,
  MessageStructureObject,
} from 'imapflow';

export const mailboxAddress = z
  .email()
  .max(254)
  .regex(/^[\x21-\x7e]+$/);
const knownServers = [
  { id: 'imap.qq.com:993', label: 'QQ 邮箱' },
  { id: 'imap.gmail.com:993', label: 'Gmail' },
  { id: 'imap.mail.me.com:993', label: 'iCloud 邮箱' },
];

export class InboxError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429 | 502,
    message: string,
  ) {
    super(message);
  }
}

// The client sends an identifier from this list, never a URL or TLS options.
export function inboxServers() {
  const servers = new Map(knownServers.map((server) => [server.id, server]));
  for (const value of (process.env.SKYDOT_IMAP_SERVERS || '').split(',')) {
    const entry = value.trim().toLowerCase();
    const match = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/.exec(
      entry,
    );
    if (
      !match ||
      match[1].length > 253 ||
      match[1]
        .split('.')
        .some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      continue;
    const port = Number(match[2] || 993);
    if (port !== 993 && (port < 1024 || port > 65535)) continue;
    const id = match[1] + ':' + port;
    if (!servers.has(id)) servers.set(id, { id, label: id });
  }
  return [...servers.values()];
}
export type InboxCredentials = {
  server: string;
  username: string;
  password: string;
};
const inFlight = new Map<string, number>();
export async function readInbox<T>(
  ownerId: string,
  config: InboxCredentials,
  read: (client: ImapFlow, box: MailboxObject) => Promise<T>,
) {
  const server = inboxServers().find((row) => row.id === config.server);
  if (!server) throw new InboxError(400, '邮箱服务器不在允许列表中。');
  const { ImapFlow: ImapClient } = await import('imapflow');
  const current = inFlight.get(ownerId) || 0;
  if (current >= 2 || (inFlight.size >= 24 && current === 0))
    throw new InboxError(429, '邮箱正忙，请稍后重试。');
  const [host, port] = server.id.split(':');
  const client = new ImapClient({
    host,
    port: Number(port),
    secure: true,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    auth: { user: config.username, pass: config.password },
    clientInfo: { name: 'SkyDot' },
    logger: false,
    emitLogs: false,
    logRaw: false,
    disableAutoIdle: true,
    disableCompression: true,
    disableBinary: true,
    connectionTimeout: 6500,
    greetingTimeout: 5500,
    socketTimeout: 8000,
    maxLiteralSize: 96 * 1024,
    maxResponseSize: 256 * 1024,
    maxLineLength: 64 * 1024,
    maxResponseTokens: 12000,
  });
  // Socket errors may also be emitted between commands. The active operation
  // rejects on close; no credential, transcript or upstream text is logged.
  client.on('error', () => client.close());
  inFlight.set(ownerId, current + 1);
  const timeout = setTimeout(() => client.close(), 18000);
  try {
    await client.connect();
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    if (!box.readOnly || !box.uidValidity)
      throw new InboxError(502, '邮箱未能以只读方式打开。');
    return await read(client, box);
  } catch (error) {
    if (error instanceof InboxError) throw error;
    throw new InboxError(
      502,
      '无法读取邮箱。请检查 IMAP 是否开启、应用专用密码和服务器证书。',
    );
  } finally {
    clearTimeout(timeout);
    client.close();
    const remaining = (inFlight.get(ownerId) || 1) - 1;
    if (remaining) inFlight.set(ownerId, remaining);
    else inFlight.delete(ownerId);
  }
}
function clean(value: string | undefined, max: number) {
  return (value || '')
    .replace(
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,
      '',
    )
    .trim()
    .slice(0, max);
}
function replyAddresses(envelope: FetchMessageObject['envelope']) {
  return [
    ...new Set(
      (envelope?.replyTo?.length ? envelope.replyTo : (envelope?.from ?? []))
        .map((a) => a.address || '')
        .filter((a) => mailboxAddress.safeParse(a).success),
    ),
  ].slice(0, 8);
}
function summarize(message: FetchMessageObject) {
  const envelope = message.envelope,
    address = envelope?.from?.[0];
  const sender =
    address?.address && address.name
      ? address.name + ' <' + address.address + '>'
      : address?.address || address?.name;
  const date = new Date(envelope?.date || message.internalDate || '');
  return {
    uid: message.uid,
    subject: clean(envelope?.subject, 240).replace(/\s+/g, ' ') || '（无主题）',
    from: clean(sender, 240).replace(/\s+/g, ' ') || '（未知发件人）',
    date: Number.isFinite(date.getTime()) ? date.toISOString() : null,
    unread: !message.flags?.has('\\Seen'),
  };
}
export async function latestMessages(client: ImapFlow, box: MailboxObject) {
  const messages: ReturnType<typeof summarize>[] = [];
  if (box.exists) {
    const end = box.exists,
      start = Math.max(1, end - 19);
    for await (const message of client.fetch(start + ':' + end, {
      uid: true,
      envelope: true,
      internalDate: true,
      flags: true,
    }))
      messages.push(summarize(message));
  }
  return { validity: box.uidValidity.toString(), messages: messages.reverse() };
}
function readableParts(
  node: MessageStructureObject | undefined,
): MessageStructureObject[] {
  if (
    !node ||
    node.disposition?.toLowerCase() === 'attachment' ||
    node.dispositionParameters?.filename ||
    node.parameters?.name
  )
    return [];
  const type = node.type.toLowerCase();
  if (type === 'text/plain' || type === 'text/html') return [node];
  if (!type.startsWith('multipart/')) return [];
  const children = node.childNodes || [];
  if (type === 'multipart/related') {
    const root = node.parameters?.start;
    return readableParts(
      root ? children.find((child) => child.id === root) : children[0],
    );
  }
  if (type === 'multipart/alternative') {
    const alternatives = children.flatMap(readableParts);
    return ['text/plain', 'text/html'].flatMap((mime) =>
      alternatives
        .filter((part) => part.type.toLowerCase() === mime)
        .slice(0, 1),
    );
  }
  // For multipart/mixed use the first displayable body. Other inline parts
  // can be supplementary documents even when they have no filename.
  for (const child of children) {
    const parts = readableParts(child);
    if (parts.length) return parts;
  }
  return [];
}
const partBytes = 32768,
  textLimit = 12000;
export async function readMessage(
  client: ImapFlow,
  box: MailboxObject,
  validity: string,
  uid: number,
) {
  if (box.uidValidity.toString() !== validity)
    throw new InboxError(409, '收件箱已更新，请刷新后重新选择。');
  const row = await client.fetchOne(
    uid,
    {
      uid: true,
      envelope: true,
      internalDate: true,
      flags: true,
      bodyStructure: true,
    },
    { uid: true },
  );
  if (!row || row.uid !== uid) throw new InboxError(404, '邮件已移动或删除。');
  for (const part of readableParts(row.bodyStructure)) {
    const result = await readBodyPart(client, uid, part);
    if (result.body) {
      return {
        ...summarize(row),
        ...result,
        replyTo: replyAddresses(row.envelope),
      };
    }
  }
  throw new InboxError(409, '这封邮件没有可读正文。');
}
async function readBodyPart(
  client: ImapFlow,
  uid: number,
  part: MessageStructureObject,
) {
  const { content } = await client.download(uid, part.part || '1', {
    uid: true,
    maxBytes: partBytes + 1,
    chunkSize: 8192,
  });
  if (!content) throw new InboxError(404, '邮件正文已不可用。');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of content) {
    const bytes = Buffer.from(chunk);
    chunks.push(bytes.subarray(0, Math.max(0, partBytes + 1 - length)));
    length += bytes.length;
    if (length > partBytes) break;
  }
  let text = Buffer.concat(chunks).subarray(0, partBytes).toString('utf8');
  if (part.type.toLowerCase() === 'text/html') {
    const { convert } = await import('html-to-text');
    text = convert(text, {
      wordwrap: false,
      selectors: [
        { selector: 'img', format: 'skip' },
        { selector: 'a', options: { ignoreHref: true } },
      ],
    });
  }
  const body = clean(text, textLimit);
  return {
    body,
    truncated: length > partBytes || text.trim().length > textLimit,
  };
}
