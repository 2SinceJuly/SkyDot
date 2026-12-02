import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z, ZodError } from 'zod';
import {
  getRegisteredGroup,
  getRouterState,
  getSessionWithUser,
  personalInboxKey,
  mailDraftReceiptKey,
  replaceMailDraftReceipt,
  replacePersonalInbox,
} from '../db.js';
import {
  receiptSchema,
  draftSourceKey,
  replyFields,
  saveOrCheckReply,
  type DraftGuard,
} from '../personal-mail-drafts.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  canAccessGroup,
  isHostExecutionGroup,
  type Variables,
} from '../web-context.js';
import { canExecuteOnHost } from '../host-execution-policy.js';
import { openHostPrivateJson, sealHostPrivateJson } from '../runtime-config.js';
import {
  InboxError,
  inboxServers,
  latestMessages,
  readInbox,
  readMessage,
  type InboxCredentials,
} from '../personal-inbox.js';

const routes = new Hono<{ Variables: Variables }>();
routes.use('*', authMiddleware);
routes.use('*', (c, next) =>
  bodyLimit({
    maxSize: c.req.path.endsWith('/drafts/save') ? 64 * 1024 : 8192,
    onError: (ctx) => ctx.json({ error: '邮箱请求过大。' }, 413),
  })(c, next),
);
routes.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
});
routes.onError((error, c) => {
  if (error instanceof InboxError)
    return c.json({ error: error.message }, error.status);
  if (error instanceof ZodError)
    return c.json({ error: '邮箱请求格式不正确。' }, 400);
  return c.json({ error: '暂时无法访问个人邮箱。' }, 503);
});
const credentials = z.object({
  server: z.string().max(260),
  username: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .regex(/^[^\p{Cc}]+$/u),
  password: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\r\n\u0000]+$/),
});
const accountSchema = credentials.extend({
  id: z.uuid(),
  draftGrant: z.uuid().nullable().default(null),
  draftVersion: z.number().int().nonnegative().default(0),
});
const jid = z
  .string()
  .startsWith('web:')
  .max(256)
  .refine((value) => !value.includes('#'));
const listRequest = z.object({ jid, accountId: z.uuid() });
const messageRequest = listRequest.extend({
  validity: z.string().regex(/^[1-9]\d{0,9}$/),
  uid: z.number().int().min(1).max(0xffffffff),
});
function account(owner: string, raw: string | undefined) {
  if (!raw || raw.startsWith('disconnected:')) return null;
  return accountSchema.parse(openHostPrivateJson(scope(owner), raw));
}
function scope(ownerId: string, recordId = 'INBOX') {
  return {
    ownerId,
    recordId,
    purpose: 'personal.inbox.imap' as const,
  };
}
function status(record: ReturnType<typeof account>) {
  return record
    ? { id: record.id, server: record.server, username: record.username }
    : null;
}
function active(ownerId: string, sessionId: string, jid?: string) {
  const auth = getSessionWithUser(sessionId);
  if (
    !auth ||
    auth.user_id !== ownerId ||
    auth.status !== 'active' ||
    auth.must_change_password ||
    !(Date.parse(auth.expires_at) > Date.now())
  )
    throw new InboxError(403, '当前登录已失效。');
  if (jid) {
    const group = getRegisteredGroup(jid),
      user = { id: ownerId, role: auth.role, status: auth.status };
    if (
      !group ||
      !canAccessGroup(user, { ...group, jid }) ||
      (isHostExecutionGroup(group) && !canExecuteOnHost(user))
    )
      throw new InboxError(404, '没有找到当前 Dot。');
  }
}
const changed = () =>
  new InboxError(409, '邮箱连接已变更，请重新打开个人邮箱。');
const attempts = new Map<string, { count: number; start: number }>();
function checkEnrollment(owner: string) {
  const now = Date.now();
  for (const [key, attempt] of attempts)
    if (now - attempt.start >= 600000) attempts.delete(key);
  const attempt = attempts.get(owner) || { count: 0, start: now };
  if (attempt.count >= 8)
    throw new InboxError(429, '近期多次尝试连接邮箱，请稍后重试。');
  attempt.count++;
  attempts.set(owner, attempt);
}
function draftGrant(record: ReturnType<typeof account>) {
  return {
    grant: record?.draftGrant ?? null,
    version: record?.draftVersion ?? 0,
  };
}
routes.get('/account', (c) => {
  const owner = c.get('user').id;
  active(owner, c.get('sessionId'));
  const record = account(owner, getRouterState(personalInboxKey(owner)));
  return c.json({
    account: status(record),
    drafts: draftGrant(record),
    servers: inboxServers(),
  });
});
routes.put('/account', async (c) => {
  const owner = c.get('user').id,
    session = c.get('sessionId');
  active(owner, session);
  const input = credentials.parse(await c.req.json().catch(() => null));
  const before = getRouterState(personalInboxKey(owner));
  checkEnrollment(owner);
  await readInbox(owner, input, async () => undefined);
  active(owner, session);
  const next = accountSchema.parse({ ...input, id: randomUUID() });
  const sealed = sealHostPrivateJson(scope(owner), next);
  if (!replacePersonalInbox(owner, before, sealed, true)) throw changed();
  return c.json({ account: status(next), drafts: draftGrant(next) });
});
routes.delete('/account', (c) => {
  const owner = c.get('user').id;
  active(owner, c.get('sessionId'));
  const before = getRouterState(personalInboxKey(owner));
  const expectedId = z.uuid().optional().parse(c.req.query('accountId'));
  if (expectedId && account(owner, before)?.id !== expectedId) throw changed();
  // Revocation also fences a concurrent first-time enrollment.
  if (
    !replacePersonalInbox(owner, before, 'disconnected:' + randomUUID(), true)
  )
    throw changed();
  return c.json({ account: null });
});
async function readCurrent<T>(
  owner: string,
  sessionId: string,
  requested: { jid: string; accountId: string },
  op: (config: InboxCredentials) => Promise<T>,
) {
  active(owner, sessionId, requested.jid);
  const key = personalInboxKey(owner),
    raw = getRouterState(key),
    record = account(owner, raw);
  if (!record || record.id !== requested.accountId) throw changed();
  const data = await op(record);
  active(owner, sessionId, requested.jid);
  if (account(owner, getRouterState(key))?.id !== record.id) throw changed();
  return data;
}
routes.post('/messages', async (c) => {
  const input = listRequest.parse(await c.req.json().catch(() => null));
  const owner = c.get('user').id;
  const result = await readCurrent(owner, c.get('sessionId'), input, (config) =>
    readInbox(owner, config, latestMessages),
  );
  return c.json(result);
});
routes.post('/message', async (c) => {
  const input = messageRequest.parse(await c.req.json().catch(() => null));
  const owner = c.get('user').id;
  const result = await readCurrent(owner, c.get('sessionId'), input, (config) =>
    readInbox(owner, config, (client, box) =>
      readMessage(client, box, input.validity, input.uid),
    ),
  );
  return c.json(result);
});

const grantRequest = listRequest.extend({
  enabled: z.boolean(),
  expectedVersion: z.number().int().nonnegative(),
});
routes.put('/drafts/grant', async (c) => {
  const input = grantRequest.parse(await c.req.json().catch(() => null)),
    owner = c.get('user').id;
  active(owner, c.get('sessionId'), input.jid);
  const before = getRouterState(personalInboxKey(owner)),
    record = account(owner, before);
  if (!record || record.id !== input.accountId) throw changed();
  if (record.draftVersion !== input.expectedVersion)
    throw new InboxError(409, '草稿权限已变化，请刷新邮箱设置。');
  if (Boolean(record.draftGrant) !== input.enabled) {
    record.draftGrant = input.enabled ? randomUUID() : null;
    record.draftVersion++;
    if (
      !replacePersonalInbox(
        owner,
        before,
        sealHostPrivateJson(scope(owner), record),
      )
    )
      throw changed();
  }
  return c.json({ drafts: draftGrant(record) });
});
const draftRequest = messageRequest.extend({ grant: z.uuid() });
function guardedMailbox(
  owner: string,
  session: string,
  input: z.infer<typeof draftRequest>,
) {
  active(owner, session, input.jid);
  const raw = getRouterState(personalInboxKey(owner)),
    record = account(owner, raw);
  if (!raw || !record || record.id !== input.accountId) throw changed();
  if (record.draftGrant !== input.grant)
    throw new InboxError(403, '保存草稿的授权已失效。');
  return { record, raw };
}
function draftGuard(
  owner: string,
  session: string,
  input: z.infer<typeof draftRequest>,
): DraftGuard {
  const key = draftSourceKey(input),
    receiptKey = mailDraftReceiptKey(owner, key);
  const sealScope = scope(owner, 'draft:' + key);
  function read() {
    const { raw: connection } = guardedMailbox(owner, session, input);
    const raw = getRouterState(receiptKey);
    const receipt = raw
      ? receiptSchema.parse(openHostPrivateJson(sealScope, raw))
      : undefined;
    return { connection, raw, receipt };
  }
  return {
    current: () => read().receipt,
    reserve: (receipt) => {
      const current = read();
      if (current.receipt) return false;
      return replaceMailDraftReceipt(
        owner,
        current.connection,
        key,
        undefined,
        sealHostPrivateJson(sealScope, receipt),
      );
    },
    confirmed: () => {
      const current = read();
      if (
        current.receipt &&
        !current.receipt.saved &&
        !replaceMailDraftReceipt(
          owner,
          current.connection,
          key,
          current.raw,
          sealHostPrivateJson(sealScope, { ...current.receipt, saved: true }),
        )
      ) {
        if (!read().receipt?.saved) throw changed();
      }
    },
    rejected: () => {
      const current = read();
      if (
        current.receipt &&
        !current.receipt.saved &&
        !replaceMailDraftReceipt(owner, current.connection, key, current.raw)
      )
        throw changed();
    },
  };
}
for (const action of ['check', 'save'] as const) {
  routes.post('/drafts/' + action, async (c) => {
    const request = await c.req.json().catch(() => null);
    const input = draftRequest.parse(request),
      owner = c.get('user').id,
      session = c.get('sessionId');
    const fields = action === 'save' ? replyFields.parse(request) : undefined;
    const { record } = guardedMailbox(owner, session, input);
    const guard = draftGuard(owner, session, input);
    const result = await readInbox(owner, record, (client, box) =>
      saveOrCheckReply(client, box, input, record.username, guard, fields),
    );
    guard.current();
    return c.json(result);
  });
}
export default routes;
