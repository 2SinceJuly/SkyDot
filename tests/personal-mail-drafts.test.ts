import { expect, test } from 'vitest';
import type { ImapFlow, MailboxObject } from 'imapflow';
import {
  saveOrCheckReply,
  replyFields,
  type DraftGuard,
} from '../src/personal-mail-drafts.js';
const source = { accountId: 'public-fixture-id', validity: '8', uid: 27 };
const fields = {
  to: ['lead@example.test'],
  subject: '回复：审阅更新',
  body: '第一行\nSecond line',
};
function fixture() {
  let receipt: ReturnType<DraftGuard['current']>;
  let buffer: Buffer | undefined,
    attempts = 0,
    failure: 'before' | 'after' | 'reject' | undefined;
  let allowed = true,
    onSearch: (() => void) | undefined;
  const target = {
    listed: true,
    path: 'Brouillons',
    flags: new Set(['\\Drafts']),
    specialUse: '\\Drafts',
    specialUseSource: 'extension',
  };
  const boxes = [target];
  const id = () =>
    /^Message-ID: (.+)$/m.exec(buffer?.toString() || '')?.[1]?.trim();
  const client = {
    fetchOne: async (uid: number) =>
      uid === source.uid
        ? { uid, envelope: { messageId: '<original@example.test>' } }
        : { uid, envelope: { messageId: id() }, flags: new Set(['\\Draft']) },
    list: async () => boxes,
    mailboxOpen: async (path: string, options: { readOnly: boolean }) => {
      expect(path).toBe('Brouillons');
      expect(options).toEqual({ readOnly: true });
      return { readOnly: true, uidValidity: 10n };
    },
    search: async (value: { header: Record<string, string> }) => {
      onSearch?.();
      return value.header['Message-ID'] === id() ? [31] : [];
    },
    append: async (path: string, bytes: Buffer, flags: string[]) => {
      expect(path).toBe('Brouillons');
      expect(flags).toEqual(['\\Draft']);
      attempts++;
      if (failure === 'reject')
        throw Object.assign(new Error('declined'), { responseStatus: 'NO' });
      if (failure === 'before')
        throw new Error('connection lost before delivery');
      buffer = bytes;
      if (failure === 'after')
        throw new Error('connection lost after delivery');
      return { uid: 31 };
    },
  };
  const guard: DraftGuard = {
    current() {
      if (!allowed) throw new Error('revoked');
      return receipt;
    },
    reserve(r) {
      this.current();
      if (receipt) return false;
      receipt = r;
      return true;
    },
    confirmed() {
      this.current();
      if (receipt) receipt.saved = true;
    },
    rejected() {
      this.current();
      receipt = undefined;
    },
  };
  const run = (input?: typeof fields, validity = '8') =>
    saveOrCheckReply(
      client as unknown as ImapFlow,
      { uidValidity: BigInt(validity) } as MailboxObject,
      source,
      'owner@example.test',
      guard,
      input,
    );
  return {
    run,
    boxes,
    bytes: () => buffer,
    attempts: () => attempts,
    setFailure(mode: typeof failure) {
      failure = mode;
    },
    removeDraft() {
      buffer = undefined;
    },
    revokeOnSearch() {
      onSearch = () => {
        allowed = false;
      };
    },
  };
}
test('writes the reviewed Unicode body and exact headers once to the declared folder, retaining the original message ID', async () => {
  const f = fixture();
  await expect(f.run()).resolves.toEqual({
    state: 'ready',
    folder: 'Brouillons',
  });
  expect(f.attempts()).toBe(0);
  const results = await Promise.all([f.run(fields), f.run(fields)]);
  expect(results.some((r) => r.state === 'saved')).toBe(true);
  expect(f.attempts()).toBe(1);
  const raw = f.bytes()!.toString();
  expect(raw).toContain('To: lead@example.test\r\n');
  expect(raw).toContain(
    'In-Reply-To: <original@example.test>\r\nReferences: <original@example.test>',
  );
  expect(raw).toContain(
    'Subject: =?UTF-8?B?' + Buffer.from(fields.subject).toString('base64'),
  );
  expect(Buffer.from(raw.split('\r\n\r\n')[1], 'base64').toString()).toBe(
    '第一行\r\nSecond line',
  );
  await expect(f.run({ ...fields, body: 'different' })).rejects.toMatchObject({
    status: 409,
  });
  f.removeDraft();
  await expect(f.run(fields)).resolves.toMatchObject({
    state: 'previously-saved',
  });
  expect(f.attempts()).toBe(1);
});
test('an ambiguous append is reconciled by its Message-ID without ever appending on retry', async () => {
  for (const mode of ['before', 'after'] as const) {
    const f = fixture();
    f.setFailure(mode);
    await expect(f.run(fields)).resolves.toMatchObject({ state: 'uncertain' });
    await expect(f.run(fields)).resolves.toMatchObject({
      state: mode === 'after' ? 'saved' : 'uncertain',
    });
    expect(f.attempts()).toBe(1);
  }
  const f = fixture();
  f.setFailure('reject');
  await expect(f.run(fields)).rejects.toMatchObject({ status: 409 });
  f.setFailure(undefined);
  await expect(f.run(fields)).resolves.toMatchObject({ state: 'saved' });
  expect(f.attempts()).toBe(2);
});
test('refuses guessed, conflicting, aliased and mixed-role mailboxes, stale sources, revoked grants and injected headers', async () => {
  for (const mode of ['guessed', 'duplicate', 'inbox', 'mixed']) {
    const f = fixture(),
      target = f.boxes[0];
    if (mode === 'guessed') {
      target.specialUseSource = 'name';
      target.flags.clear();
    }
    if (mode === 'duplicate')
      f.boxes.push({
        ...target,
        path: 'Other',
        specialUse: '',
        specialUseSource: '',
      });
    if (mode === 'inbox') target.path = 'INBOX';
    if (mode === 'mixed') target.flags.add('\\Sent');
    await expect(f.run(fields)).rejects.toMatchObject({ status: 409 });
    expect(f.attempts()).toBe(0);
  }
  const f = fixture();
  await expect(f.run(fields, '9')).rejects.toMatchObject({ status: 409 });
  f.revokeOnSearch();
  await expect(f.run(fields)).rejects.toThrow('revoked');
  expect(f.attempts()).toBe(0);
  for (const invalid of [
    { to: ['x@example.test\r\nBcc: y@example.test'] },
    { subject: 'one\r\ntwo' },
    { body: '   ' },
    { to: Array(9).fill('one@example.test') },
  ])
    expect(replyFields.safeParse({ ...fields, ...invalid }).success).toBe(
      false,
    );
});
