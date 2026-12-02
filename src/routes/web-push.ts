import { Hono } from 'hono';
import { z, ZodError } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import { type Variables } from '../web-context.js';
import {
  browserSubscription,
  pushDot,
  pushEndpoint,
  sendPush,
} from '../web-push.js';
import {
  claimNotice,
  confirmDevice,
  EnrollmentLimitError,
  noticeTarget,
  publicPushKey,
  registrationState,
  subscribeDot,
  unsubscribeDot,
} from '../web-push-store.js';

const routes = new Hono<{ Variables: Variables }>();
routes.use('*', authMiddleware);
routes.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});
routes.onError((error, c) =>
  error instanceof EnrollmentLimitError
    ? c.json({ error: 'Too many notification registrations. Try later.' }, 429)
    : c.json(
        {
          error:
            error instanceof ZodError
              ? 'Invalid notification request'
              : 'Notification service unavailable',
        },
        error instanceof ZodError ? 400 : 503,
      ),
);
const jid = z.string().startsWith('web:').max(256);
const scope = z.object({ jid, endpoint: pushEndpoint });
const ticket = z.object({ proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
routes.get('/key', (c) => {
  const origin = new URL(c.req.url);
  const subject =
    process.env.SKYDOT_WEB_PUSH_CONTACT ||
    (origin.protocol === 'https:'
      ? origin.origin
      : 'mailto:postmaster@localhost');
  return c.json({
    key: publicPushKey(
      { ownerId: c.get('user').id, sessionId: c.get('sessionId') },
      subject,
    ),
  });
});
routes.post('/status', async (c) => {
  const input = scope.parse(await c.req.json().catch(() => null));
  if (!pushDot(c.get('user').id, input.jid))
    return c.json({ error: 'Dot not found' }, 404);
  return c.json({
    state: registrationState(c.get('sessionId'), input.endpoint, input.jid),
  });
});
routes.post('/subscribe', async (c) => {
  const input = z
    .object({ jid, subscription: browserSubscription })
    .parse(await c.req.json().catch(() => null));
  const actor = { ownerId: c.get('user').id, sessionId: c.get('sessionId') };
  if (!pushDot(actor.ownerId, input.jid))
    return c.json({ error: 'Dot not found' }, 404);
  const registration = subscribeDot(actor, input.jid, input.subscription);
  if (registration.challenge)
    await sendPush(actor, registration.id, input.subscription, {
      kind: 'confirm',
      proof: registration.challenge,
    });
  return c.json({ state: registration.enabled ? 'on' : 'pending' });
});
routes.post('/unsubscribe', async (c) => {
  const input = scope.parse(await c.req.json().catch(() => null));
  unsubscribeDot(c.get('sessionId'), input.endpoint, input.jid);
  return c.json({ state: 'off' });
});
routes.post('/confirm', async (c) => {
  const { proof } = ticket.parse(await c.req.json().catch(() => null));
  return confirmDevice(c.get('sessionId'), proof)
    ? c.json({ confirmed: true })
    : c.json({ error: 'Notice unavailable' }, 404);
});
for (const action of ['claim', 'open'] as const) {
  routes.post('/' + action, async (c) => {
    const { proof } = ticket.parse(await c.req.json().catch(() => null));
    const target = noticeTarget(c.get('sessionId'), proof, action === 'open');
    const dot = target && pushDot(c.get('user').id, target.jid);
    if (!dot || (action === 'claim' && !claimNotice(proof)))
      return c.json({ error: 'Notice unavailable' }, 404);
    return action === 'open'
      ? c.json({ folder: dot.folder })
      : c.json({ show: true });
  });
}
export default routes;
