import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z, ZodError } from 'zod';
import {
  getRegisteredGroup,
  getRouterState,
  getSessionWithUser,
  personalInboxKey,
  replacePersonalInbox,
} from '../db.js';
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
routes.use(
  '*',
  bodyLimit({
    maxSize: 8192,
    onError: (c) => c.json({ error: '邮箱请求过大。' }, 413),
  }),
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
const accountSchema = credentials.extend({ id: z.uuid() });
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
function scope(ownerId: string) {
  return {
    ownerId,
    recordId: 'INBOX',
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
routes.get('/account', (c) => {
  const owner = c.get('user').id;
  active(owner, c.get('sessionId'));
  return c.json({
    account: status(account(owner, getRouterState(personalInboxKey(owner)))),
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
  const next = { ...input, id: randomUUID() };
  const sealed = sealHostPrivateJson(scope(owner), next);
  if (!replacePersonalInbox(owner, before, sealed)) throw changed();
  return c.json({ account: status(next) });
});
routes.delete('/account', (c) => {
  const owner = c.get('user').id;
  active(owner, c.get('sessionId'));
  const before = getRouterState(personalInboxKey(owner));
  const expectedId = z.uuid().optional().parse(c.req.query('accountId'));
  if (expectedId && account(owner, before)?.id !== expectedId) throw changed();
  // Revocation also fences a concurrent first-time enrollment.
  if (!replacePersonalInbox(owner, before, 'disconnected:' + randomUUID()))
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
  if (getRouterState(key) !== raw) throw changed();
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
export default routes;
