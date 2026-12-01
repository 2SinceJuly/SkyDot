import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ImapFlow, MailboxObject } from 'imapflow';
import { InboxError, mailboxAddress } from './personal-inbox.js';

export const replyFields = z.object({
  to: z.array(mailboxAddress).min(1).max(8),
  subject: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .regex(/^[^\p{Cc}\u202a-\u202e\u2066-\u2069]+$/u),
  body: z
    .string()
    .min(1)
    .max(12000)
    .refine((value) => !!value.trim() && !value.includes('\u0000')),
});
export type ReplyFields = z.infer<typeof replyFields>;
export const receiptSchema = z.object({
  payload: z.string().length(64),
  folder: z.string().min(1).max(1024),
  saved: z.boolean(),
});
type Receipt = z.infer<typeof receiptSchema>;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
function subjectHeader(subject: string) {
  const chunks: string[] = [];
  let current = '';
  for (const ch of subject) {
    if (Buffer.byteLength(current + ch) > 42) {
      chunks.push(current);
      current = '';
    }
    current += ch;
  }
  if (current) chunks.push(current);
  return chunks
    .map((chunk) => '=?UTF-8?B?' + Buffer.from(chunk).toString('base64') + '?=')
    .join('\r\n ');
}
const messageId = /^<[^<>\s@\x00-\x1f\x7f]+@[^<>\s@\x00-\x1f\x7f]+>$/;
function threadReferences(parent: string, headers?: Buffer) {
  const field =
    headers && headers.length <= 8192
      ? headers
          .toString('latin1')
          .replace(/\r?\n[ \t]+/g, ' ')
          .split(/\r?\n/)
          .find((line) => /^references:/i.test(line))
      : undefined;
  const ancestors = (
    field?.slice('References:'.length).split(/\s+/) ?? []
  ).filter((id) => id.length <= 250 && messageId.test(id) && id !== parent);
  return [...new Set(ancestors.slice(-20)), parent].join('\r\n ');
}
function rawDraft(
  fields: ReplyFields,
  user: string,
  id: string,
  original?: string,
  headers?: Buffer,
) {
  const lines = ['Date: ' + new Date().toUTCString(), 'Message-ID: ' + id];
  if (mailboxAddress.safeParse(user).success) lines.push('From: ' + user);
  lines.push(
    'To: ' + fields.to.join(',\r\n '),
    'Subject: ' + subjectHeader(fields.subject),
  );
  if (original && original.length <= 250 && messageId.test(original))
    lines.push(
      'In-Reply-To: ' + original,
      'References: ' + threadReferences(original, headers),
    );
  const body =
    Buffer.from(fields.body.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8')
      .toString('base64')
      .match(/.{1,76}/g) ?? [];
  return Buffer.from(
    [
      ...lines,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      ...body,
      '',
    ].join('\r\n'),
  );
}
interface Source {
  accountId: string;
  validity: string;
  uid: number;
}
export interface DraftGuard {
  current: () => Receipt | undefined;
  reserve: (receipt: Receipt) => boolean;
  confirmed: () => void;
  rejected: () => void;
}
export const draftSourceKey = (source: Source) =>
  hash(JSON.stringify([source.accountId, source.validity, source.uid]));
export async function saveOrCheckReply(
  client: ImapFlow,
  box: MailboxObject,
  source: Source,
  user: string,
  guard: DraftGuard,
  fields?: ReplyFields,
) {
  const key = draftSourceKey(source),
    id = '<draft-' + key + '@skydot.invalid>';
  const payload = fields
    ? hash(JSON.stringify([fields.to, fields.subject, fields.body]))
    : undefined;
  const requireMatching = () => {
    const receipt = guard.current();
    if (payload && receipt && receipt.payload !== payload)
      throw new InboxError(
        409,
        '原邮件已有另一份保存请求。请核对保存状态，并在邮箱客户端中编辑。',
      );
    return receipt;
  };
  const cached = requireMatching();
  if (box.uidValidity.toString() !== source.validity)
    throw new InboxError(409, '收件箱已变化，请重新选择邮件。');
  const message = await client.fetchOne(
    source.uid,
    { uid: true, envelope: true, headers: ['References'] },
    { uid: true },
  );
  if (!message || message.uid !== source.uid)
    throw new InboxError(404, '原邮件已移动或删除。');
  const boxes = await client.list();
  // The client assigns a single specialUse winner even when two folders
  // advertise the same raw flag. Count the actual server declarations first.
  const drafts = boxes.filter((b) => b.listed && b.flags.has('\\Drafts'));
  const target = drafts[0];
  if (
    drafts.length !== 1 ||
    !target ||
    target.specialUseSource !== 'extension' ||
    target.specialUse !== '\\Drafts' ||
    !target.path ||
    target.path.length > 1024 ||
    target.path.toUpperCase() === 'INBOX' ||
    [
      '\\Noselect',
      '\\NonExistent',
      '\\Sent',
      '\\Trash',
      '\\Junk',
      '\\All',
      '\\Archive',
    ].some((f) => target.flags.has(f))
  )
    throw new InboxError(
      409,
      '邮箱未声明唯一的正式草稿箱。请在邮箱客户端中保存。',
    );
  const folder = target.path;
  if (cached && cached.folder !== folder)
    throw new InboxError(
      409,
      '正式草稿箱已变化，请到邮箱客户端核对之前的草稿。',
    );
  const draftBox = await client.mailboxOpen(folder, { readOnly: true });
  if (!draftBox.readOnly || !draftBox.uidValidity)
    throw new InboxError(502, '无法核对正式草稿箱。');
  async function locate() {
    const hits = await client.search(
      { header: { 'Message-ID': id } },
      { uid: true },
    );
    if (!Array.isArray(hits)) throw new InboxError(502, '无法核对草稿状态。');
    requireMatching();
    for (const uid of hits.slice(0, 4)) {
      const row = await client.fetchOne(
        uid,
        { uid: true, envelope: true, flags: true },
        { uid: true },
      );
      if (
        row &&
        row.uid === uid &&
        row.envelope?.messageId === id &&
        row.flags?.has('\\Draft')
      ) {
        requireMatching();
        return true;
      }
    }
    return false;
  }
  if (await locate()) {
    guard.confirmed();
    return { state: 'saved' as const, folder };
  }
  const receipt = requireMatching();
  if (receipt?.saved) return { state: 'previously-saved' as const, folder };
  if (receipt) return { state: 'uncertain' as const, folder };
  if (!fields || !payload) return { state: 'ready' as const, folder };
  const mime = rawDraft(
    fields,
    user,
    id,
    message.envelope?.messageId,
    message.headers,
  );
  if (!guard.reserve({ payload, folder, saved: false })) {
    requireMatching();
    return { state: 'uncertain' as const, folder };
  }
  try {
    // APPEND can target a mailbox while the selected folder stays read-only.
    const result = await client.append(folder, mime, ['\\Draft']);
    if (!result) {
      guard.current();
      return { state: 'uncertain' as const, folder };
    }
  } catch (err) {
    guard.current();
    if (
      err &&
      typeof err === 'object' &&
      'responseStatus' in err &&
      ['NO', 'BAD'].includes(String(err.responseStatus))
    ) {
      guard.rejected();
      throw new InboxError(409, '邮箱拒绝写入草稿，请检查草稿箱权限。');
    }
    return { state: 'uncertain' as const, folder };
  }
  guard.confirmed();
  return {
    state: (await locate())
      ? ('saved' as const)
      : ('previously-saved' as const),
    folder,
  };
}
